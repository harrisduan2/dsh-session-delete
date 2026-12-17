import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * 这些测试在一个临时 git 仓库里跑真实的 `build-index.mjs`。
 *
 * 为什么不用假的 git：索引最容易出错的地方恰恰是与 git 的交互——HEAD 取没取到、
 * 工作区脏没脏、短状态格式怎么切。这些只有真的 git 才能验。
 */

const SOURCE = fileURLToPath(new URL('../tools/build-index.mjs', import.meta.url))
const PARSER_PACKAGE = '@deepseek-ai/dsh-plugin-market-index'

/**
 * 找到本机 DSH 自带的 format 1 解析器。
 *
 * 不把任何机器上的绝对路径写进仓库：优先用 DSH_PLUGIN_MARKET_INDEX 指定，
 * 其次本仓库 node_modules，最后找 npm 的 npx 缓存。都没有就跳过解析器测试。
 */
function findParserEntry() {
  if (process.env.DSH_PLUGIN_MARKET_INDEX) {
    return existsSync(process.env.DSH_PLUGIN_MARKET_INDEX) ? process.env.DSH_PLUGIN_MARKET_INDEX : undefined
  }

  const candidates = [
    fileURLToPath(new URL(`../node_modules/${PARSER_PACKAGE}/lib/index.js`, import.meta.url)),
  ]
  const npxRoot = join(homedir(), '.npm', '_npx')
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(join(npxRoot, entry, 'node_modules', PARSER_PACKAGE, 'lib/index.js'))
    }
  }
  return candidates.find((candidate) => existsSync(candidate))
}

async function loadParser(t) {
  const entry = findParserEntry()
  if (!entry) {
    t.skip(`未找到 ${PARSER_PACKAGE}；可设置 DSH_PLUGIN_MARKET_INDEX 指向它的 lib/index.js`)
    return undefined
  }
  return import(pathToFileURL(entry).href)
}

const MANIFEST = {
  name: 'dsh-session-delete',
  version: '1.0.0',
  author: 'harrisduan2',
  homepage: 'https://github.com/harrisduan2/dsh-session-delete#readme',
  repository: { type: 'git', url: 'git+https://github.com/harrisduan2/dsh-session-delete.git' },
}

function git(cwd, args, options = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', ...options })
}

/** 造一个已提交的临时仓库，内含 package.json 与 tools/build-index.mjs。 */
async function makeRepo(manifest = MANIFEST) {
  const dir = await mkdtemp(join(tmpdir(), 'dsd-index-'))
  // 脚本用「自身所在目录的上一级」当仓库根，所以必须放在 <repo>/tools/ 下，
  // 否则根会推到临时目录的上一级去。
  await mkdir(join(dir, 'tools'), { recursive: true })
  await cp(SOURCE, join(dir, 'tools', 'build-index.mjs'))
  await writeFile(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'test'])
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'init'])
  return dir
}

function build(dir, args = []) {
  return execFileSync(process.execPath, [join(dir, 'tools', 'build-index.mjs'), ...args], { cwd: dir, encoding: 'utf8' })
}

