/**
 * dsh-session-delete Host 半侧离线冒烟测试。
 *
 * 在一个临时 DSH_HOME 上造出假的 sessions 目录树，然后用假的 ctx 装上插件，
 * 直接以假的 req/res 调用它注册的那条 webserver 路由。
 *
 * 运行：node --test test/
 */
import assert from 'node:assert/strict'
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { apply, inject, name } from '../lib/index.js'

/**
 * 会话 id 有两种真实形状：客户端造的 `session-<uuid>` 与 store 造的裸 `<uuid>`。
 * 磁盘目录名一律等于 id 本身（jsonl 后端的 encodeSegment），两种都覆盖。
 */
const SESSION_ID = 'session-11111111-2222-3333-4444-555555555555'
const BARE_SESSION_ID = '99999999-8888-7777-6666-555555555555'
const PROJECT = '--Users-someone-project--'

/** 造一个临时 DSH_HOME；默认两种 id 形状各造一个会话目录。 */
async function makeHome(requested = [SESSION_ID, BARE_SESSION_ID]) {
  const sessionIds = typeof requested === 'string' ? [requested] : requested
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-delete-test-'))
  const sessionsRoot = join(home, 'sessions')
  const dirs = new Map()
  for (const sessionId of sessionIds) {
    const dir = join(sessionsRoot, PROJECT, sessionId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(2048, 7))
    await writeFile(join(dir, 'session.lock'), '')
    dirs.set(sessionId, dir)
  }
  return {
    home,
    sessionsRoot,
    sessionDir: dirs.get(sessionIds[0]),
    bareDir: dirs.get(BARE_SESSION_ID),
    dirs,
  }
}

/** 假的 Host Context：只实现插件用到的那几个面。 */
function makeCtx({ onRegister } = {}) {
  const calls = { stopActivity: [], detached: [], unpinned: [], unarchived: [], disposed: [] }
  /** 内存里的活会话：dispose 掉就不再是 live。 */
  const live = new Set()
  const sessions = {
    live,
    get: (id) => (live.has(id) ? { id, header: { id } } : undefined),
  }
  /**
   * 假的 AgentRegistry：与真身一样返回带 dispose 的 AgentHandle，
   * 而 dispose 会把会话从内存里拿掉（真身做的是同一件事，外加关写句柄）。
   */
  const agents = {
    created: [],
    async create(options) {
      agents.created.push(options?.id)
      return {
        agent: { id: options?.id },
        async dispose() {
          calls.disposed.push(options?.id)
          live.delete(options?.id)
        },
      }
    },
    async resume(options) {
      agents.created.push(options?.resumeSessionId)
      return {
        agent: { id: options?.resumeSessionId },
        async dispose() {
          calls.disposed.push(options?.resumeSessionId)
          live.delete(options?.resumeSessionId)
        },
      }
    },
  }
  const workspace = {
    id: 'ws-1',
    title: 'demo',
    path: '/tmp/demo',
    sessionIds: [SESSION_ID],
    detachSession: async (id) => {
      calls.detached.push(id)
      workspace.sessionIds = workspace.sessionIds.filter((value) => value !== id)
    },
  }
  const registry = {
    archivedSessionIds: [SESSION_ID],
    pinnedSessionIds: [SESSION_ID],
    sessionKnown: async () => true,
    list: () => [workspace],
    unpinSession: async (id) => calls.unpinned.push(id),
    unarchiveSession: async (id) => {
      calls.unarchived.push(id)
      registry.archivedSessionIds = registry.archivedSessionIds.filter((value) => value !== id)
    },
    /**
     * 复刻真身的语义：已归档直接 resolve；未知会话抛 name 化的错误；
     * 未授权停止时活动非空抛 WorkspaceActiveSessionError；写入归档集合时顺手取消置顶。
     */
    archiveSession: async (id, options = {}) => {
      if (registry.archivedSessionIds.includes(id)) return
      if (!(await registry.sessionKnown(id))) {
        throw Object.assign(new Error(`cannot archive session '${id}'`), { name: 'WorkspaceUnknownSessionError', sessionId: id })
      }
      if (options.stopActivity !== true && ctx.__activity !== undefined) {
        throw Object.assign(new Error(`cannot archive session '${id}': the session is active`), {
          name: 'WorkspaceActiveSessionError',
          sessionId: id,
          activity: ctx.__activity,
        })
      }
      registry.archivedSessionIds = [...registry.archivedSessionIds, id]
      registry.pinnedSessionIds = registry.pinnedSessionIds.filter((value) => value !== id)
      if (options.stopActivity === true) await registry.stopSessionActivity(id)
    },
    stopSessionActivity: async (id) => {
      calls.stopActivity.push(id)
      // 真实的停止是异步收敛的：这里模拟「停止后活动清空」。
      ctx.__activity = undefined
    },
  }
  const cache = {
    deleted: [],
    table: {
      delete: async (id) => {
        cache.deleted.push(id)
        return true
      },
    },
  }
  const logs = []
  const ctx = {
    logger: { info: (text) => logs.push(text), warn: (text) => logs.push(text), error: (text) => logs.push(text) },
    effect: (callback) => {
      callback()
    },
    webServer: {
      register: (route) => {
        onRegister?.(route)
        return () => {}
      },
    },
    get: (key) =>
      key === 'workspaceRegistry'
        ? registry
        : key === 'sessions'
          ? (ctx.__sessions ?? sessions)
          : key === 'agents'
            ? agents
            : key === 'sessionProjectionCache'
              ? (ctx.__projectionCache ?? cache)
              : key === 'connection'
                ? ctx.__connection
                : undefined,
    waterfall: async (_event, _request, fallback) => (ctx.__activity === undefined ? fallback() : ctx.__activity),
    __registry: registry,
    __workspace: workspace,
    __calls: calls,
    __logs: logs,
    __sessions: undefined,
    __activity: undefined,
    __connection: undefined,
    __agents: agents,
    __live: live,
    __projectionCache: cache,
  }
  return ctx
}

