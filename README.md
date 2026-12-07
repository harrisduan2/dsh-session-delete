# dsh-session-delete

给 DSH Web 侧边栏加一个**删除会话**的动作。DSH 自带「新建会话 / 重命名 / 分叉 / 归档」，
但没有删除；这个插件补上它，默认「移入回收站」（可撤销、可恢复），也支持彻底删除。

```
会话行「⋯」菜单
├── 置顶            (ui-workspace)
├── 重命名          (ui-workspace)
├── 分叉            (ui-workspace)
├── 归档            (ui-workspace)
└── 🗑 删除会话      (本插件, order 500, danger)
```

## 功能

- **会话行菜单**新增「删除会话」（红色危险项，排在归档之后）。
- **确认框**先向 Host 探针，显示会话标题、磁盘位置、占用大小，以及是否还有正在运行的工作。
- **两种模式**
  - `移入回收站`（默认）：目录被搬到 `$DSH_HOME/session-trash/<时间戳>-<id>/`，随时可恢复。
  - `彻底删除`：`rm -rf`，不可恢复。
- **回收站面板**：侧边栏多一个垃圾桶图标，点开是一整页回收站——列出每一条的标题、大小、
  删除时间与原始位置，可以逐条 `恢复` / `彻底删除`，也可以 `清空回收站`（清空前会二次确认）。
- **撤销**：删除成功后通知里带「撤销」和「打开回收站」，一键搬回原位或直接跳进面板。
- **批量面板**：侧边栏再多一个列表图标（垃圾桶上方），点开是「批量管理」整页——列出全部会话，
  可搜索、可勾选，一次对多个会话做 `归档` / `取消归档` / `删除`。逐条串行执行，
  一条失败不牵连其它条，结果里点名哪条失败、为什么失败；失败项会留在勾选里方便直接重试。
- **活动保护**：会话还有进行中的回合 / 子智能体 / 后台任务 / 定时提醒时，默认**拒绝**删除，
  除非显式勾选「先停止这些工作，再删除」（走的是与归档完全相同的停止路径）。
- **记账清理**：删除时同步清掉 Workspace 归属、置顶、归档集合与投影缓存，不留幽灵条目。
- **中英双语**：跟随 GUI 语言。

### 回收站在哪

- **界面里**：左侧边栏底部的面板图标区，垃圾桶图标（在「插件」「定时任务」之后）。
  批量管理面板的图标紧挨着它（列表图标），同样可以固定到侧边栏。
- **磁盘上**：`$DSH_HOME/session-trash/`（默认 `~/.dsh/session-trash/`），
  每个条目一个目录，里面的 `trash.json` 记录了原始位置、删除时间与标题。

## 平台支持

Windows / macOS / Linux 都可以用。这不是「理论上能跑」——Windows 上的三处
文件语义差异由 `lib/platform.js` 专门吸收：

| 差异 | 不处理的后果 | 现在的做法 |
|---|---|---|
| 占用中的文件不能删 | 杀毒软件、Windows 搜索索引、OneDrive、另一个 DSH 窗口持句柄时，删会话随机报 `EPERM` | 退避重试 5 次（60+120+240+480ms），`rm` 再叠加 Node 原生的 `maxRetries` |
| 路径大小写不敏感 | 盘符/用户名大小写不同的合法恢复被判成「越界」而拒绝 | `insideRoot()` 在 Windows 上折叠大小写后比较 |
| `rename(2)` 不能跨卷 | DSH_HOME 在 C:、回收站在 D: 时删会话直接失败 | 捕获 `EXDEV` 后退化成「复制 + 删除」，复制成功才动源 |

真到了重试也救不回来的地步，用户看到的是人话而不是 errno：

> 有程序正占用这些文件（常见的是杀毒软件、Windows 搜索索引、OneDrive 同步，
> 或者另一个 DSH 窗口）。稍等几秒再试，或先关掉占用它的程序。

原始错误码仍保留在响应的 `error.details.errno` 里，方便排查。

## 通过自定义索引源安装（推荐：多机、macOS + Windows 通用）

本仓库自带一份 **format 1 插件索引** `index.json`，可以把它当作自建插件市场的索引源。
装一次索引源之后，每台机器都在 DSH 的图形界面里点几下就能安装，不用再跑脚本、
不用 clone 仓库。

### 一次性配置（每台机器做一次）

1. 打开 **设置 → 插件 → 实验性 → 自定义插件索引**。
2. 点「发现 → 添加索引源」，填本仓库 `index.json` 的 raw 地址：

   ```
   https://raw.githubusercontent.com/__GITHUB_USER__/dsh-session-delete/main/index.json
   ```

3. 回到插件面板，在来源里选中这个索引，就能看到「会话删除与批量管理」，
   点安装即可。

