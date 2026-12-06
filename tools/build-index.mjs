#!/usr/bin/env node
/**
 * 生成 DSH 插件市场索引（format 1）。
 *
 * 索引里的每一版都必须钉死一个 40 位 commit SHA —— 这是格式的硬要求
 * （`source.commit` 不匹配 `^[0-9a-f]{40}$` 会被直接判非法），也是安全边界：
 * 用户点安装时拿到的永远是评审过的那一棵树，而不是仓库当下的 HEAD。
 *
 * 因此本脚本必须在 commit 之后、push 之后运行：先有树，再有索引。
 *
 * 用法：
 *   node tools/build-index.mjs                 # 用当前 HEAD 与 package.json 版本
 *   node tools/build-index.mjs --repo owner/x  # 覆盖自动推断的仓库名
 *   node tools/build-index.mjs --out index.json
 */
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
}

/**
 * 原样返回 stdout，不 trim。
 *
 * `git status --porcelain` 的短格式是 `<XY> <path>`，XY 里的空格是有意义的：
 * 只有工作区改动、没暂存时首行是 `" M index.json"`。trim() 会吃掉这个前导空格，
 * 让按列宽解析整体偏移一个字符。
 */
function gitRaw(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' })
}

function parseArgs(argv) {
  const options = { out: join(ROOT, 'index.json'), repo: undefined, commit: undefined, at: undefined, remote: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out') options.out = resolve(argv[index += 1])
    else if (arg === '--repo') options.repo = argv[index += 1]
    else if (arg === '--commit') options.commit = argv[index += 1]
    else if (arg === '--at') options.at = argv[index += 1]
    // --remote 是开关，不带值：写成 `options.remote = argv[index += 1]`
    // 会吞掉下一个参数（比如 --out），然后把它的值当成未知参数报错。
    else if (arg === '--remote') options.remote = true
    else if (arg === '--branch') options.branch = argv[index += 1]
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        '用法：node tools/build-index.mjs [--repo owner/name] [--out index.json]\n' +
          '                              [--commit <40位sha>] [--at <unix秒>]\n' +
          '\n' +
          '  --commit  指定要钉住的 commit，而不是从本地 git 历史里取。\n' +
          '            用于「网页上传」这类本地没有该 commit 的场景。\n' +
          '  --at      与 --commit 搭配，指定该 commit 的时间（unix 秒）。\n' +
          '            省略时用当前时间。\n' +
          '  --remote  从 GitHub 读 origin 分支的 HEAD 当作 commit（网页上传后用）。\n' +
          '  --branch  与 --remote 搭配，默认 main。\n'
      )
      process.exit(0)
    } else throw new Error(`不认识的参数：${arg}`)
  }
  return options
}

/** 从 package.json 的 repository.url 里取出 owner/name。 */
function repoFromManifest(manifest) {
  const url = manifest.repository?.url
  if (typeof url !== 'string') return undefined
  const match = /github\.com[/:]([^/]+)\/([^/#]+?)(?:\.git)?(?:#.*)?$/.exec(url)
  return match === null ? undefined : `${match[1]}/${match[2]}`
}

const options = parseArgs(process.argv.slice(2))
const manifest = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
const repo = options.repo ?? repoFromManifest(manifest)
if (repo === undefined) {
  throw new Error('推断不出 GitHub 仓库名：请给 package.json 加 repository.url，或用 --repo owner/name 指定。')
}

const relativeOut = relative(ROOT, options.out).split(sep).join('/')

let commit
let committedAt
if (options.remote !== undefined) {
  // 网页上传后用这个：commit 是 GitHub 生成的，本地历史里没有，
  // 但可以直接问 GitHub 要分支当前的 HEAD。
  const branch = options.branch ?? 'main'
  const api = `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`
  let payload
  try {
    const response = await fetch(api, { headers: { accept: 'application/vnd.github+json' } })
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
    payload = await response.json()
  } catch (error) {
    throw new Error(
      `读不到 ${repo}@${branch} 的 HEAD：${error instanceof Error ? error.message : String(error)}\n` +
        '       仓库要已推送、且是公开的（GitHub API 未认证时读不到私有仓库）。',
    )
  }
  commit = payload?.sha
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`GitHub 返回的 sha 不合法：${String(commit)}`)
  }
  const stamp = Date.parse(payload?.commit?.committer?.date ?? '')
  committedAt = Number.isFinite(stamp) ? Math.floor(stamp / 1000) : Math.floor(Date.now() / 1000)
  process.stderr.write(`从 GitHub 读到 ${repo}@${branch} = ${commit}\n`)
} else if (options.commit !== undefined) {
  // 外部指定的 commit：本地不需要有这个对象。
  // 网页上传（把文件拖进 GitHub 网页）就是这种场景——commit 是 GitHub 侧生成的，
  // 本地无从得知，只能上传完之后再回来填。
  commit = options.commit
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`--commit 必须是完整的 40 位小写十六进制 SHA，收到：${commit}`)
  }
  committedAt = options.at === undefined ? Math.floor(Date.now() / 1000) : Number(options.at)
  if (!Number.isSafeInteger(committedAt) || committedAt <= 0) {
    throw new Error(`--at 必须是正整数（unix 秒），收到：${options.at}`)
  }
  // 让用户知道我们没法核对这个 SHA 对应哪棵树——网页上传后很容易贴错。
  process.stderr.write(
    `注意：--commit 跳过了本地校验，无法确认 ${commit} 是否真的包含这份 package.json。\n` +
      '      上传后请用 `git ls-remote` 或网页核对一次。\n',
  )
} else {
  try {
    // 不能直接用 HEAD。
    //
    // index.json 是本脚本的产物，提交它本身就会移动 HEAD；如果索引钉 HEAD，
    // 每提交一次索引就会让下一次生成的 SHA 变一次，永远追不上自己（死循环）。
    // 而这个文件并不在 package.json 的 files 里，不属于插件内容。
    //
    // 所以取「最后一个改动了插件代码的 commit」：把输出文件从 pathspec 里排除掉。
    // 这样无论提交多少次索引，只要代码没动，生成的索引就逐字节相同。
    commit = git(['log', '-1', '--format=%H', '--', '.', `:(exclude)${relativeOut}`])
    committedAt = Number(git(['log', '-1', '--format=%ct', commit]))
  } catch {
    throw new Error('当前目录还不是 git 仓库，或者还没有任何 commit。先 `git init && git add -A && git commit`。')
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`HEAD 不是完整的 40 位 SHA：${commit}`)
}