/** 假的 HTTP 请求/响应。 */
function makeExchange({ body = {}, address = '127.0.0.1', method = 'POST', origin, host = '127.0.0.1:3080', contentType = 'application/json' } = {}) {
  const text = Buffer.from(JSON.stringify(body), 'utf8')
  const req = {
    method,
    url: '/session-delete/probe',
    headers: {
      'content-type': contentType,
      host,
      ...(origin === undefined ? {} : { origin }),
    },
    socket: { remoteAddress: address },
    async *[Symbol.asyncIterator]() {
      yield text
    },
  }
  const state = { status: 0, body: undefined, headersSent: false }
  const res = {
    get headersSent() {
      return state.headersSent
    },
    writeHead(status) {
      state.status = status
      state.headersSent = true
    },
    end(payload) {
      state.body = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
  return { req, res, state }
}

/** 装上插件并返回 (path, body, options) → { status, payload } 的调用器。 */
async function mount(config = {}) {
  let route
  const ctx = makeCtx({ onRegister: (registered) => (route = registered) })
  // 测试里把等待压到毫秒级，断言仍然覆盖同样的分支。
  apply(ctx, { drainTimeoutMs: 300, liveGraceMs: 250, releaseTimeoutMs: 2000, ...config })
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/session-delete')
  const call = async (path, body, options = {}) => {
    const { req, res, state } = makeExchange({ body, ...options })
    req.url = path
    await route.handler(req, res)
    return { status: state.status, payload: state.body }
  }
  return { ctx, call }
}

test('插件导出形状符合 Cordis 约定', () => {
  assert.equal(name, 'dsh-session-delete')
  assert.deepEqual(inject, ['webServer', 'workspaceRegistry'])
  assert.equal(typeof apply, 'function')
})

test('probe 报告会话的磁盘事实', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome()
  const { call } = await mount({ sessionsRoot })
  const { status, payload } = await call('/session-delete/probe', { sessionId: SESSION_ID })
  assert.equal(status, 200)
  assert.equal(payload.ok, true)
  assert.equal(payload.value.exists, true)
  assert.equal(payload.value.known, true)
  assert.equal(payload.value.dir, sessionDir)
  assert.equal(payload.value.sizeBytes >= 2048, true)
  assert.equal(payload.value.archived, true)
  assert.equal(payload.value.pinned, true)
  assert.equal(payload.value.owners.length, 1)
  await rm(home, { recursive: true, force: true })
})

test('删除默认把会话移进回收站，并清掉 DSH 记账', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome()
  const { ctx, call } = await mount({ sessionsRoot })
  const { status, payload } = await call('/session-delete/delete', { sessionId: SESSION_ID, displayTitle: '演示会话' })
  assert.equal(status, 200)
  assert.equal(payload.ok, true)
  assert.equal(payload.value.mode, 'trash')
  assert.equal(existsSync(sessionDir), false)
  assert.equal(existsSync(payload.value.trashDir), true)
  const meta = JSON.parse(await readFile(join(payload.value.trashDir, 'trash.json'), 'utf8'))
  assert.equal(meta.sessionId, SESSION_ID)
  assert.equal(meta.displayTitle, '演示会话')
  assert.equal(meta.originalDir, sessionDir)
  assert.deepEqual(ctx.__calls.detached, [SESSION_ID])
  assert.deepEqual(ctx.__calls.unpinned, [SESSION_ID])
  assert.deepEqual(ctx.__calls.unarchived, [SESSION_ID])
  assert.deepEqual(ctx.__projectionCache.deleted, [SESSION_ID], '必须清掉投影缓存条目')
  await rm(home, { recursive: true, force: true })
})