test('生成的索引能被 DSH 自己的 format 1 解析器接受', async (t) => {
  const dir = await makeRepo()
  try {
    build(dir)
    const parser = await loadParser(t)
    if (!parser) return
    const { parseMarketIndex, marketInstallTarget } = parser
    const text = await readFile(join(dir, 'index.json'), 'utf8')
    const index = parseMarketIndex(JSON.parse(text), 'https://example.com/index.json')

    assert.equal(index.format, 1)
    assert.equal(index.plugins.length, 1)
    const plugin = index.plugins[0]
    assert.equal(plugin.name, 'dsh-session-delete')
    assert.equal(plugin.versions[0].version, '1.0.0')

    const head = git(dir, ['rev-parse', 'HEAD']).trim()
    assert.equal(plugin.versions[0].source.type, 'git')
    assert.equal(plugin.versions[0].source.commit, head, '索引必须钉住代码 commit 的完整 SHA')

    const target = marketInstallTarget(plugin.name, plugin.versions[0])
    assert.match(target.spec, /^git\+https:\/\/github\.com\/harrisduan2\/dsh-session-delete\.git#[0-9a-f]{40}$/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('不写 engines.dsh：预发布 runtime 上写窄了会把用户挡在门外', async () => {
  const dir = await makeRepo()
  try {
    build(dir)
    const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'))
    const engines = index.plugins[0].versions[0].engines
    assert.deepEqual(engines, {}, 'engines 必须是空对象，不能带 dsh 范围')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工作区有未提交改动时拒绝生成', async () => {
  const dir = await makeRepo()
  try {
    await writeFile(join(dir, 'extra.txt'), 'dirty\n', 'utf8')
    assert.throws(() => build(dir), /工作区有未提交的改动/)
    assert.equal(git(dir, ['status', '--porcelain']).includes('extra.txt'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('重复生成是幂等的：产物自己变脏不算脏', async () => {
  const dir = await makeRepo()
  try {
    const first = build(dir)
    // 第二次必须成功——index.json 是上一次的产物，不能把它当成未提交改动拦下来。
    const second = build(dir)
    assert.match(first, /已写入/)
    assert.match(second, /已写入/)
    // 同一个 HEAD 生成两次，内容必须逐字节相同。
    const a = await readFile(join(dir, 'index.json'), 'utf8')
    build(dir)
    assert.equal(await readFile(join(dir, 'index.json'), 'utf8'), a)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('提交索引本身不会移动被钉住的 commit（防死循环）', async () => {
  const dir = await makeRepo()
  try {
    build(dir)
    const first = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).plugins[0].versions[0].source.commit
    // 模拟正常发布流程：生成 → 提交索引 → 再生成。
    git(dir, ['add', 'index.json'])
    git(dir, ['commit', '-qm', 'chore: index'])
    build(dir)
    const second = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).plugins[0].versions[0].source.commit
    // 索引钉的是「最后一次改代码的 commit」，提交 index.json 不该让它漂移，
    // 否则每次发布都要多提交一轮，永远追不上自己。
    assert.equal(second, first, '提交索引不应改变钉住的 commit')
    // 而此时 HEAD 确实已经前进——正好证明没有钉 HEAD。
    assert.notEqual(git(dir, ['rev-parse', 'HEAD']).trim(), first)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('新 commit 后重新生成会更新 SHA', async () => {
  const dir = await makeRepo()
  try {
    build(dir)
    const before = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).plugins[0].versions[0].source.commit
    await writeFile(join(dir, 'CHANGELOG.md'), 'x\n', 'utf8')
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'change'])
    build(dir)
    const after = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).plugins[0].versions[0].source.commit
    assert.notEqual(after, before)
    assert.equal(after, git(dir, ['rev-parse', 'HEAD']).trim(), '改代码后应钉住新的 HEAD')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('没有 commit 的仓库直接报错，而不是生成一个假 SHA', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsd-index-'))
  try {
    await mkdir(join(dir, 'tools'), { recursive: true })
    await cp(SOURCE, join(dir, 'tools', 'build-index.mjs'))
    await writeFile(join(dir, 'package.json'), `${JSON.stringify(MANIFEST, null, 2)}\n`, 'utf8')
    git(dir, ['init', '-q'])
    assert.throws(() => build(dir), /还不是 git 仓库，或者还没有任何 commit/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('--repo 覆盖仓库名：仓库还没建时也能先生成', async () => {
  const dir = await makeRepo()
  try {
    const output = build(dir, ['--repo', 'someone/other-name'])
    assert.match(output, /repo\s+: someone\/other-name/)
    const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'))
    assert.equal(index.plugins[0].repository.url, 'https://github.com/someone/other-name')
    assert.match(index.plugins[0].versions[0].source.url, /someone\/other-name/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('--commit 允许钉住本地不存在的 commit（网页上传场景）', async (t) => {
  const dir = await makeRepo()
  try {
    const parser = await loadParser(t)
    if (!parser) return
    // 一个本地绝对没有的 SHA，模拟「GitHub 网页上传后才知道」的情况。
    const remote = 'a'.repeat(40)
    build(dir, ['--commit', remote, '--at', '1700000000'])
    const version = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).plugins[0].versions[0]
    assert.equal(version.source.commit, remote)
    assert.equal(version.publishTimestamp, 1700000000)

    // 产物仍然要能过真实解析器。
    const { parseMarketIndex, marketInstallTarget } = parser
    const index = parseMarketIndex(JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')), 'https://e/x.json')
    assert.match(marketInstallTarget(index.plugins[0].name, index.plugins[0].versions[0]).spec, new RegExp(`#${remote}$`))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('--commit 不合法时报错，而不是生成一个坏索引', async () => {
  const dir = await makeRepo()
  try {
    // 短 SHA、大写、非十六进制都必须拒绝：格式要求严格 40 位小写。
    assert.throws(() => build(dir, ['--commit', 'abc123']), /必须是完整的 40 位小写十六进制/)
    assert.throws(() => build(dir, ['--commit', 'A'.repeat(40)]), /必须是完整的 40 位小写十六进制/)
    assert.throws(() => build(dir, ['--commit', 'z'.repeat(40)]), /必须是完整的 40 位小写十六进制/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('--commit 模式跳过脏检查：本地树和远端 commit 没有可比性', async () => {
  const dir = await makeRepo()
  try {
    await writeFile(join(dir, 'scratch.txt'), 'dirty\n', 'utf8')
    // 默认模式拒绝
    assert.throws(() => build(dir), /工作区有未提交的改动/)
    // --commit 模式放行（此时钉的是另一棵树，脏检查无从谈起）
    build(dir, ['--commit', 'b'.repeat(40)])
    assert.match(await readFile(join(dir, 'index.json'), 'utf8'), /bbbb/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('--remote 是不带值的开关，不会吞掉后面的参数', async () => {
  const dir = await makeRepo()
  try {
    // 回归测试：之前把 --remote 写成消费下一个参数，`--remote --out x.json`
    // 会把 `--out` 吃掉，然后拿 `x.json` 当未知参数报错。
    // 这里用一个必然 404 的仓库名，只要报错是「读不到 … 的 HEAD」就说明解析正确。
    assert.throws(
      () => build(dir, ['--repo', 'nobody/nonexistent-repo-xyz', '--remote', '--out', 'other.json']),
      /读不到 .* 的 HEAD/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('--remote 在仓库不存在时给的是人话，不是堆栈', async () => {
  const dir = await makeRepo()
  try {
    assert.throws(
      () => build(dir, ['--repo', 'nobody/nonexistent-repo-xyz', '--remote']),
      (error) => /读不到 .*nobody\/nonexistent-repo-xyz@main 的 HEAD/.test(error.message) &&
        /公开/.test(error.message),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('不认识的参数会报错而不是被静默忽略', async () => {
  const dir = await makeRepo()
  try {
    assert.throws(() => build(dir, ['--nonsense']), /不认识的参数/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