**前置条件：目标机器必须装有 git。** 索引里这个插件的来源是 `git`（钉住一个
commit 的完整 SHA），DSH 通过 `git+https://…#<sha>` 拉取。DSH 桌面版**不内置**
git 二进制，所以要自己装：

- **Windows**：[Git for Windows](https://git-scm.com/download/win)，安装时保持
  「Git from the command line」默认选项，装完开个新终端跑 `git --version` 确认。
- **macOS**：`xcode-select --install`（或 `brew install git`）。

没有 git 时安装会报 `prepare`/`spawn git ENOENT` 一类的错误。

### 为什么钉 commit 而不是分支

索引里每个版本都写死一个 40 位 commit SHA。这样：

- 同一个索引在任何机器上装出来的代码**逐字节一致**，不会因为别人推了新提交
  就悄悄变样；
- 供应链上少一个可变点——分支可以被人强推改写，commit SHA 不能。

拉取的是 `git+https`（公开仓库，无需凭据）。仓库若是私有的，这条路径就不适用，
需要改用带凭据的方式或本地 `link:` 安装。

### 发新版本（维护者）

**方式一：本地 git（推荐）**

```bash
# 1. 改代码，提交
git add -A && git commit -m "feat: ..."

# 2. 提升 package.json 里的 version（索引按这个字段展示版本号）

# 3. 重新生成索引：钉住「最后一个改动了插件代码的 commit」
node tools/build-index.mjs

# 4. 提交索引并推送
git add index.json && git commit -m "chore: 生成索引" && git push
```

**方式二：GitHub 网页上传（不用装 git 客户端）**

把文件拖进 GitHub 网页提交，GitHub 会在服务端生成 commit，本地拿不到那个 SHA。
流程反过来走：**先上传，再从 GitHub 读回 SHA。**

```bash
# 1. 网页上传 / 网页编辑，提交到 main

# 2. 一条命令：从 GitHub 读 main 的 HEAD，生成 index.json
node tools/build-index.mjs --repo <你的用户名>/dsh-session-delete --remote

# 3. 把生成的 index.json 也用网页上传提交（覆盖旧的那个）
```

`--remote` 走 GitHub 公开 API 读分支当前 HEAD（无需 token，但仓库必须是公开的）。
它输出的 commit 就是可以钉的那个 SHA；`publishTimestamp` 也用 GitHub 上该
commit 的时间，不会因为你在本地什么时候跑而漂移。

也可以手动指定，跳过 API：

```bash
node tools/build-index.mjs --repo owner/name \
  --commit <40位SHA> --at <unix秒>
```

`--commit` 会跳过本地校验（脚本没法确认那个 SHA 真包含这份 `package.json`），
所以会打印一行提醒——上传后自己核对一次 SHA 对不对。

`tools/build-index.mjs` 会拒绝在**工作区不干净**时生成——否则索引会指向一棵
和你本地看到的不一样的树。它也会自动把 `index.json` 自己排除在外，所以
「生成 → 提交索引 → 再生成」不会让钉住的 commit 每轮漂移一次。

---

## 安装（本地目录 / 离线）

**Windows**：双击 `install.cmd`（或 `powershell -ExecutionPolicy Bypass -File install.ps1`）。

脚本会自动找 profile（装过插件的那个优先），也可以手动指定：

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1 -Profile desktop
powershell -ExecutionPolicy Bypass -File install.ps1 -DryRun     # 只看看会做什么
powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall
```

装完要重启 DSH 才生效（Host 半侧的路由在启动时组合）。`-Restart` 可以代劳，
它会停掉占用 3080 端口的 dsh 进程再拉起来。

**macOS / Linux**：

```bash
bash install.sh           # 安装（把本目录作为 link: 依赖装进 profile）
bash install.sh --restart # 安装后顺带重启 dsh web
```

macOS 也可以直接双击 `安装-删除会话插件.command`。

装哪个 profile 由脚本自动判断：只有一个就装它；有好几个时优先挑**已经装过本插件**的那个
（重复运行是更新，而不是在旁边再装一份），否则默认 `web`。要指定就加
`--profile desktop` / `-Profile desktop`。

安装做两件事：

1. `dsh plugin --profile <名字> add <本目录>`：把本包作为 `link:` 依赖写进
   `$DSH_HOME/profiles/<名字>/package.json`；
2. CLI 的 bundle 协调读到本包的 `dsh.bundle.patch`，自动把 `dsh-session-delete`
   追加进 profile 的 `dsh.profile.bundles`。

因为用的是 `link:`，改完 `lib/` 下的代码**不需要重装**，重启 DSH 即可生效。

**装完必须重启 `dsh web`**：Host 半侧（webserver 路由）与浏览器启动图都在启动时组合。
重启会断开当前页面，但 `~/.dsh/sessions` 里的对话记录不受影响，重新打开页面即可继续。

## 卸载

```bash
bash install.sh --uninstall          # macOS / Linux
```
```powershell
powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall   # Windows
```

或直接编辑 `$DSH_HOME/profiles/<名字>/package.json`，从 `dependencies` 与
`dsh.profile.bundles` 里删掉 `dsh-session-delete`，再重启。回收站目录
`$DSH_HOME/session-trash` 可以自行清空。

## 它是怎么工作的

DSH 没有「删除会话」的 Host 能力：`sessionQuery.listSessions()` 会把磁盘上所有会话都列出来，
而持久化层（`dsh-session-persistence-jsonl`）只有 append/flush，没有 delete。所以本插件
自己实现了删除，并保持 DSH 的记账一致。

### Host 半侧（`lib/index.js`）

一个普通的 Cordis 函数插件，注入 `webServer` 与 `workspaceRegistry`，认领一条前缀路由
`/session-delete`：

| 接口 | 作用 |
|---|---|
| `POST /session-delete/probe` | 报告会话是否存在、目录、大小、是否驻留内存、活动家族、归档/置顶状态、归属工作区 |
| `POST /session-delete/delete` | `{ sessionId, mode: 'trash'\|'purge', stopActivity?, displayTitle? }` |
| `POST /session-delete/restore` | `{ entry }` 或 `{ sessionId }`，把回收站条目搬回原位 |
| `POST /session-delete/trash` | 列出回收站 |
| `POST /session-delete/purge` | `{ entry }` 或 `{ sessionId }`，彻底删除回收站里的某一项 |
| `POST /session-delete/empty` | 清空回收站，返回删除条数与释放字节数 |
| `POST /session-delete/batch-delete` | `{ sessionIds, mode, stopActivity? }`，逐条删除，返回 `{ total, succeeded, failed, results }` |
| `POST /session-delete/batch-archive` | `{ sessionIds, stopActivity? }`，逐条归档（走宿主 `workspaceRegistry.archiveSession`） |
| `POST /session-delete/batch-unarchive` | `{ sessionIds }`，把会话放回侧边栏 |

删除顺序（任一步失败都留痕，不会让会话「半死不活」）：

1. 校验 id 形状 → `workspaceRegistry.sessionKnown()` → 定位磁盘目录
   `<sessionsRoot>/<projectDir>/<encodeSegment(id)>`；
2. 询问 `workspace/session-activity` waterfall；有活动且未授权停止就拒绝；
   授权停止时先 `stopSessionActivity()`，再等活动家族真正清空（最多 8 s）；
3. **拆掉内存里的那一份**（见下节）：`AgentHandle.dispose()` → 必要时退回轮询等待；
4. `rename` 进回收站（同分区，原子）或 `rm -rf`；
5. 清记账：`unpinSession` → `unarchiveSession` → 各 Workspace 的 `detachSession` →
   `sessionProjectionCache` 表项删除。

### 两个容易踩的坑

**一、目录名不是 `session-<id>`。** jsonl 后端的目录名是
`encodeSegment(sessionId)`，不加任何前缀；而会话 id 本身有两种形状——客户端造的
`session-<uuid>` 与 store 造的裸 `<uuid>`。所以正确做法是复刻 `encodeSegment()` 后
按 id 找目录，两种形状都要覆盖。写错的话删除会「成功」但只清了记账，文件还躺在磁盘上。

**二、会话只要被打开过一次就永远在内存里。** DSH 目前没有释放单个会话的公开接口：
`sessionQuery.listSessions()` 会把 `ctx.sessions` 里的活会话一并列出，所以只删文件会
出现「文件没了、列表还在」，残留的写句柄还可能把文件写回来，于是删除被拒绝。

正确的拆除句柄是 `ctx.agents.create()/resume()` 返回的 **AgentHandle**：它的
`dispose()` 正是 DSH 自己关闭插件时用的那条路径（取消 driver → dispose agent scope →
关闭持久化写句柄 → 从 agent/session 两个注册表注销），但
`dsh-api-session-controller` 只取了 `handle.agent` 就把 handle 丢了，事后拿不回来。

本插件因此在加载时把这两个方法包一层，**只记录 handle、不改变任何原有行为**
（原方法、原 `this`、原返回值、原错误都原样透传；安装幂等，卸载时还原），删除前用它
把内存里那一份正确拆掉。没捕获到 handle 时退回「轮询等待 → 仍在内存里就拒绝」，
绝不硬删。

安全边界（与 `/api` 同一套准入策略）：

1. 只接受回环地址的连接；
2. 只接受 `application/json` 的 POST（跨站表单无法伪造该类型，浏览器会先发预检）；
3. 带 `Origin` 时必须与请求的 Host 同源；
4. 组合里存在 `connection` 服务时，直接复用它的 `admit(request)`——
   与 `/api` 完全相同的 Host/Origin 信任栅栏 + 浏览器会话 cookie（缺少 cookie 返回 401）；
5. `sessionId` 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`，且目标目录必须落在
   sessions 根目录之内，杜绝路径穿越。

### 浏览器半侧（`lib/client.js`）

一个动态 client bundle（`window.__ModuleLoader__.load({ id, factory })`，id 必须等于 Loader 行 id）。
它注册这几处：

- `sidebar.workspaces.session.menu.item`（list，root scope）→ 菜单行；
- `sidebar.panellist`（list，root scope）→ 侧边栏的垃圾桶图标；
- `sidebar.panellist`（list，root scope）→ 批量管理图标；
- `main`（keyed，root scope，键为 `session-trash`）→ 回收站整页；
- `main`（keyed，root scope，键为 `session-batch`）→ 批量管理整页；
- `shell.overlay` → 删除确认框；
- `shell.overlay` → 结果通知（带撤销 / 打开回收站）。

批量页的会话目录与归档集合来自根槽位提供的标准 hook（`useSessions` / `useWorkspaces`），
宿主一改就自动重渲染，插件不自己轮询；写操作统一走上面三条批量路由。

通过同源 `fetch('/session-delete/delete', …)` 调 Host。若被删的正是当前正在看的会话，
先调 `uiWorkspace.clearMain()` 切走，好让 Host 释放它，再调用删除；成功后调
`sessions.refresh()` 重新拉取会话目录，行随即从侧边栏消失。

### 为什么走 HTTP 而不是 typert Remote

`ctx.remote.<namespace>` 的命名空间来自代码生成产物（`typert.host.js` /
`typert.remote-client.js`），第三方包没法在运行期注册新命名空间；而
`ctx.webServer.register()` 是公开、稳定的组合点，页面与 Host 同源，因此用一条 JSON POST 通道。

## 开发

```bash
node --test "test/*.test.mjs"
```

- `test/host.test.mjs`：在临时目录上造出假 sessions 树，用假 ctx 与假 req/res 直接跑路由，
  覆盖探针、回收站、恢复、purge、活动拒绝、内存驻留拒绝、三条批量路由（含「一条失败不牵连
  其它条」「去重与上限」「归档集合读不出来时不许整批炸」），以及全部安全边界。
- `test/client.test.mjs`：用假的 `__ModuleLoader__` / `require` 加载 bundle，用一个极小 React
  替身真正渲染组件，覆盖 slot 注册、菜单项、确认框（含探针驱动的活动清单）、通知，
  以及批量面板（列表、搜索、全选只选可见项、失败项保留、三种空态）。

## 可调项

行配置可选（都带缺省值）：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `sessionsRoot` | `$DSH_HOME/sessions` | 覆盖会话根目录（回收站默认放它同级） |
| `drainTimeoutMs` | `8000` | 停止运行中的工作后，等它收敛的上限 |
| `releaseTimeoutMs` | `10000` | 拆除内存中会话的上限 |
| `liveGraceMs` | `1500` | 没有 handle 时轮询等待释放的上限 |

## 已知限制

- 只有当插件在会话被创建之前完成加载时才能捕获到它的 handle。极少数在本插件加载前
  就已存在的活会话（例如启动期由配置直接拉起的 agent）会退回「轮询 → 拒绝」的老路径。
- 恢复只搬回会话目录，不恢复置顶/归档/Workspace 成员关系——会话会以「未分组」等身份回来，
  与「取消归档」的表现一致。
- 删除只处理本机 `jsonl` 持久化后端（`$DSH_HOME/sessions`）的布局。换用其它持久化后端时
  需要用 `sessionsRoot` 行配置指到对应根目录。
- 批量接口串行执行，单次最多 200 个会话——上限是「别让一个手滑的请求把机器锁住半小时」的
  安全阀，不是性能指标。批量归档复用宿主的归档集合，因此归档/取消归档不需要本插件记账。
- Windows 上如果重试 5 次仍被占用（常见于 OneDrive 正在同步整个 `.dsh` 目录，或有实时扫描
  的杀毒软件），删除会失败并提示「先关掉占用它的程序」。把 `$DSH_HOME` 加进杀毒软件和
  OneDrive 的排除列表可以从根上避免。撤销/恢复同理。
- Windows 不写 `session.lock`（POSIX 专用，锁的是 inode），所以本插件也不去动它；两台机器
  共享同一个 `$DSH_HOME` 是不被支持的用法。