test('回收站条目可以恢复回原位置', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome()
  const { call } = await mount({ sessionsRoot })
  const removed = await call('/session-delete/delete', { sessionId: SESSION_ID })
  const restored = await call('/session-delete/restore', { entry: removed.payload.value.trashDir })
  assert.equal(restored.status, 200)
  assert.equal(restored.payload.ok, true)
  assert.equal(existsSync(sessionDir), true)
  assert.equal(existsSync(join(sessionDir, 'session.v4.jsonl.zstd')), true)
  assert.equal(existsSync(join(sessionDir, 'trash.json')), false)
  assert.equal(existsSync(removed.payload.value.trashDir), false)
  const list = await call('/session-delete/trash', {})
  assert.equal(list.payload.value.entries.length, 0)
  await rm(home, { recursive: true, force: true })
})

test('purge 直接销毁，不产生回收站条目', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome()
  const { call } = await mount({ sessionsRoot })
  const { payload } = await call('/session-delete/delete', { sessionId: SESSION_ID, mode: 'purge' })
  assert.equal(payload.value.mode, 'purge')
  assert.equal(payload.value.trashDir, undefined)
  assert.equal(existsSync(sessionDir), false)
  const trash = await call('/session-delete/trash', {})
  assert.equal(trash.payload.value.entries.length, 0)
  await rm(home, { recursive: true, force: true })
})

test('未知会话返回 not-found', async () => {
  const { sessionsRoot, home } = await makeHome()
  const { ctx, call } = await mount({ sessionsRoot })
  ctx.__registry.sessionKnown = async () => false
  const { status, payload } = await call('/session-delete/delete', { sessionId: 'deadbeef-0000-0000-0000-000000000000' })
  assert.equal(status, 404)
  assert.equal(payload.error.code, 'session-delete/not-found')
  await rm(home, { recursive: true, force: true })
})

test('会话仍在运行且未授权停止时拒绝删除', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome()
  const { ctx, call } = await mount({ sessionsRoot })
  ctx.__activity = [{ kind: 'turn' }]
  const refused = await call('/session-delete/delete', { sessionId: SESSION_ID })
  assert.equal(refused.payload.ok, false)
  assert.equal(refused.payload.error.code, 'session-delete/active')
  assert.equal(existsSync(sessionDir), true)
  const allowed = await call('/session-delete/delete', { sessionId: SESSION_ID, stopActivity: true })
  assert.equal(allowed.payload.ok, true)
  assert.deepEqual(ctx.__calls.stopActivity, [SESSION_ID])
  assert.equal(existsSync(sessionDir), false)
  await rm(home, { recursive: true, force: true })
})

test('停止后活动迟迟不收敛时拒绝删除，不动磁盘', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome()
  const { ctx, call } = await mount({ sessionsRoot })
  ctx.__activity = [{ kind: 'job', items: [{ id: 'j1', label: '跑测试' }] }]
  const registry = ctx.__registry
  registry.stopSessionActivity = async () => {
    ctx.__calls.stopActivity.push(SESSION_ID)
    // 故意不清空活动：模拟停不下来的后台任务。
  }
  const { payload } = await call('/session-delete/delete', { sessionId: SESSION_ID, stopActivity: true })
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'session-delete/active')
  assert.equal(existsSync(sessionDir), true)
  await rm(home, { recursive: true, force: true })
})

test('会话仍驻留内存时，用 AgentHandle.dispose() 拆掉它再删', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome()
  const { ctx, call } = await mount({ sessionsRoot })

  // 模拟 api-session-controller 打开这个会话：它拿到 handle 却只取 .agent。
  const handle = await ctx.__agents.resume({ resumeSessionId: SESSION_ID })
  ctx.__live.add(SESSION_ID)
  assert.equal(handle.agent.id, SESSION_ID)

  const probed = await call('/session-delete/probe', { sessionId: SESSION_ID })
  assert.equal(probed.payload.value.live, true)
  assert.equal(probed.payload.value.canRelease, true)

  const { payload } = await call('/session-delete/delete', { sessionId: SESSION_ID })
  assert.equal(payload.ok, true)
  assert.deepEqual(ctx.__calls.disposed, [SESSION_ID], '必须先走 handle.dispose()')
  assert.equal(ctx.__live.has(SESSION_ID), false, '内存里不该再留着它')
  assert.equal(existsSync(sessionDir), false, '磁盘上也必须删掉')
  await rm(home, { recursive: true, force: true })
})

