/**
 * 跨平台文件系统与路径适配。
 *
 * 这个模块存在的唯一理由是 Windows：POSIX 允许对「仍被打开」的文件做 unlink /
 * rename，Windows 不允许——只要还有别的进程（DSH 自己的写句柄、杀毒软件、
 * Windows Search 索引器、OneDrive 同步）持有句柄，`rm` / `rename` 就会抛
 * `EPERM` / `EBUSY` / `EACCES`。这些错误几乎都在几十毫秒内自行消失，所以
 * 正确的做法是退避重试，而不是直接把它当成「删除失败」报给用户。
 *
 * 另有两处 Windows 语义差异也要在这里吸收：
 *
 * 1. 路径大小写不敏感。`C:\Users\X\.dsh\sessions` 与 `c:\users\x\.dsh\sessions`
 *    指的是同一个目录，但 `String.prototype.startsWith` 不这么认为——直接用
 *    前者做「是否在根目录内」的判断，会把合法的恢复请求判成越界。
 * 2. `rename(2)` 不能跨卷。会话在 C: 而回收站在 D: 时抛 `EXDEV`，POSIX 上几乎
 *    不可能遇到，Windows 上换块盘就会遇到。这时退化成「复制 + 删除」。
 *
 * @module dsh-session-delete/platform
 */
import { cp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { posix, sep, win32 } from 'node:path'

/** Windows 上「文件正被占用」的错误码；都是暂时性的。 */
const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EMFILE', 'ENFILE'])

/** 退避重试的默认次数与基准间隔（毫秒）：60+120+240+480，约 0.9 秒。 */
const RETRY_ATTEMPTS = 5
const RETRY_DELAY_MS = 60

/** 本进程是否跑在 Windows 上。 */
const IS_WINDOWS = process.platform === 'win32'

const delay = (ms) => new Promise((done) => setTimeout(done, ms))

/**
 * 这个错误值不值得重试。
 *
 * `ENOENT` 不在此列：目录真的不见了，重试一百次也还是不见。
 * @param error - 捕获到的异常。
 * @returns 是否属于「稍等一下就好」的暂时性占用。
 */
export function isRetryableFsError(error) {
  const code = error?.code
  return typeof code === 'string' && RETRYABLE.has(code)
}

/**
 * 把一次文件操作包进退避重试。
 *
 * 重试只针对暂时性占用；其它错误（权限、路径非法、磁盘满）原样抛给调用方，
 * 因为重试它们只会让用户多等一秒才看到同一句报错。
 * @param label - 出错时写进日志的动作名。
 * @param run - 真正执行的操作，每次重试都会重新调用。
 * @param options - `{ attempts, delayMs }`，测试用它把等待压到 0。
 * @returns 操作结果。
 */
export async function withFsRetry(label, run, options = {}) {
  const attempts = options.attempts ?? RETRY_ATTEMPTS
  const baseDelay = options.delayMs ?? RETRY_DELAY_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      const last = attempt >= attempts - 1
      if (last || !isRetryableFsError(error)) throw error
      if (baseDelay > 0) await delay(baseDelay * 2 ** attempt)
      void label
    }
  }
}

/**
 * 把文件系统错误码翻译成用户能看懂的一句话。
 *
 * 重试都耗尽了还失败，说明真的有东西守在文件上。这时候把
 * `EPERM: operation not permitted, rename 'C:\Users\...' -> '...'` 原样丢给
 * 用户毫无意义——Windows 用户需要知道的是「有程序占着它，关掉再试」。
 * @param error - 捕获到的异常。
 * @param options - `{ windows }`：强制按某个平台的措辞。不给就按当前平台。
 *   这条分支的文案是 Windows 用户唯一会看到的解释，但它没法在 macOS 上
 *   自然触发，所以留一个显式开关给测试。
 * @returns 面向用户的说明；不认识错误码时返回 undefined（由调用方兜底）。
 */
export function describeFsError(error, options = {}) {
  const windows = options.windows ?? IS_WINDOWS
  switch (error?.code) {
    case 'EPERM':
    case 'EACCES':
    case 'EBUSY':
    case 'ENOTEMPTY':
      return windows
        ? '有程序正占用这些文件（常见的是杀毒软件、Windows 搜索索引、OneDrive 同步，或者另一个 DSH 窗口）。稍等几秒再试，或先关掉占用它的程序。'
        : '这个文件暂时打不开：可能是权限不够，或者另有进程正在写它。'
    case 'EXDEV':
      return '会话目录和回收站不在同一个磁盘分区上，无法直接移动。请把 DSH_HOME 和回收站放到同一块盘上。'
    case 'ENOSPC':
      return '磁盘空间不足。'
    case 'EROFS':
      return '这个位置是只读的，改不了。'
    default:
      return undefined
  }
}

