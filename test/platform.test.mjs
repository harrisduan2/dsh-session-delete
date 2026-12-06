/**
 * `lib/platform.js` 的离线测试。
 *
 * 这个模块存在的理由是 Windows 的文件语义差异，而测试必须能在 macOS/Linux 上
 * 跑，所以全部用「注入错误码」代替「真的在 Windows 上跑」：重试、跨卷回退、
 * 大小写折叠都是纯逻辑，只要能把 `EPERM`/`EXDEV` 造出来就能验证。
 *
 * 运行：node --test "test/*.test.mjs"
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import test from 'node:test'

import {
  describeFsError,
  insideRoot,
  isRetryableFsError,
  mkdirWithRetry,
  renameWithRetry,
  rmWithRetry,
  withFsRetry,
  writeFileWithRetry,
} from '../lib/platform.js'

/** 造一个带指定 `code` 的错误，模拟 Node 抛出的文件系统错误。 */
function fsError(code, message = `fake ${code}`) {
  return Object.assign(new Error(message), { code })
}

/**
 * 一个「前 N 次失败、之后成功」的函数。
 *
 * 这是重试逻辑唯一需要验证的行为：暂时性占用应该被吃掉，永久性错误应该立刻
 * 冒泡——两种都在这一个夹具里表达。
 */
function flaky(failures, code = 'EPERM') {
  let calls = 0
  return {
    get calls() {
      return calls
    },
    run: async () => {
      calls += 1
      if (calls <= failures) throw fsError(code)
      return `ok after ${calls}`
    },
  }
}

test('暂时性占用会被重试吃掉，永久性错误立刻冒泡', async () => {
  const recovered = flaky(2)
  assert.equal(await withFsRetry('rename', recovered.run, { attempts: 5, delayMs: 0 }), 'ok after 3')
  assert.equal(recovered.calls, 3)

  const permanent = flaky(99, 'EACCES')
  await assert.rejects(
    () => withFsRetry('rename', permanent.run, { attempts: 3, delayMs: 0 }),
    (error) => error.code === 'EACCES',
  )
  // 三次尝试后放弃：重试不是无限循环，用户不该等一个永远不成功的操作。
  assert.equal(permanent.calls, 3)
})

test('重试耗尽后把最后一次的错误原样抛出来', async () => {
  const failing = flaky(99)
  await assert.rejects(
    () => withFsRetry('rm', failing.run, { attempts: 2, delayMs: 0 }),
    (error) => error.code === 'EPERM',
  )
  assert.equal(failing.calls, 2)
})

test('只有「稍等一下就好」的错误码算可重试', () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']) {
    assert.equal(isRetryableFsError(fsError(code)), true, `${code} 应该可重试`)
  }
  // 目录真的不见了，重试一百次也还是不见。
  for (const code of ['ENOENT', 'ENOTDIR', 'EXDEV', 'ENOSPC', 'EISDIR']) {
    assert.equal(isRetryableFsError(fsError(code)), false, `${code} 不该重试`)
  }
  assert.equal(isRetryableFsError(undefined), false)
  assert.equal(isRetryableFsError(new Error('没有 code')), false)
})

test('真实文件：写、建目录、删都能通过重试层正常工作', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-platform-'))
  const dir = join(home, 'a', 'b')
  await mkdirWithRetry(dir)
  const file = join(dir, 'trash.json')
  await writeFileWithRetry(file, '{"ok":true}', 'utf8')
  assert.equal(await readFile(file, 'utf8'), '{"ok":true}')
  await rmWithRetry(dir, { recursive: true })
  assert.equal(existsSync(dir), false)
  // force: true 保证删不存在的路径不算错（清空回收站时会重复调用）。
  await rmWithRetry(dir, { recursive: true })
})

test('renameWithRetry 在跨卷时退化成「复制 + 删除」，且源目录不再留下', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-platform-xdev-'))
  const from = join(home, 'from')
  const to = join(home, 'to')
  await mkdir(from, { recursive: true })
  await writeFile(join(from, 'keep.txt'), 'payload', 'utf8')
  await mkdir(join(from, 'nested'))
  await writeFile(join(from, 'nested', 'deep.txt'), 'deep', 'utf8')

  // 注入一个永远抛 EXDEV 的 rename，逼它走回退分支——同一块临时盘上真造不出
  // 跨卷错误，但不验证这条分支就等于没验证「用户把 DSH_HOME 放在另一块盘」。
  let attempts = 0
  const crossDevice = async () => {
    attempts += 1
    throw fsError('EXDEV')
  }
  await renameWithRetry(from, to, { rename: crossDevice })

  // EXDEV 不是可重试错误，应该只试一次就切到复制路径，而不是空转 5 次。
  assert.equal(attempts, 1)
  assert.equal(existsSync(from), false)
  assert.equal(await readFile(join(to, 'keep.txt'), 'utf8'), 'payload')
  // 递归也要复制：只搬一层的回退会在恢复会话时丢子目录。
  assert.equal(await readFile(join(to, 'nested', 'deep.txt'), 'utf8'), 'deep')
})

test('renameWithRetry 遇到非跨卷错误时原样抛，不做复制', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-platform-notxdev-'))
  const from = join(home, 'from')
  const to = join(home, 'to')
  await mkdir(from, { recursive: true })
  await writeFile(join(from, 'keep.txt'), 'payload', 'utf8')

  // 权限不足不是「换个方式搬」能解决的：硬去复制会留下一份半残的目标目录，
  // 用户下次恢复时会撞上一个不该存在的路径。
  await assert.rejects(
    () => renameWithRetry(from, to, { rename: async () => { throw fsError('EACCES') } }),
    (error) => error.code === 'EACCES',
  )
  assert.equal(existsSync(to), false)
  assert.equal(existsSync(join(from, 'keep.txt')), true)
})