test('没有捕获到 handle 且会话仍在内存里时拒绝删除', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome()
  const { ctx, call } = await mount({ sessionsRoot })
  // 绕过 agents 服务直接塞进内存：插件没有它的 handle，只能拒绝。
  ctx.__sessions = { get: () => ({ id: SESSION_ID }) }
  const { payload } = await call('/session-delete/delete', { sessionId: SESSION_ID })
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'session-delete/live')
  assert.equal(existsSync(sessionDir), true)
  await rm(home, { recursive: true, force: true })
})

test('handle 捕获不改变 create/resume 的返回值与错误', async () => {
  const { sessionsRoot, home } = await makeHome()
  const { ctx } = await mount({ sessionsRoot })
  const created = await ctx.__agents.create({ id: 'aaaa-bbbb' })
  assert.equal(created.agent.id, 'aaaa-bbbb')
  assert.equal(typeof created.dispose, 'function')
  const resumed = await ctx.__agents.resume({ resumeSessionId: 'cccc-dddd' })
  assert.equal(resumed.agent.id, 'cccc-dddd')
  const failing = { resume: async () => { throw new Error('boom') } }
  ctx.__agents.resume = failing.resume
  await assert.rejects(() => ctx.__agents.resume({ resumeSessionId: 'x' }), /boom/)
  await rm(home, { recursive: true, force: true })
})

test('安全边界：非回环、跨站、错误 Content-Type、非法 id 一律拒绝', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome()
  const { call } = await mount({ sessionsRoot })

  const remote = await call('/session-delete/delete', { sessionId: SESSION_ID }, { address: '10.0.0.9' })
  assert.equal(remote.status, 403)
  assert.equal(remote.payload.error.code, 'session-delete/forbidden')

  const crossSite = await call(
    '/session-delete/delete',
    { sessionId: SESSION_ID },
    { origin: 'http://evil.example', host: '127.0.0.1:3080' },
  )
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.payload.error.code, 'session-delete/origin')

  const wrongType = await call('/session-delete/delete', { sessionId: SESSION_ID }, { contentType: 'text/plain' })
  assert.equal(wrongType.status, 415)

  for (const bad of ['../../etc/passwd', 'a/b', '', 'x'.repeat(200)]) {
    const { status, payload } = await call('/session-delete/delete', { sessionId: bad })
    assert.equal(status, 400, `sessionId ${JSON.stringify(bad)} 应被拒绝`)
    assert.equal(payload.error.code, 'session-delete/invalid-id')
  }

  const wrongMethod = await call('/session-delete/delete', { sessionId: SESSION_ID }, { method: 'GET' })
  assert.equal(wrongMethod.status, 405)

  const unknown = await call('/session-delete/nope', {})
  assert.equal(unknown.status, 404)

  assert.equal(existsSync(sessionDir), true)
  await rm(home, { recursive: true, force: true })
})

test('同源 Origin 被接受', async () => {
  const { sessionsRoot, home } = await makeHome()
  const { call } = await mount({ sessionsRoot })
  const { status } = await call(
    '/session-delete/probe',
    { sessionId: SESSION_ID },
    { origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' },
  )
  assert.equal(status, 200)
  await rm(home, { recursive: true, force: true })
})

test('装配了浏览器认证时，沿用 /api 的准入策略', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome()
  const { ctx, call } = await mount({ sessionsRoot })

  // 未认证 → 401；被拒绝的请求绝不能改动磁盘。
  ctx.__connection = { admit: () => ({ rejection: 401 }) }
  const denied = await call('/session-delete/delete', { sessionId: SESSION_ID })
  assert.equal(denied.status, 401)
  assert.equal(denied.payload.error.code, 'session-delete/unauthorized')
  assert.equal(existsSync(sessionDir), true)

  // 来源不被信任 → 403。
  ctx.__connection = { admit: () => ({ rejection: 403 }) }
  const forbidden = await call('/session-delete/delete', { sessionId: SESSION_ID })
  assert.equal(forbidden.status, 403)

  // 认证通过 → 正常删除。
  ctx.__connection = { admit: () => ({ peer: {} }) }
  const allowed = await call('/session-delete/delete', { sessionId: SESSION_ID })
  assert.equal(allowed.status, 200)
  assert.equal(existsSync(sessionDir), false)
  await rm(home, { recursive: true, force: true })
})

test('自定义根目录时回收站落在同级目录', async () => {
  const { sessionsRoot, home } = await makeHome()
  const { ctx } = await mount({ sessionsRoot })
  assert.equal(ctx.__logs.some((line) => line.includes(join(home, 'session-trash'))), true)
  await rm(home, { recursive: true, force: true })
})

