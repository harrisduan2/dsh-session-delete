/**
 * dsh-session-delete —— Host 半侧。
 *
 * 职责：把「删除一个会话」这件事做成一个只在本机回环地址上可用的 HTTP 接口，
 * 并在删除前把 DSH 自身的记账（Workspace 归属、置顶、归档、投影缓存）一并清掉。
 *
 * 为什么走 webserver 具名路由而不是 typert Remote：
 * `ctx.remote.*` 的命名空间来自代码生成产物（typert.host.js / typert.remote-client.js），
 * 第三方包无法在运行期注册新的命名空间。Host webserver 的 `register({kind:'prefix'})`
 * 是公开且稳定的组合点，浏览器与页面同源，因此用一条 JSON POST 通道最省事也最稳。
 *
 * 安全边界：
 * - 只接受回环地址的连接；
 * - 只接受 `Content-Type: application/json` 的 POST（跨站表单无法伪造该类型，
 *   浏览器会先发预检）；
 * - 带 Origin 头时必须与请求的 Host 同源；
 * - sessionId 必须匹配 ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$，目标目录必须解析在
 *   sessions 根目录之内，杜绝路径穿越；
 * - 默认「移入回收站」而不是直接销毁，误删可从回收站或通知里的「撤销」恢复。
 *
 * 关于「会话还在内存里」：
 * 一个会话只要在本进程里被打开过一次，`ctx.sessions` 就会一直留着它（DSH 目前
 * 没有释放单个会话的公开接口），而 `sessionQuery.listSessions()` 会把活会话一并
 * 列出——所以只删文件会出现「文件没了、列表还在」，残留的写句柄还可能把文件写
 * 回来。`ctx.agents.create()/resume()` 返回的 AgentHandle 带 `dispose()`，正是
 * DSH 关闭插件时用的那条拆除路径（关写句柄 + 注销 agent/session + 停掉 driver），
 * 但 api-session-controller 只取了 `.agent` 就把 handle 丢了。本插件因此在加载时
 * 把这两个方法包一层，只记录 handle、不改变任何原有行为，删除前用它把内存里那一份
 * 正确拆掉。
 *
 * @module dsh-session-delete
 */
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import {
  describeFsError,
  insideRoot,
  mkdirWithRetry,
  renameWithRetry,
  rmWithRetry,
  writeFileWithRetry,
} from './platform.js'

/** 本插件认领的 webserver 前缀路由。 */
const ROUTE_PATH = '/session-delete'

/** 会话 id 的安全形状：DSH 用 uuid，这里放宽到常见 id 字符集但禁止路径分隔符。 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** 请求体上限：这几个接口只传 id 与几个布尔/短字符串。 */
const MAX_BODY_BYTES = 64 * 1024

/** 等 Host 释放内存中会话的宽限期（没有 handle 时用轮询兜底）。 */
const LIVE_GRACE_MS = 1500
const LIVE_POLL_MS = 200

/** 主动拆除一个活会话的超时：driver 收敛 + 关句柄 + 注销，正常在毫秒级完成。 */
const RELEASE_TIMEOUT_MS = 10_000

/** 停止正在运行的工作后，等它收敛的超时。 */
const DRAIN_TIMEOUT_MS = 8_000

/** 存放 handle 捕获表的 symbol 键（幂等安装 + 卸载还原用）。 */
const HANDLE_CAPTURE = Symbol.for('dsh-session-delete.handle-capture')

/** 删除模式。 */
const MODE_TRASH = 'trash'
const MODE_PURGE = 'purge'

/**
 * 单次批量请求最多收多少个 id。
 *
 * 批量接口是串行的（每个会话都要拆 handle、等驱动收敛），所以上限不是性能参数
 * 而是「别让一个手滑的请求把整台机器锁住半小时」的安全阀。200 个会话足够覆盖
 * 侧边栏里任何一个真实工作区的清空操作。
 */
const MAX_BATCH = 200

export const name = 'dsh-session-delete'
export const inject = ['webServer', 'workspaceRegistry']

/**
 * 安装 Host 半侧：认领一条前缀路由。
 * @param ctx - Host Context。
 * @param config - 可选行配置；目前只有 `sessionsRoot`（覆盖会话根目录）。
 * @returns 无。
 */
export function apply(ctx, config = {}) {
  const roots = resolveRoots(config)
  const limits = resolveLimits(config)
  const capture = installHandleCapture(ctx)
  ctx.effect(() => () => capture.dispose(), 'dsh-session-delete: agent handle capture')
  const dispose = ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PATH,
    // 返回 Promise：webserver 会等它，测试也能 await 到响应写完。
    handler: (req, res) =>
      handle(ctx, roots, capture, limits, req, res).catch((error) => {
        ctx.logger?.warn?.(`dsh-session-delete: request failed: ${String(error?.stack ?? error)}`)
        // 兜到这里说明 asFailure 之外还有漏网的异常。给用户一句能读的话，
        // 原始信息只进日志——把 `EPERM: ... 'C:\Users\...'` 甩到界面上
        // 既没用又暴露路径。
        send(res, 500, failure('session-delete/internal', '删除会话时出错了，详情见 DSH 日志。'))
      }),
  })
  ctx.effect(() => dispose, 'dsh-session-delete: route')
  ctx.logger?.info?.(
    `dsh-session-delete: ready on ${ROUTE_PATH} (sessions root: ${roots.sessionsRoot}, trash: ${roots.trashRoot})`,
  )
}