/**
 * 删除文件或目录（回收站清空、彻底删除、撤销恢复时删元数据都走这里）。
 *
 * `recursive` 时优先用 Node 自带的 `maxRetries`——它内部就是为 Windows 的
 * EPERM/EBUSY 设计的，比外面再包一层更贴合；非递归的单文件删除没有那个选项，
 * 所以走通用重试。
 * @param target - 绝对路径。
 * @param options - 透传给 `fs.rm`，可含 `recursive`。
 * @returns 无。
 */
export async function rmWithRetry(target, options = {}) {
  // `retry` 是本模块自己的开关，不能漏进 fs.rm 的参数表里。
  const { retry, ...settings } = options
  if (settings.recursive === true) {
    return rm(target, { force: true, maxRetries: 6, retryDelay: RETRY_DELAY_MS, ...settings })
  }
  return withFsRetry(`rm ${target}`, () => rm(target, { force: true, ...settings }), retry)
}

/**
 * 移动目录；跨卷时退化成「复制 + 删除」。
 *
 * 删除会话进回收站、从回收站恢复会话都依赖它。`EXDEV` 在 macOS/Linux 上基本
 * 见不到，但 Windows 用户把 DSH_HOME 放在另一块盘时立刻就会遇到。
 * @param from - 源路径。
 * @param to - 目标路径（父目录必须已存在）。
 * @param options - `{ rename }`：首选的移动原语，缺省是 `fs.rename`。
 *   测试用它注入 `EXDEV`——跨卷分支没法靠「在同一个临时目录里跑」触发，
 *   而这条分支恰恰是最需要验证的（它决定跨盘用户的删会话能不能成）。
 * @returns 无。
 */
export async function renameWithRetry(from, to, options = {}) {
  const attempt = options.rename ?? rename
  try {
    return await withFsRetry(`rename ${from} -> ${to}`, () => attempt(from, to))
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
    // 跨卷：先整体复制过去，确认复制成功后再删源，失败时源目录保持原样。
    await cp(from, to, { recursive: true, force: true, errorOnExist: false })
    await rmWithRetry(from, { recursive: true })
  }
}

/**
 * 写文件（目前只有 `trash.json`）。
 * @param target - 绝对路径。
 * @param data - 内容。
 * @param options - 透传给 `fs.writeFile` 的编码等。
 * @returns 无。
 */
export async function writeFileWithRetry(target, data, options) {
  return withFsRetry(`write ${target}`, () => writeFile(target, data, options))
}

/**
 * 建目录（`recursive` 语义不变，已存在的目录不算错）。
 * @param target - 绝对路径。
 * @param options - 透传给 `fs.mkdir`。
 * @returns 无。
 */
export async function mkdirWithRetry(target, options = { recursive: true }) {
  return withFsRetry(`mkdir ${target}`, () => mkdir(target, options))
}

/**
 * 目标是否严格位于 root 之内（root 自身不算）。
 *
 * Windows 上按大小写不敏感比较：同一个目录的两种写法必须视为同一条路径，
 * 否则「从回收站恢复」会因为盘符/用户名大小写不同而被判成越界。
 *
 * `flavor` 只给测试用：在 macOS 上用真实的 Windows 反斜杠路径验证判定逻辑，
 * 否则这段代码只有到用户的 Windows 机器上才会第一次被执行。
 * @param root - 根目录。
 * @param target - 待检查路径。
 * @param options - `{ caseInsensitive, flavor: 'win32'|'posix' }`，缺省按平台决定。
 * @returns 是否在根目录内。
 */
export function insideRoot(root, target, options = {}) {
  const windows = (options.flavor ?? (IS_WINDOWS ? 'win32' : 'posix')) === 'win32'
  const api = windows ? win32 : posix
  const separator = windows ? win32.sep : sep
  const caseInsensitive = options.caseInsensitive ?? windows
  const fold = (value) => (caseInsensitive ? value.toLowerCase() : value)
  const base = fold(api.resolve(root))
  const full = fold(api.resolve(target))
  return full !== base && full.startsWith(base.endsWith(separator) ? base : base + separator)
}