test('回收站条目可以彻底删除，也可以整站清空', async () => {
  const { sessionsRoot, home } = await makeHome()
  const { call } = await mount({ sessionsRoot })

  // 删两次，攒两个回收站条目。
  const first = await call('/session-delete/delete', { sessionId: SESSION_ID })
  const second = await call('/session-delete/delete', { sessionId: BARE_SESSION_ID })
  assert.equal(first.payload.ok, true)
  assert.equal(second.payload.ok, true)
  const listed = await call('/session-delete/trash', {})
  assert.equal(listed.payload.value.entries.length, 2)

  // 条目详情：应带上标题、原始位置与大小。
  const entry = listed.payload.value.entries.find((item) => item.sessionId === SESSION_ID)
  assert.equal(entry.displayTitle, undefined)
  assert.equal(typeof entry.originalDir, 'string')
  assert.equal(entry.sizeBytes >= 2048, true)

  // 单独彻底删除一项。
  const purged = await call('/session-delete/purge', { entry: entry.trashDir })
  assert.equal(purged.payload.ok, true)
  assert.equal(purged.payload.value.sessionId, SESSION_ID)
  assert.equal(existsSync(entry.trashDir), false)
  const afterPurge = await call('/session-delete/trash', {})
  assert.equal(afterPurge.payload.value.entries.length, 1)

  // 清空剩下的。
  const emptied = await call('/session-delete/empty', {})
  assert.equal(emptied.payload.ok, true)
  assert.equal(emptied.payload.value.removed, 1)
  assert.equal(emptied.payload.value.failures.length, 0)
  assert.equal(emptied.payload.value.freedBytes >= 2048, true)
  const afterEmpty = await call('/session-delete/trash', {})
  assert.deepEqual(afterEmpty.payload.value.entries, [])
  await rm(home, { recursive: true, force: true })
})

test('彻底删除不存在的条目返回 not found，且不越界删别的目录', async () => {
  const { sessionsRoot, home } = await makeHome()
  const { call } = await mount({ sessionsRoot })
  const missing = await call('/session-delete/purge', { entry: 'nope' })
  assert.equal(missing.status, 404)
  assert.equal(missing.payload.error.code, 'session-delete/trash-missing')

  // 目录穿越：即便传入存在的绝对路径，也必须被 insideRoot 拒绝。
  await mkdir(join(home, 'outside'), { recursive: true })
  await writeFile(join(home, 'outside', 'keep.txt'), 'keep')
  const escape = await call('/session-delete/purge', { entry: join(home, 'outside') })
  assert.equal(escape.status, 404, '回收站里没有这一项')
  assert.equal(existsSync(join(home, 'outside', 'keep.txt')), true, '回收站之外的目录一个字节都不能动')
  await rm(home, { recursive: true, force: true })
})

test('裸 uuid 形状的会话 id 也能正确定位目录', async () => {
  const { sessionsRoot, sessionDir, home } = await makeHome(BARE_SESSION_ID)
  const { call } = await mount({ sessionsRoot })
  const probed = await call('/session-delete/probe', { sessionId: BARE_SESSION_ID })
  assert.equal(probed.payload.value.exists, true, '目录名就是 id 本身，不该再加 session- 前缀')
  assert.equal(probed.payload.value.dir, sessionDir)
  const { payload } = await call('/session-delete/delete', { sessionId: BARE_SESSION_ID })
  assert.equal(payload.ok, true)
  assert.equal(existsSync(sessionDir), false)
  assert.equal(existsSync(payload.value.trashDir), true)
  await rm(home, { recursive: true, force: true })
})

test('会话尚未落盘时删除只清记账', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-session-delete-test-'))
  const sessionsRoot = join(home, 'sessions')
  await mkdir(sessionsRoot, { recursive: true })
  const { ctx, call } = await mount({ sessionsRoot })
  const { payload } = await call('/session-delete/delete', { sessionId: SESSION_ID })
  assert.equal(payload.ok, true)
  assert.equal(payload.value.dir, undefined)
  assert.deepEqual(ctx.__calls.detached, [SESSION_ID])
  const entries = await readdir(join(home, 'session-trash')).catch(() => [])
  assert.deepEqual(entries, [])
  await rm(home, { recursive: true, force: true })
})

/** 造三个可辨认的会话 id，用于批量断言顺序与容错。 */
const BATCH_IDS = [
  'session-aaaaaaaa-0000-0000-0000-000000000001',
  'session-bbbbbbbb-0000-0000-0000-000000000002',
  'session-cccccccc-0000-0000-0000-000000000003',
]