//#region 活会话的 handle 捕获

/**
 * 包一层 `ctx.agents.create()/resume()`，记下每个会话的 AgentHandle。
 *
 * 只做记录：原方法、原 `this`、原返回值、原错误都原样透传；安装是幂等的
 * （同一进程里重复 apply 时直接复用已装好的表），卸载时把方法还原并清表。
 * 拿不到 `agents` 服务时返回空表，调用方会退回「拒绝活会话」的老行为。
 * @param ctx - Host Context。
 * @returns `{ handles, dispose }`。
 */
function installHandleCapture(ctx) {
  const agents = ctx.get('agents')
  if (agents === undefined) return { handles: new Map(), dispose: () => {} }
  const installed = agents[HANDLE_CAPTURE]
  if (installed !== undefined) return installed

  const handles = new Map()
  const record = (handle) => {
    const id = handle?.agent?.id
    if (typeof handle?.dispose === 'function' && typeof id === 'string') {
      handles.set(id, handle)
      // 顺手丢掉已经不在内存里的会话，避免长跑进程里表无限增长。
      if (handles.size > 256) {
        for (const [key] of handles) {
          if (handles.size <= 128) break
          if (ctx.get('sessions')?.get(key) === undefined) handles.delete(key)
        }
      }
    }
    return handle
  }
  const wrap = (method) => {
    const original = agents[method]
    if (typeof original !== 'function') return undefined
    agents[method] = function (...args) {
      const result = original.apply(this, args)
      return result instanceof Promise ? result.then(record, (error) => Promise.reject(error)) : record(result)
    }
    return original
  }
  const originals = { create: wrap('create'), resume: wrap('resume') }

  const capture = {
    handles,
    dispose() {
      for (const [method, original] of Object.entries(originals)) {
        if (original !== undefined) agents[method] = original
      }
      handles.clear()
      delete agents[HANDLE_CAPTURE]
    },
  }
  agents[HANDLE_CAPTURE] = capture
  return capture
}

/**
 * 把一个仍然驻留内存的会话拆掉，走的是 AgentHandle.dispose()——DSH 自己在插件
 * 卸载时用的同一条路径：取消 driver、dispose agent scope、关闭持久化写句柄、
 * 从 agent/session 两个注册表注销。
 * @param ctx - Host Context。
 * @param capture - handle 捕获表。
 * @param sessionId - 会话 id。
 * @returns `'cold'` 本就不在内存；`'released'` 已拆干净；`'no-handle'` 没有捕获到
 *   handle（调用方退回轮询）；`'still-live'` 拆完仍在内存里。
 */
async function releaseLiveSession(ctx, capture, limits, sessionId) {
  const sessions = ctx.get('sessions')
  if (sessions?.get(sessionId) === undefined) return 'cold'
  const handle = capture.handles.get(sessionId)
  if (handle === undefined) return 'no-handle'
  try {
    await withTimeout(handle.dispose(), limits.releaseTimeoutMs, 'dispose agent')
  } catch (error) {
    ctx.logger?.warn?.(`dsh-session-delete: disposing agent for ${sessionId} failed: ${String(error)}`)
  }
  capture.handles.delete(sessionId)
  return sessions.get(sessionId) === undefined ? 'released' : 'still-live'
}