// 有未提交改动时，索引会指向一棵「和你本地看到的不一样」的树。这是最容易踩的坑，
// 所以直接拒绝，而不是警告一句就放行。
//
// 输出文件本身要排除掉：index.json 是本脚本的产物，重新生成必然让它变脏，
// 不排除的话第二次跑就永远失败。它引用的是「生成本文件时的那次 commit」，
// 之后再提交 index.json 并不会改变插件代码树的 SHA。
// git 的短状态格式是 `<XY> <path>`：XY 两列各一字符（可能为空格），随后一个空格，
// 路径从第 4 个字符开始。所以这里必须用未 trim 的原始输出，按列宽切。
//
// --commit 指向远端 commit 时（网页上传场景），本地这棵树和它没有可比性，
// 脏检查也失去意义，直接跳过。
const dirty = options.commit === undefined && options.remote === undefined
  ? gitRaw(['status', '--porcelain'])
      .split('\n')
      .filter((line) => line !== '')
      // 重命名条目形如 `R  old -> new`，两边都要看。
      .filter((line) => !line.slice(3).split(' -> ').some((path) => path.trim() === relativeOut))
      .join('\n')
  : ''
if (dirty !== '') {
  throw new Error(`工作区有未提交的改动，先 commit 再生成索引：\n${dirty}`)
}

// 索引标题跟随 manifest.author，而不是写死：换账号 / 换机器重推时不需要改这里。
const owner = manifest.author || repo.split('/')[0]
const index = {
  format: 1,
  title: { en: `${owner} DSH plugins`, zh: `${owner} 的 DSH 插件` },
  description: {
    en: 'Self-hosted index for plugins published from this GitHub account.',
    zh: '本账号自建插件的索引源。',
  },
  metadata: {
    categories: {
      'session-management': { title: { en: 'Session management', zh: '会话管理' } },
    },
    labels: {},
    sortKeys: {},
  },
  plugins: [
    {
      name: manifest.name,
      title: { en: 'Session Delete & Bulk Manage', zh: '会话删除与批量管理' },
      description: {
        en: 'Delete sessions into a recycle bin with undo, plus a bulk panel to archive, unarchive or delete many sessions at once.',
        zh: '删除会话进回收站、可撤销恢复；另有批量面板，一次对多个会话归档 / 取消归档 / 删除。',
      },
      author: manifest.author,
      homepage: manifest.homepage,
      repository: { url: `https://github.com/${repo}` },
      metadata: {
        category: 'session-management',
        keywords: ['session', 'delete', 'trash', 'archive', 'batch', 'recycle-bin'],
        labels: [],
        sortKeys: {},
      },
      versions: [
        {
          version: manifest.version,
          publishTimestamp: committedAt,
          // 没有 npm 包，只能走 git 源。commit 钉死了安装内容。
          source: { type: 'git', url: `https://github.com/${repo}`, commit },
          // 不写 engines.dsh：本机 runtime 是 0.2.2-rc.5 这类预发布版本，而 semver
          // 的预发布比较只在同一个 [major,minor,patch] 元组内成立 —— `>=0.2.1-rc.0`
          // 对 0.2.2-rc.5 判定为 false。写窄了会把人挡在门外，写宽了又不诚实。
          engines: {},
        },
      ],
    },
  ],
}

await writeFile(options.out, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
process.stdout.write(`已写入 ${options.out}\n  repo   : ${repo}\n  commit : ${commit}\n  version: ${manifest.version}\n`)