test('批量删除按顺序逐条移进回收站，并汇报每一条的结果', async () => {
  const { sessionsRoot, dirs, home } = await makeHome(BATCH_IDS)
  const { call } = await mount({ sessionsRoot })
  const { status, payload } = await call('/session-delete/batch-delete', {
    sessionIds: BATCH_IDS,
    mode: 'trash',
    titles: { [BATCH_IDS[1]]: '第二个' },
  })
  assert.equal(status, 200)
  assert.equal(payload.ok, true)
  assert.equal(payload.value.total, 3)
  assert.equal(payload.value.succeeded, 3)
  assert.equal(payload.value.failed, 0)
  assert.equal(payload.value.mode, 'trash')
  assert.deepEqual(
    payload.value.results.map((entry) => entry.sessionId),
    BATCH_IDS,
    '结果顺序必须与请求顺序一致，客户端才能对着勾选列表回填',
  )
  for (const sessionId of BATCH_IDS) {
    const dir = dirs.get(sessionId)
    assert.equal(existsSync(dir), false, `${sessionId} 的目录必须已经离开 sessions/`)
    const receipt = payload.value.results.find((entry) => entry.sessionId === sessionId)
    assert.equal(existsSync(receipt.trashDir), true)
  }
  const titled = payload.value.results.find((entry) => entry.sessionId === BATCH_IDS[1])
  const meta = JSON.parse(await readFile(join(titled.trashDir, 'trash.json'), 'utf8'))
  assert.equal(meta.displayTitle, '第二个', '批量删除也要把展示名写进 trash.json')
  await rm(home, { recursive: true, force: true })
})

test('批量删除中某一条失败，不影响其它条目', async () => {
  const { sessionsRoot, dirs, home } = await makeHome([BATCH_IDS[0], BATCH_IDS[2]])
  const { ctx, call } = await mount({ sessionsRoot })
  // 第二个会话在磁盘上不存在、registry 也说不认识 —— 它必须单独失败。
  const originalKnown = ctx.__registry.sessionKnown
  ctx.__registry.sessionKnown = async (id) => (id === BATCH_IDS[1] ? false : originalKnown(id))
  const { status, payload } = await call('/session-delete/batch-delete', { sessionIds: BATCH_IDS })
  assert.equal(status, 200, '部分失败仍然是 200：整批没崩，逐条结果在 results 里')
  assert.equal(payload.ok, true)
  assert.equal(payload.value.total, 3)
  assert.equal(payload.value.succeeded, 2)
  assert.equal(payload.value.failed, 1)
  const failed = payload.value.results.find((entry) => entry.ok === false)
  assert.equal(failed.sessionId, BATCH_IDS[1])
  assert.equal(failed.code, 'session-delete/not-found')
  assert.equal(existsSync(dirs.get(BATCH_IDS[0])), false, '失败项之外的照样删掉')
  assert.equal(existsSync(dirs.get(BATCH_IDS[2])), false)
  await rm(home, { recursive: true, force: true })
})

test('批量删除对活动会话的拒绝与单条删除一致', async () => {
  const { sessionsRoot, dirs, home } = await makeHome([BATCH_IDS[0]])
  const { ctx, call } = await mount({ sessionsRoot })
  ctx.__activity = [{ kind: 'turn' }]
  const refused = await call('/session-delete/batch-delete', { sessionIds: [BATCH_IDS[0]] })
  assert.equal(refused.payload.value.succeeded, 0)
  assert.equal(refused.payload.value.results[0].code, 'session-delete/active')
  assert.equal(existsSync(dirs.get(BATCH_IDS[0])), true, '没授权的活动会话一个字节都不动')

  const allowed = await call('/session-delete/batch-delete', { sessionIds: [BATCH_IDS[0]], stopActivity: true })
  assert.equal(allowed.payload.value.succeeded, 1)
  assert.deepEqual(ctx.__calls.stopActivity, [BATCH_IDS[0]])
  assert.equal(existsSync(dirs.get(BATCH_IDS[0])), false)
  await rm(home, { recursive: true, force: true })
})

test('批量删除的入参校验：非数组、超上限、重复 id', async () => {
  const { sessionsRoot, dirs, home } = await makeHome([BATCH_IDS[0]])
  const { call } = await mount({ sessionsRoot })

  const notArray = await call('/session-delete/batch-delete', { sessionIds: BATCH_IDS[0] })
  assert.equal(notArray.status, 400)
  assert.equal(notArray.payload.error.code, 'session-delete/invalid-body')

  const tooMany = await call('/session-delete/batch-delete', {
    sessionIds: Array.from({ length: 201 }, (_unused, index) => `session-${String(index).padStart(8, '0')}-0000-0000-0000-000000000000`),
  })
  assert.equal(tooMany.status, 400)
  assert.equal(tooMany.payload.error.code, 'session-delete/too-many')
  assert.equal(tooMany.payload.error.details.limit, 200)

  // 同一个 id 传两遍：去重后只删一次，不会因为第二次找不到而报错。
  const duplicated = await call('/session-delete/batch-delete', { sessionIds: [BATCH_IDS[0], BATCH_IDS[0]] })
  assert.equal(duplicated.payload.value.total, 1, '重复 id 必须先去重')
  assert.equal(duplicated.payload.value.succeeded, 1)
  assert.equal(existsSync(dirs.get(BATCH_IDS[0])), false)
  await rm(home, { recursive: true, force: true })
})