/** 给一个 promise 加上超时；超时不会取消底层操作，只让调用方不再等。 */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${label} timed out after ${ms}ms`)), ms)
      if (typeof timer.unref === 'function') timer.unref()
    }),
  ])
}

/**
 * 等会话的活动家族清空（停止请求发出后，driver 收敛是异步的）。
 * @param ctx - Host Context。
 * @param sessionId - 会话 id。
 * @returns 收敛后剩余的活动家族；超时则返回最后一次的观察结果。
 */
async function waitForActivityToDrain(ctx, sessionId, limits) {
  const deadline = Date.now() + limits.drainTimeoutMs
  let activity = await sessionActivity(ctx, sessionId)
  while (activity.length > 0 && Date.now() < deadline) {
    await delay(LIVE_POLL_MS)
    activity = await sessionActivity(ctx, sessionId)
  }
  return activity
}

//#region 路径与环境

/**
 * 解析会话根目录与回收站目录。
 *
 * 会话根目录必须与 `dsh-base` 里 `session-persistence-jsonl` 的 `root: dshHomePath('sessions')`
 * 一致，因此优先级为：行配置 → `$DSH_SESSION_DELETE_ROOT` → `$DSH_HOME/sessions` → `~/.dsh/sessions`。
 * @param config - 插件行配置。
 * @returns 绝对路径对。
 */
function resolveRoots(config) {
  const explicit =
    typeof config?.sessionsRoot === 'string' && config.sessionsRoot.trim() !== ''
      ? config.sessionsRoot.trim()
      : undefined
  const envOverride =
    typeof process.env.DSH_SESSION_DELETE_ROOT === 'string' && process.env.DSH_SESSION_DELETE_ROOT.trim() !== ''
      ? process.env.DSH_SESSION_DELETE_ROOT.trim()
      : undefined
  const dshHome =
    typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
      ? process.env.DSH_HOME.trim()
      : join(homedir(), '.dsh')
  const customRoot = explicit ?? envOverride
  const sessionsRoot = resolve(customRoot ?? join(dshHome, 'sessions'))
  return {
    sessionsRoot,
    // 自定义根目录时，回收站放在它的同级，保证 rename(2) 不跨设备。
    trashRoot: resolve(customRoot === undefined ? join(dshHome, 'session-trash') : join(sessionsRoot, '..', 'session-trash')),
  }
}

/**
 * 超时预算：行配置可覆盖，缺省用常量。测试通过它把等待压到毫秒级。
 * @param config - 插件行配置。
 * @returns 三个毫秒值。
 */
function resolveLimits(config) {
  const pick = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback)
  return {
    liveGraceMs: pick(config?.liveGraceMs, LIVE_GRACE_MS),
    releaseTimeoutMs: pick(config?.releaseTimeoutMs, RELEASE_TIMEOUT_MS),
    drainTimeoutMs: pick(config?.drainTimeoutMs, DRAIN_TIMEOUT_MS),
  }
}

/**
 * 复刻 `dsh-session-persistence-jsonl` 的 `encodeSegment()`：磁盘上的会话目录名
 * 就是 `encodeSegment(sessionId)`，不加任何前缀。
 *
 * 这点很容易搞错：会话 id 本身有两种形状——`session-<uuid>`（客户端造的）与
 * 裸 `<uuid>`（store 造的），而目录名一律等于 id 的编码结果，所以既不能假设
 * 「目录名 = session-<id>」，也不能假设「id 一定是裸 uuid」。
 * @param raw - 会话 id。
 * @returns 目录名片段。
 */
function encodeSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const char = String.fromCharCode(code)
    if (char !== '~' && /^[A-Za-z0-9._-]$/.test(char)) out += char
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * 会话在磁盘上的目录：`<sessionsRoot>/<projectDir>/<encodeSegment(id)>`。
 *
 * projectDir 由 cwd 做可读化编码得到，直接猜容易出错，所以这里扫描一层目录名；
 * 一层扫描的成本对本地磁盘可以忽略，且对根目录配置变化免疫。
 * @param roots - 已解析的根目录。
 * @param sessionId - 会话 id。
 * @returns 绝对目录路径，或 undefined（不存在或根目录不可读）。
 */
async function findSessionDir(roots, sessionId) {
  // 主候选是编码后的 id；`session-<id>` 只是对异常命名的兜底，正常不会命中。
  const names = new Set([encodeSegment(sessionId), `session-${sessionId}`])
  let entries
  try {
    entries = await readdir(roots.sessionsRoot, { withFileTypes: true })
  } catch {
    return undefined
  }
  const candidates = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    for (const name of names) {
      const candidate = join(roots.sessionsRoot, entry.name, name)
      if (existsSync(candidate)) candidates.push(candidate)
    }
  }
  if (candidates.length === 0) return undefined
  // 同一个 id 理论只会落在一个 projectDir；真出现多份时取最新的那份。
  const stated = await Promise.all(
    candidates.map(async (path) => ({ path, mtimeMs: await stat(path).then((s) => s.mtimeMs, () => 0) })),
  )
  stated.sort((left, right) => right.mtimeMs - left.mtimeMs)
  return stated[0].path
}

/** 目录占用的近似字节数（失败即忽略，仅用于提示）。 */
async function directorySize(path) {
  let total = 0
  const stack = [path]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = join(current, entry.name)
      if (entry.isDirectory()) stack.push(child)
      else if (entry.isFile()) total += await stat(child).then((s) => s.size, () => 0)
    }
  }
  return total
}

//#endregion

//#region HTTP 管道

const delay = (ms) => new Promise((done) => setTimeout(done, ms))

/** 统一的成功/失败信封，和 DSH Remote 的 `RemoteResult` 形状保持一致。 */
function success(value) {
  return { ok: true, value }
}
function failure(code, message, details) {
  return { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } }
}

function send(res, status, payload) {
  if (res.headersSent) {
    res.end()
    return
  }
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function isSameOrigin(req) {
  const origin = req.headers.origin
  if (origin === undefined) return true
  const host = req.headers.host
  if (host === undefined) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

async function readJsonBody(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (bytes === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  const parsed = JSON.parse(text)
  return parsed !== null && typeof parsed === 'object' ? parsed : {}
}

/**
 * 路由调度。所有错误都以 JSON 信封返回，绝不把异常抛回 webserver。
 * @param ctx - Host Context。
 * @param roots - 已解析的根目录。
 * @param req - HTTP 请求。
 * @param res - HTTP 响应。
 * @returns 无。
 */
async function handle(ctx, roots, capture, limits, req, res) {
  if (!isLoopback(req)) return send(res, 403, failure('session-delete/forbidden', '本接口只接受本机回环连接。'))
  if (req.method !== 'POST') return send(res, 405, failure('session-delete/method', '只支持 POST。'))
  const contentType = String(req.headers['content-type'] ?? '')
  if (!contentType.includes('application/json')) {
    return send(res, 415, failure('session-delete/content-type', '请求必须是 application/json。'))
  }
  if (!isSameOrigin(req)) return send(res, 403, failure('session-delete/origin', '跨站请求被拒绝。'))

  // 与 /api 完全相同的准入策略：Host/Origin 信任栅栏 + 浏览器会话 cookie。
  // 页面本来就带 cookie，所以正常使用无感；随便一个本地网页却打不进来。
  const connection = ctx.get('connection')
  if (connection !== undefined && typeof connection.admit === 'function') {
    const admission = connection.admit(req)
    if (admission.rejection !== undefined) {
      return send(
        res,
        admission.rejection,
        failure(
          admission.rejection === 401 ? 'session-delete/unauthorized' : 'session-delete/forbidden',
          admission.rejection === 401 ? '需要 DSH 页面会话：请从 dsh web 打印的带 token 链接打开页面。' : '请求来源不被信任。',
        ),
      )
    }
  }

  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname.replace(/\/+$/, '')
  try {
    const body = await readJsonBody(req)
    switch (path) {
      case `${ROUTE_PATH}/probe`:
        return send(res, 200, success(await probe(ctx, roots, capture, body)))
      case `${ROUTE_PATH}/delete`:
        return send(res, 200, success(await remove(ctx, roots, capture, limits, body)))
      case `${ROUTE_PATH}/batch-delete`:
        return send(res, 200, success(await batchDelete(ctx, roots, capture, limits, body)))
      case `${ROUTE_PATH}/batch-archive`:
        return send(res, 200, success(await batchArchive(ctx, body)))
      case `${ROUTE_PATH}/batch-unarchive`:
        return send(res, 200, success(await batchUnarchive(ctx, body)))
      case `${ROUTE_PATH}/restore`:
        return send(res, 200, success(await restore(ctx, roots, body)))
      case `${ROUTE_PATH}/trash`:
        return send(res, 200, success(await listTrash(roots)))
      case `${ROUTE_PATH}/purge`:
        return send(res, 200, success(await purgeTrashEntry(ctx, roots, body)))
      case `${ROUTE_PATH}/empty`:
        return send(res, 200, success(await emptyTrash(ctx, roots)))
      default:
        return send(res, 404, failure('session-delete/not-found', `未知接口 ${path}。`))
    }
  } catch (error) {
    const { status, payload } = asFailure(error)
    return send(res, status, payload)
  }
}

/** 把内部错误统一成信封；已知的 DeleteError 带稳定 code。 */
function asFailure(error) {
  if (error instanceof DeleteError) return { status: error.status, payload: failure(error.code, error.message, error.details) }
  // 单条删除也要吃到同一套「文件被占用」翻译，否则用户只在批量面板里看得到人话。
  const fsMessage = describeFsError(error)
  if (fsMessage !== undefined) {
    return { status: 409, payload: failure('session-delete/fs', fsMessage, { errno: error?.code }) }
  }
  // 原始 message 常含绝对路径与 errno，进日志不进响应。
  return { status: 500, payload: failure('session-delete/internal', '内部错误，详情见 DSH 日志。', { name: String(error?.name ?? 'Error') }) }
}

class DeleteError extends Error {
  constructor(code, message, details, status = 409) {
    super(message)
    this.code = code
    this.details = details
    this.status = status
  }
}

//#endregion

//#region 业务动作

/** 校验并返回干净的 sessionId。 */
function requireSessionId(raw) {
  if (typeof raw !== 'string' || !SESSION_ID.test(raw)) {
    throw new DeleteError('session-delete/invalid-id', '会话 id 形状不合法。', undefined, 400)
  }
  return raw
}

/**
 * 读取一个会话的宿主侧事实，供客户端确认框展示。
 * @param ctx - Host Context。
 * @param roots - 已解析的根目录。
 * @param capture - handle 捕获表。
 * @param body - `{ sessionId }`。
 * @returns 探针结果。
 */
async function probe(ctx, roots, capture, body) {
  const sessionId = requireSessionId(body.sessionId)
  const registry = ctx.get('workspaceRegistry')
  const known = await registry.sessionKnown(sessionId)
  const dir = await findSessionDir(roots, sessionId)
  const live = ctx.get('sessions')?.get(sessionId) !== undefined
  const activity = await sessionActivity(ctx, sessionId)
  const archived = registry.archivedSessionIds.includes(sessionId)
  const pinned = registry.pinnedSessionIds.includes(sessionId)
  const owners = registry
    .list()
    .filter((workspace) => workspace.sessionIds.includes(sessionId))
    .map((workspace) => ({ workspaceId: workspace.id, title: workspace.title, path: workspace.path }))
  return {
    sessionId,
    known,
    exists: dir !== undefined,
    dir,
    live,
    // 是否已经捕获到可主动拆除的 AgentHandle：false 时只能退回轮询等待。
    canRelease: capture.handles.has(sessionId),
    activity,
    archived,
    pinned,
    owners,
    sizeBytes: dir === undefined ? 0 : await directorySize(dir),
    sessionsRoot: roots.sessionsRoot,
    trashRoot: roots.trashRoot,
  }
}

/**
 * 询问组合里的活动提供方：这个会话还有什么在跑。
 * 与 `workspaceRegistry.archiveSession` 用的是同一条 waterfall，因此结论一致。
 * @param ctx - Host Context。
 * @param sessionId - 会话 id。
 * @returns 活动家族列表；没有提供方时为空。
 */
async function sessionActivity(ctx, sessionId) {
  try {
    return await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
  } catch (error) {
    ctx.logger?.warn?.(`dsh-session-delete: activity probe failed: ${String(error)}`)
    return []
  }
}

/**
 * 删除（默认移入回收站）一个会话。
 * @param ctx - Host Context。
 * @param roots - 已解析的根目录。
 * @param body - `{ sessionId, mode?, stopActivity?, displayTitle? }`。
 * @returns 收据。
 */
async function remove(ctx, roots, capture, limits, body) {
  const sessionId = requireSessionId(body.sessionId)
  const mode = body.mode === MODE_PURGE ? MODE_PURGE : MODE_TRASH
  const stopActivity = body.stopActivity === true
  const displayTitle = typeof body.displayTitle === 'string' ? body.displayTitle.slice(0, 200) : undefined
  const registry = ctx.get('workspaceRegistry')

  const known = await registry.sessionKnown(sessionId)
  const dir = await findSessionDir(roots, sessionId)
  if (!known && dir === undefined) {
    throw new DeleteError('session-delete/not-found', '找不到这个会话：它可能已经被删除。', { sessionId }, 404)
  }

  // 仍在跑的工作：不主动停就必须先问用户；`stopActivity` 走与归档完全相同的停止路径。
  const activity = await sessionActivity(ctx, sessionId)
  if (activity.length > 0 && !stopActivity) {
    throw new DeleteError(
      'session-delete/active',
      '这个会话还有正在运行的工作，需要先停止它们。',
      { sessionId, activity },
    )
  }
  if (activity.length > 0) {
    await registry.stopSessionActivity(sessionId)
    const remaining = await waitForActivityToDrain(ctx, sessionId, limits)
    if (remaining.length > 0) {
      throw new DeleteError('session-delete/active', '正在运行的工作还没停下来，请稍后重试。', {
        sessionId,
        activity: remaining,
      })
    }
  }

  // 内存里还留着的会话必须先在 Host 侧拆干净，否则会「文件删了列表还在」，
  // 残留的写句柄还可能把文件写回来。
  const release = await releaseLiveSession(ctx, capture, limits, sessionId)
  if (release === 'no-handle') {
    // 没捕获到 handle（例如会话在本插件加载前就已创建）：退回轮询等待。
    await waitUntilReleased(ctx, sessionId, limits)
  } else if (release === 'still-live') {
    throw new DeleteError(
      'session-delete/live',
      '这个会话仍然驻留在 DSH 进程内存里，暂时删不掉。请稍后重试，或重启 DSH 后再删除。',
      { sessionId },
    )
  }

  const sizeBytes = dir === undefined ? 0 : await directorySize(dir)
  let trashDir
  if (dir !== undefined) {
    if (mode === MODE_PURGE) {
      await rmWithRetry(dir, { recursive: true })
    } else {
      await mkdirWithRetry(roots.trashRoot)
      trashDir = join(roots.trashRoot, `${Date.now()}-${sessionId}`)
      await renameWithRetry(dir, trashDir)
      await writeFileWithRetry(
        join(trashDir, 'trash.json'),
        JSON.stringify(
          {
            sessionId,
            displayTitle,
            originalDir: dir,
            originalParent: dirname(dir),
            projectDir: basename(dirname(dir)),
            sessionsRoot: roots.sessionsRoot,
            deletedAt: new Date().toISOString(),
            sizeBytes,
          },
          undefined,
          2,
        ) + '\n',
        'utf8',
      )
    }
  }

  const warnings = await forgetSession(ctx, sessionId)
  ctx.logger?.info?.(
    `dsh-session-delete: ${mode === MODE_PURGE ? 'purged' : 'trashed'} session ${sessionId}` +
      (trashDir === undefined ? '' : ` -> ${trashDir}`),
  )
  return { sessionId, mode, dir, trashDir, sizeBytes, warnings }
}

/**
 * 校验并返回一批干净的 sessionId：逐个过 SESSION_ID 正则、保序去重、限制条数。
 *
 * 去重必须在调用方之前做：批量删除同一个 id 两次，第二次会命中 404，看起来像
 * 一个凭空出现的失败。
 * @param raw - 请求体里的 `sessionIds`。
 * @returns 去重后的 id 数组（可能为空）。
 */
function requireSessionIds(raw) {
  if (!Array.isArray(raw)) {
    throw new DeleteError('session-delete/invalid-body', '需要 sessionIds 数组。', undefined, 400)
  }
  if (raw.length > MAX_BATCH) {
    throw new DeleteError(
      'session-delete/too-many',
      `一次最多处理 ${MAX_BATCH} 个会话，请分批操作。`,
      { limit: MAX_BATCH, received: raw.length },
      400,
    )
  }
  const seen = new Set()
  const ids = []
  for (const value of raw) {
    const id = requireSessionId(value)
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/**
 * 从请求体里取展示名映射：`{ [sessionId]: title }`。
 *
 * 展示名只用来写进 trash.json 供回收站显示，因此整表截断到 200 字符即可，
 * 不校验形状（缺了就是缺了，不影响删除本身）。
 * @param raw - 请求体里的 `titles`。
 * @returns 干净的映射；没有则返回空对象。
 */
function readTitles(raw) {
  if (raw === null || typeof raw !== 'object') return {}
  const titles = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' && SESSION_ID.test(key)) titles[key] = value.slice(0, 200)
  }
  return titles
}

/**
 * 把一条批量结果里的异常翻译成稳定错误码。
 *
 * `remove()` 抛的 DeleteError 自带 code；`archiveSession()` 抛的是 workspace 自己的
 * 错误类型，按 `name` 归一，避免把宿主内部类名泄漏到 HTTP 层。
 * @param error - 捕获到的异常。
 * @returns `{ code, message, details }`。
 */
function batchFailure(error) {
  if (error instanceof DeleteError) {
    return { code: error.code, message: error.message, details: error.details }
  }
  if (error?.name === 'WorkspaceActiveSessionError') {
    return { code: 'session-delete/active', message: '这个会话还有正在运行的工作，需要先停止它们。', details: { activity: error.activity } }
  }
  if (error?.name === 'WorkspaceUnknownSessionError') {
    return { code: 'session-delete/not-found', message: '找不到这个会话：它可能已经被删除。', details: {} }
  }
  // 文件系统错误（Windows 上最常见的是文件被占用）要翻译成人话，
  // 不能把 `EPERM: operation not permitted, rename '...'` 原样丢给用户。
  const fsMessage = describeFsError(error)
  if (fsMessage !== undefined) {
    return { code: 'session-delete/fs', message: fsMessage, details: { errno: error?.code } }
  }
  // 兜底也不把原始 message 交出去：它常带绝对路径与 errno。
  return { code: 'session-delete/internal', message: '内部错误，详情见 DSH 日志。', details: { name: String(error?.name ?? 'Error') } }
}

/**
 * 批量删除。
 *
 * 逐条串行调用单条删除：串行不是偷懒，`archiveSession`/`setState` 在宿主里本来就是
 * 排队执行的，并发只会让错误更难归因，还会同时拆掉多个 driver。
 *
 * 一条失败不终止整批——用户勾了 20 个，其中 1 个正在跑，另外 19 个应该照删。
 * 失败项进 `results`，由客户端汇总展示。
 * @param ctx - Host Context。
 * @param roots - 已解析的根目录。
 * @param capture - handle 捕获表。
 * @param limits - 超时预算。
 * @param body - `{ sessionIds, mode?, stopActivity?, titles? }`。
 * @returns `{ total, succeeded, failed, mode, results }`。
 */
async function batchDelete(ctx, roots, capture, limits, body) {
  const ids = requireSessionIds(body.sessionIds)
  const mode = body.mode === MODE_PURGE ? MODE_PURGE : MODE_TRASH
  const stopActivity = body.stopActivity === true
  const titles = readTitles(body.titles)
  const results = []
  for (const sessionId of ids) {
    try {
      const receipt = await remove(ctx, roots, capture, limits, {
        sessionId,
        mode,
        stopActivity,
        displayTitle: titles[sessionId],
      })
      results.push({ sessionId, ok: true, ...receipt })
    } catch (error) {
      const { code, message, details } = batchFailure(error)
      ctx.logger?.warn?.(`dsh-session-delete: batch delete of ${sessionId} failed: ${code} ${message}`)
      results.push({ sessionId, ok: false, code, message, details })
    }
  }
  const succeeded = results.filter((entry) => entry.ok).length
  ctx.logger?.info?.(
    `dsh-session-delete: batch ${mode} finished (${succeeded}/${results.length} ok)`,
  )
  return { total: results.length, succeeded, failed: results.length - succeeded, mode, results }
}

/**
 * 归档集合的读取。
 *
 * 宿主把 `archivedSessionIds` 暴露成 getter，正常情况永远可读；但插件被装在
 * 一个残缺/未来的 registry 实现上时，getter 可能抛错。批量接口不该因为
 * 一句「读一下集合」就整批 500，所以这里降级成 false 并让真正的操作去报错。
 * @param registry - 工作区注册表。
 * @param sessionId - 会话 id。
 * @returns 是否已在归档集合里。
 */
function isArchived(registry, sessionId) {
  try {
    const archived = registry?.archivedSessionIds
    return Array.isArray(archived) && archived.includes(sessionId)
  } catch {
    return false
  }
}

/**
 * 批量归档。
 *
 * 走宿主自己的 `workspaceRegistry.archiveSession()`，与侧边栏「归档」按钮同一条
 * 路径（同一个 durably 集合、同样的停止语义），因此不需要本插件维护额外状态。
 * 归档只改记账、不动磁盘，所以即使 `stopActivity` 也不会删掉任何文件。
 * @param ctx - Host Context。
 * @param body - `{ sessionIds, stopActivity? }`。
 * @returns `{ total, succeeded, failed, results }`。
 */
async function batchArchive(ctx, body) {
  const ids = requireSessionIds(body.sessionIds)
  const stopActivity = body.stopActivity === true
  const registry = ctx.get('workspaceRegistry')
  const results = []
  for (const sessionId of ids) {
    try {
      // 已归档的 id 会让 archiveSession 直接 resolve（不写、不问、不停），
      // 所以这里显式记下「本来就在归档里」，客户端才能说清为什么没变化。
      // 这句必须在 try 里面：读集合本身也可能炸（插件被替换成残缺实现时），
      // 炸在 try 外面会把整批变成 500，而用户只该看到那一条失败。
      const already = isArchived(registry, sessionId)
      await registry.archiveSession(sessionId, { stopActivity })
      results.push({ sessionId, ok: true, alreadyArchived: already })
    } catch (error) {
      const { code, message, details } = batchFailure(error)
      ctx.logger?.warn?.(`dsh-session-delete: batch archive of ${sessionId} failed: ${code} ${message}`)
      results.push({ sessionId, ok: false, code, message, details })
    }
  }
  const succeeded = results.filter((entry) => entry.ok).length
  ctx.logger?.info?.(`dsh-session-delete: batch archive finished (${succeeded}/${results.length} ok)`)
  return { total: results.length, succeeded, failed: results.length - succeeded, results }
}

/**
 * 批量取消归档：把会话放回侧边栏。
 * @param ctx - Host Context。
 * @param body - `{ sessionIds }`。
 * @returns `{ total, succeeded, failed, results }`。
 */
async function batchUnarchive(ctx, body) {
  const ids = requireSessionIds(body.sessionIds)
  const registry = ctx.get('workspaceRegistry')
  const results = []
  for (const sessionId of ids) {
    try {
      const wasArchived = isArchived(registry, sessionId)
      await registry.unarchiveSession(sessionId)
      results.push({ sessionId, ok: true, wasArchived })
    } catch (error) {
      const { code, message, details } = batchFailure(error)
      ctx.logger?.warn?.(`dsh-session-delete: batch unarchive of ${sessionId} failed: ${code} ${message}`)
      results.push({ sessionId, ok: false, code, message, details })
    }
  }
  const succeeded = results.filter((entry) => entry.ok).length
  return { total: results.length, succeeded, failed: results.length - succeeded, results }
}

/**
 * 兜底路径：没有捕获到 handle 时，只能等 Host 自己把会话放掉（例如客户端切走后
 * 客户端侧引用归零）。超时后仍然活着就拒绝，避免出现「文件没了但列表还在」。
 * @param ctx - Host Context。
 * @param sessionId - 会话 id。
 * @returns 无；仍在内存中时抛 DeleteError。
 */
async function waitUntilReleased(ctx, sessionId, limits) {
  const sessions = ctx.get('sessions')
  if (sessions === undefined) return
  const deadline = Date.now() + limits.liveGraceMs
  while (sessions.get(sessionId) !== undefined && Date.now() < deadline) await delay(LIVE_POLL_MS)
  if (sessions.get(sessionId) !== undefined) {
    throw new DeleteError(
      'session-delete/live',
      '这个会话此刻仍驻留在 DSH 进程内存里（通常是当前正在浏览的会话）。请先切到别的会话，或重启 DSH 后再删除。',
      { sessionId },
    )
  }
}

/**
 * 清掉 DSH 自己对这个会话的记账：Workspace 归属、置顶、归档、投影缓存。
 * 任何一步失败都只记警告：磁盘数据已经处理完，记账残留不会让会话复活。
 * @param ctx - Host Context。
 * @param sessionId - 会话 id。
 * @returns 警告文本列表。
 */
async function forgetSession(ctx, sessionId) {
  const warnings = []
  const note = (label, error) => {
    const text = `${label}: ${String(error?.message ?? error)}`
    warnings.push(text)
    ctx.logger?.warn?.(`dsh-session-delete: ${text}`)
  }
  const registry = ctx.get('workspaceRegistry')
  if (registry !== undefined) {
    try {
      await registry.unpinSession(sessionId)
    } catch (error) {
      note('取消置顶失败', error)
    }
    try {
      await registry.unarchiveSession(sessionId)
    } catch (error) {
      note('取消归档失败', error)
    }
    for (const workspace of registry.list()) {
      if (!workspace.sessionIds.includes(sessionId)) continue
      try {
        await workspace.detachSession(sessionId)
      } catch (error) {
        note('移出工作区失败', error)
      }
    }
  }
  try {
    // 投影缓存服务把领域表放在 `table` 字段上（不是方法）；这里兼容两种形状，
    // 换实现时最差也只是少清一条缓存，不影响删除本身。
    const service = ctx.get('sessionProjectionCache')
    const table = typeof service?.table === 'function' ? service.table() : service?.table
    if (typeof table?.delete === 'function') await table.delete(sessionId)
  } catch (error) {
    note('清理投影缓存失败', error)
  }
  return warnings
}

/**
 * 从回收站恢复一个会话：把目录搬回原来的 project 目录。
 * @param ctx - Host Context。
 * @param roots - 已解析的根目录。
 * @param body - `{ entry? , sessionId? }`，两者给其一。
 * @returns 收据。
 */
/**
 * 按 `{ entry }`（回收站目录名或绝对路径）或 `{ sessionId }` 在回收站里找一项，
 * 并校验它确实落在回收站根目录之内。
 * @param roots - 已解析的根目录。
 * @param body - 请求体。
 * @returns 命中的条目。
 */
async function requireTrashEntry(roots, body) {
  const entries = await readTrash(roots)
  const wanted = typeof body.entry === 'string' ? body.entry : undefined
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined
  const match =
    wanted !== undefined
      ? entries.find((entry) => entry.trashDir === wanted || basename(entry.trashDir) === wanted)
      : entries.find((entry) => entry.meta?.sessionId === sessionId)
  if (match === undefined) {
    throw new DeleteError('session-delete/trash-missing', '回收站里没有这一项。', { entry: wanted, sessionId }, 404)
  }
  if (!insideRoot(roots.trashRoot, match.trashDir)) {
    throw new DeleteError('session-delete/invalid-path', '回收站条目路径不合法。', { entry: match.trashDir }, 400)
  }
  return match
}

/**
 * 从回收站恢复一个会话：把目录搬回原来的 project 目录。
 * @param ctx - Host Context。
 * @param roots - 已解析的根目录。
 * @param body - `{ entry? , sessionId? }`，两者给其一。
 * @returns 收据。
 */
async function restore(ctx, roots, body) {
  const match = await requireTrashEntry(roots, body)
  const target = match.meta?.originalDir
  if (typeof target !== 'string' || !insideRoot(roots.sessionsRoot, target)) {
    throw new DeleteError(
      'session-delete/invalid-path',
      '回收站记录里没有可用的原始目录，无法自动恢复。',
      { entry: match.trashDir },
      400,
    )
  }
  if (existsSync(target)) {
    throw new DeleteError('session-delete/restore-conflict', '原位置已经有同名会话目录了。', { target })
  }
  await mkdirWithRetry(dirname(target))
  await renameWithRetry(match.trashDir, target)
  await rmWithRetry(join(target, 'trash.json'))
  ctx.logger?.info?.(`dsh-session-delete: restored session ${String(match.meta?.sessionId)} -> ${target}`)
  return { sessionId: match.meta?.sessionId, dir: target }
}

/**
 * 彻底删除回收站里的某一项。
 * @param ctx - Host Context。
 * @param roots - 已解析的根目录。
 * @param body - `{ entry? , sessionId? }`。
 * @returns 收据。
 */
async function purgeTrashEntry(ctx, roots, body) {
  const match = await requireTrashEntry(roots, body)
  const sessionId = match.meta?.sessionId
  await rmWithRetry(match.trashDir, { recursive: true })
  ctx.logger?.info?.(`dsh-session-delete: purged trash entry ${match.trashDir}`)
  return { sessionId, trashDir: match.trashDir, purged: true }
}

/**
 * 清空回收站。
 * @param ctx - Host Context。
 * @param roots - 已解析的根目录。
 * @returns 收据：删掉了几项、释放了多少字节。
 */
async function emptyTrash(ctx, roots) {
  const entries = await readTrash(roots)
  let removed = 0
  let freedBytes = 0
  const failures = []
  for (const entry of entries) {
    if (!insideRoot(roots.trashRoot, entry.trashDir)) continue
    try {
      await rmWithRetry(entry.trashDir, { recursive: true })
      removed += 1
      freedBytes += entry.sizeBytes ?? 0
    } catch (error) {
      failures.push(`${basename(entry.trashDir)}: ${String(error?.message ?? error)}`)
      ctx.logger?.warn?.(`dsh-session-delete: emptying ${entry.trashDir} failed: ${String(error)}`)
    }
  }
  ctx.logger?.info?.(`dsh-session-delete: emptied trash (${removed} entries)`)
  return { removed, freedBytes, failures }
}

/**
 * 列出回收站条目。
 * @param roots - 已解析的根目录。
 * @returns 条目列表，最新在前。
 */
async function listTrash(roots) {
  const entries = await readTrash(roots)
  return {
    trashRoot: roots.trashRoot,
    entries: entries
      .map((entry) => ({ ...entry.meta, trashDir: entry.trashDir, sizeBytes: entry.sizeBytes }))
      .sort((left, right) => String(right.deletedAt ?? '').localeCompare(String(left.deletedAt ?? ''))),
  }
}

async function readTrash(roots) {
  let dirents
  try {
    dirents = await readdir(roots.trashRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const entries = []
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    const trashDir = join(roots.trashRoot, dirent.name)
    const meta = await readFile(join(trashDir, 'trash.json'), 'utf8').then(
      (text) => {
        try {
          return JSON.parse(text)
        } catch {
          return undefined
        }
      },
      () => undefined,
    )
    entries.push({ trashDir, meta, sizeBytes: await directorySize(trashDir) })
  }
  return entries
}

//#endregion