test('insideRoot 在大小写敏感与不敏感两种模式下都拒绝越界路径', () => {
  const root = resolve(tmpdir(), 'dsh-inside-root')
  assert.equal(insideRoot(root, join(root, 'child')), true)
  // root 自身不算「在 root 之内」：删掉整个 sessions 根是灾难。
  assert.equal(insideRoot(root, root), false)
  // 前缀相同但不是一个目录：`/tmp/x` 与 `/tmp/xyz` 必须分开。
  assert.equal(insideRoot(root, `${root}-evil`), false)
  assert.equal(insideRoot(root, join(root, '..', 'outside')), false)
})

test('insideRoot 在 Windows 上按大小写不敏感比较（盘符与用户名大小写）', () => {
  const root = resolve(tmpdir(), 'DshRoot', 'Sessions')
  const upper = root.toUpperCase()
  // 强制按 Windows 语义比较：同一个目录的两种写法必须视为同一条路径，
  // 否则「从回收站恢复」会因为大小写不同被判成越界而拒绝。
  assert.equal(insideRoot(root, join(upper, 'CHILD'), { caseInsensitive: true }), true)
  assert.equal(insideRoot(root, join(upper, '..', 'ELSEWHERE'), { caseInsensitive: true }), false)
  // 大小写敏感模式下这两个是不同的目录，不能混为一谈。
  const differing = join(root.toLowerCase(), 'child')
  if (differing !== join(root, 'child')) {
    assert.equal(insideRoot(root, differing, { caseInsensitive: false }), false)
  }
})

test('insideRoot 用真实的 Windows 路径形态验证（反斜杠 + 盘符）', () => {
  const root = 'C:\\Users\\X\\.dsh\\sessions'
  // flavor:'win32' 让这段代码在 macOS 上也走 win32 的 resolve/sep——
  // 否则它是全仓最有机会在用户机器上第一次崩的那行代码。
  const win = (target) => insideRoot(root, target, { flavor: 'win32' })

  assert.equal(win('C:\\Users\\X\\.dsh\\sessions\\--project--\\session-1'), true)
  // 同一个目录的小写写法必须放行：Windows 用户从回收站恢复时，
  // 路径大小写跟当初落盘时不一致是常态。
  assert.equal(win('c:\\users\\x\\.dsh\\sessions\\--project--\\session-1'), true)
  // 前缀相同的兄弟目录不是子目录。
  assert.equal(win('C:\\Users\\X\\.dsh\\sessions-evil\\x'), false)
  // 根目录自身不算「在根之内」：删掉整个 sessions 根是灾难。
  assert.equal(win('C:\\Users\\X\\.dsh\\sessions'), false)
  // 换盘。
  assert.equal(win('D:\\elsewhere'), false)
  // 向上越界（resolve 会把它折叠回 sessions 之外）。
  assert.equal(win('C:\\Users\\X\\.dsh\\sessions\\..\\other'), false)
})

test('文件系统错误被翻译成用户能看懂的一句话，而不是 errno', () => {
  const occupied = describeFsError(fsError('EPERM'))
  assert.equal(typeof occupied, 'string')
  // 用户看到的是「有程序占用」，不是 `EPERM: operation not permitted, rename ...`。
  assert.match(occupied, /占用|权限/)
  assert.doesNotMatch(occupied, /EPERM|operation not permitted/)

  assert.match(describeFsError(fsError('EXDEV')), /磁盘|分区|盘/)
  assert.match(describeFsError(fsError('ENOSPC')), /空间/)
  assert.match(describeFsError(fsError('EROFS')), /只读/)

  // Windows 的措辞要点名「谁在占用」——用户能据此去关掉那个程序。
  // 这条分支在 macOS 上不会被自然触发，所以显式指定平台来验证。
  const winOccupied = describeFsError(fsError('EPERM'), { windows: true })
  assert.match(winOccupied, /杀毒软件|搜索索引|OneDrive/)
  assert.doesNotMatch(winOccupied, /EPERM/)
  // 非 Windows 上不该劝人去关掉「Windows 搜索索引」。
  const posixOccupied = describeFsError(fsError('EPERM'), { windows: false })
  assert.doesNotMatch(posixOccupied, /Windows/)
  // 不认识的错误码交回调用方兜底，不能凭空编一句话。
  assert.equal(describeFsError(fsError('EWHATEVER')), undefined)
  assert.equal(describeFsError(undefined), undefined)
})

test('trash 目录名与 sep 无关：路径拼接始终用 join', () => {
  // 历史教训：手写 `${root}/${id}` 在 Windows 上会拼出反斜杠混正斜杠的路径，
  // 落在 insideRoot 的前缀比较里就会误判。这里钉死「用 join 的结果」。
  const trashRoot = join(tmpdir(), 'dsh-trash')
  const entry = join(trashRoot, `1700000000000-session-1`)
  assert.equal(entry.includes('/\\'), false)
  assert.equal(entry.includes('\\/'), false)
  assert.equal(entry.startsWith(trashRoot + sep), true)
  assert.equal(insideRoot(trashRoot, entry), true)
})