test('批量归档写进归档集合、取消置顶，并区分「本来就在归档里」', async () => {
  const { sessionsRoot, home } = await makeHome(BATCH_IDS)
  const { ctx, call } = await mount({ sessionsRoot })
  // 夹具默认把 SESSION_ID 放在归档与置顶集合里；先清空，只留一个已归档的，验证幂等分支。
  ctx.__registry.archivedSessionIds = [BATCH_IDS[2]]
  ctx.__registry.pinnedSessionIds = [BATCH_IDS[0]]
  const { status, payload } = await call('/session-delete/batch-archive', { sessionIds: BATCH_IDS })
  assert.equal(status, 200)
  assert.equal(payload.ok, true)
  assert.equal(payload.value.total, 3)
  assert.equal(payload.value.succeeded, 3)
  assert.equal(payload.value.failed, 0)
  const byId = new Map(payload.value.results.map((entry) => [entry.sessionId, entry]))
  assert.equal(byId.get(BATCH_IDS[0]).alreadyArchived, false)
  assert.equal(byId.get(BATCH_IDS[2]).alreadyArchived, true, '已归档的条目要如实回报，不能假装刚归档')
  assert.deepEqual(
    [...ctx.__registry.archivedSessionIds].sort(),
    [...BATCH_IDS].sort(),
  )
  assert.equal(ctx.__registry.pinnedSessionIds.includes(BATCH_IDS[0]), false, '归档必须顺手取消置顶')
  for (const sessionId of BATCH_IDS) {
    assert.equal(ctx.__registry.archivedSessionIds.includes(sessionId), true, `${sessionId} 必须在归档集合里`)
  }
  await rm(home, { recursive: true, force: true })
})

test('批量归档不动磁盘：会话文件原样留着', async () => {
  const { sessionsRoot, dirs, home } = await makeHome(BATCH_IDS)
  const { call } = await mount({ sessionsRoot })
  await call('/session-delete/batch-archive', { sessionIds: BATCH_IDS })
  for (const sessionId of BATCH_IDS) {
    assert.equal(existsSync(join(dirs.get(sessionId), 'session.v4.jsonl.zstd')), true, '归档只是记账，不许碰文件')
  }
  await rm(home, { recursive: true, force: true })
})

test('批量归档遇到活动会话时与宿主同样拒绝，除非显式授权停止', async () => {
  const { sessionsRoot, home } = await makeHome(BATCH_IDS)
  const { ctx, call } = await mount({ sessionsRoot })
  ctx.__registry.archivedSessionIds = []
  ctx.__activity = [{ kind: 'turn' }]
  const refused = await call('/session-delete/batch-archive', { sessionIds: [BATCH_IDS[0]] })
  assert.equal(refused.payload.value.succeeded, 0)
  assert.equal(refused.payload.value.results[0].code, 'session-delete/active')
  assert.equal(refused.payload.value.results[0].details.activity.length, 1, '要把宿主给的活动描述带出来')
  assert.deepEqual(ctx.__registry.archivedSessionIds, [], '拒绝时不许改归档集合')

  const allowed = await call('/session-delete/batch-archive', { sessionIds: [BATCH_IDS[0]], stopActivity: true })
  assert.equal(allowed.payload.value.succeeded, 1)
  assert.deepEqual(ctx.__calls.stopActivity, [BATCH_IDS[0]])
  assert.deepEqual(ctx.__registry.archivedSessionIds, [BATCH_IDS[0]])
  await rm(home, { recursive: true, force: true })
})

test('批量归档把未知会话报成 not-found 而不是内部错误', async () => {
  const { sessionsRoot, home } = await makeHome(BATCH_IDS)
  const { ctx, call } = await mount({ sessionsRoot })
  ctx.__registry.sessionKnown = async (id) => id !== BATCH_IDS[1]
  const { payload } = await call('/session-delete/batch-archive', { sessionIds: BATCH_IDS })
  assert.equal(payload.value.succeeded, 2)
  assert.equal(payload.value.failed, 1)
  const failed = payload.value.results.find((entry) => entry.ok === false)
  assert.equal(failed.code, 'session-delete/not-found', '宿主错误必须归一成本插件自己的错误码')
  await rm(home, { recursive: true, force: true })
})

test('批量取消归档把会话放回侧边栏', async () => {
  const { sessionsRoot, home } = await makeHome(BATCH_IDS)
  const { ctx, call } = await mount({ sessionsRoot })
  ctx.__registry.archivedSessionIds = [...BATCH_IDS]
  const { status, payload } = await call('/session-delete/batch-unarchive', { sessionIds: BATCH_IDS })
  assert.equal(status, 200)
  assert.equal(payload.value.succeeded, 3)
  assert.deepEqual(ctx.__registry.archivedSessionIds, [], '全部取消归档后集合必须清空')
  assert.deepEqual([...ctx.__calls.unarchived].sort(), [...BATCH_IDS].sort())
  for (const entry of payload.value.results) assert.equal(entry.wasArchived, true)
  await rm(home, { recursive: true, force: true })
})

test('批量路由同样受安全闸门保护', async () => {
  const { sessionsRoot, home } = await makeHome(BATCH_IDS)
  const { call } = await mount({ sessionsRoot })
  const crossSite = await call('/session-delete/batch-delete', { sessionIds: BATCH_IDS }, { origin: 'https://evil.example' })
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.payload.error.code, 'session-delete/origin')

  const remote = await call('/session-delete/batch-archive', { sessionIds: BATCH_IDS }, { address: '10.0.0.7' })
  assert.equal(remote.status, 403)

  const wrongType = await call('/session-delete/batch-delete', { sessionIds: BATCH_IDS }, { contentType: 'text/plain' })
  assert.equal(wrongType.status, 415)

  const notPost = await call('/session-delete/batch-delete', { sessionIds: BATCH_IDS }, { method: 'GET' })
  assert.equal(notPost.status, 405)
  await rm(home, { recursive: true, force: true })
})

test('归档集合读不出来时，批量归档降级成逐条失败而不是整批 500', async () => {
  const { ctx, call } = await mount()
  // 模拟一个残缺的 registry：读集合就炸，写操作还在。
  const original = Object.getOwnPropertyDescriptor(ctx.__registry, 'archivedSessionIds')
  Object.defineProperty(ctx.__registry, 'archivedSessionIds', {
    get() {
      throw new Error('registry 坏了')
    },
    configurable: true,
  })
  try {
    const { status, payload } = await call('/session-delete/batch-archive', { sessionIds: [SESSION_ID] })
    // 重点是「批量接口不许整批炸」：读集合失败只让当条降级，外层仍是 200 且带逐条结果。
    assert.equal(status, 200, '不该整批 500')
    assert.equal(payload.value.total, 1)
    assert.equal(typeof payload.value.results[0].ok, 'boolean', '每条都要有自己的结论')
    if (payload.value.results[0].ok === true) assert.equal(payload.value.results[0].alreadyArchived, false)
  } finally {
    if (original === undefined) delete ctx.__registry.archivedSessionIds
    else Object.defineProperty(ctx.__registry, 'archivedSessionIds', original)
  }
})

test('目录被占住删不掉时，报一句人话而不是 errno', async () => {
  // 用真实的文件权限造 EACCES：把会话的父目录改成只读，rename 就会失败。
  // 这条分支在 Windows 上是日常（杀毒/索引器/OneDrive 持有句柄），在 POSIX 上
  // 靠权限位也能触发；不验证它，用户看到的就是 `EACCES: permission denied, rename`。
  const { home, sessionsRoot, dirs, sessionDir } = await makeHome()
  const { call } = await mount({ sessionsRoot })
  const parent = dirname(sessionDir)
  await chmod(parent, 0o555)
  try {
    const { status, payload } = await call('/session-delete/delete', { sessionId: SESSION_ID, mode: 'trash' })
    assert.equal(status, 409, '文件系统错误应该是 409 而不是 500')
    assert.equal(payload.ok, false)
    assert.equal(payload.error.code, 'session-delete/fs')
    // 核心断言：用户看到的文案里不能有 errno 和路径。
    assert.doesNotMatch(payload.error.message, /EACCES|EPERM|permission denied/)
    assert.doesNotMatch(payload.error.message, new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    // errno 仍然留在 details 里，方便排查（界面上不显示，日志里有）。
    assert.equal(payload.error.details.errno, 'EACCES')
    // 源目录必须原地不动：失败不能把用户的会话弄丢。
    assert.equal(existsSync(join(dirs.get(SESSION_ID), 'session.v4.jsonl.zstd')), true)
  } finally {
    await chmod(parent, 0o755)
    await rm(home, { recursive: true, force: true })
  }
})
