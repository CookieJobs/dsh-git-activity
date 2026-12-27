# dsh-git-activity · 项目进展看板

[![CI](https://github.com/CookieJobs/dsh-git-activity/actions/workflows/ci.yml/badge.svg)](https://github.com/CookieJobs/dsh-git-activity/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-git-activity?label=npm)](https://www.npmjs.com/package/dsh-git-activity)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.3.0--rc.4%2B-4f6bff)](https://github.com/CookieJobs/dsh-git-activity)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

[English](README.md) | 中文

一个 DeepSeek Harness（DSH）插件，回答每天都会问的两个问题：**我这些项目最近动了什么，现在什么需要我处理？**

它只读地读取本地 Git —— 不需要 GitHub/GitLab 账号、不需要 token，核心扫描也不联网 —— 所以不管提交是 DSH 里的
Agent 做的，还是别的 Agent、你的编辑器、你自己的终端做的，都会出现在同一个视图里。
它再补上提交图看不到的部分：需要人跟进的待办列表、按 DSH 会话汇总的未提交工作账本，以及只读的 worktree 上下文。

核心功能只读本地；唯一的可选联网是匿名使用统计，**默认不发送任何数据**，必须由你在看板里明确开启（见[匿名使用统计与隐私](#匿名使用统计与隐私)）。

![项目进展看板：概览信息带、每个项目一行（分支、未提交数、每日提交柱状图、最近一次提交），以及跨仓库合并的提交时间线](docs/board.zh.png)

## 为什么做这个

DSH 给你的是「一个 Session」，不是「一个项目的全貌」。如果你还会在别的 Agent 或编辑器里提交代码，
就没有任何地方能告诉你「今天哪些项目动了」。这个插件补上这个位置，并且在每个会话里放一行紧凑状态，
不用离开对话就能看到当前项目在什么状态。并行会话留下的未提交改动也由看板标出：哪些还没收尾、
属于哪个会话，以及这条归属的证据强弱。

## 你会得到什么

| 位置 | 内容 |
| --- | --- |
| **左侧栏 → 看板图标** | 完整看板：概览信息带、每个工作区一行（分支、领先/落后、未提交数、每日提交柱状图、最近一次提交、陈旧信号），以及跨仓库合并的提交时间线。可切换 7 / 14 / 30 天窗口。 |
| **需要跟进** | 看板顶部只列真正需要动作的事项：仍连着 DSH 会话的未提交文件（优先级最高，可直接打开会话）、放置很久的未提交改动、多日未推的提交、没有上游的分支。每条都写明原因和下一步；可以「稍后提醒（1 天）」或「已处理」，同一问题不再提醒，问题指纹变化（新改动、新提交、分支/HEAD 变化等）才重新出现；静默项可以一键恢复。 |
| **Agent 工作账本** | 按 DSH 会话汇总当前仍未提交的文件，显示项目/仓库/路径与归属证据（`文件工具日志`、`会话改动快照` 或 `时间窗推断`），一键打开对应会话；没有归属的未提交文件单独计数，不瞎猜。 |
| **「自上次查看以来」** | 每次打开看板的首次加载会显示一条横幅，统计上次看板之后各项目新增的提交；关掉后本次不再出现，下次访问重新计算。 |
| **点开一条提交** | 在页面内看这条提交：作者、增删行数、按文件分块的 hunk（新增/删除用颜色区分），以及「← 回到看板」。时间线和卡片的提交列表都能点。 |
| **右侧栏详情** | 该项目的详情标签：分支与上游、改动文件、每日柱状图、完整提交列表，以及「打开完整看板」。 |
| **Worktrees** | 仓库有多个 worktree 时：显示分支或分离头指针、未提交数、锁定/可清理状态，以及哪些已合并且干净的 worktree 可回收。每个 worktree 还列出所属 DSH 会话（活跃 cwd 与归属表里的未提交文件）。全程只读，插件绝不创建、移除或清理 worktree。 |
| **改动文件 → 会话** | 被某个 DSH 会话改动过的未提交文件会标出会话名，点标签直接跳到那个会话。 |
| **多仓库（monorepo）** | 一个工作区里有多个仓库时，按仓库分行并标出仓库名与相对路径，而不是混在一起。 |
| **陈旧信号** | 按仓库标出：多少天没提交、改动放了多少天、提交了几天没推、分支没有上游。 |
| **复制周报 / 摘要** | 把当前窗口渲染成 Markdown 复制到剪贴板，可直接贴进 PR、站会记录或群消息：先给前三条需要跟进的事项，再给「自上次查看以来」的新增，然后按 Conventional Commit 类型（`feat`、`fix`、`docs`、`refactor` 等）分组提交。 |
| **会话内**（输入框下方） | 当前项目的一行状态：分支、未提交文件数、窗口内提交数、最近一次提交。点它打开详情面板。 |
| **新建 Session 页** | 工作区/预设控件旁边一个紧凑的「分支 / 未提交」徽标，开聊前就知道状态。 |
| **Agent 工具** | `git_activity(days)` 返回看板数据，`git_activity_digest(days, language)` 渲染 Markdown 摘要。都是只读。 |

点一条提交会在右侧栏打开它的改动：

![右侧栏的提交视图：标题、作者、增删行数，以及可折叠的按文件 hunk，新增与删除用颜色区分](docs/diff.zh.png)

还支持**隐藏**不想跟的项目：隐藏后它会从看板、概览数字、提交时间线和会话内状态条里一并移出，
「项目」标题旁的「已隐藏 N 个」可以单个或全部恢复。

## 环境要求

- DSH **0.3.0-rc.4** 或更新（Web / 桌面客户端；这是一个 UI 插件）。插件 HTTP 路由使用 WebServer 的
  `auth` 策略与处理函数收到的 Peer。
- `PATH` 里有 `git`。
- 零依赖、无构建步骤：浏览器半身是普通的 `window.__ModuleLoader__` 模块，Host 半身只用 Node 内置能力和仓库内普通 ESM 文件。

## 安装

### 从插件市场安装（推荐）

「发现」标签里安装的就是已发布到 npm 的包。

1. 打开 **设置 → 插件 → 发现**（或插件页的「发现」标签），添加这个索引地址：

   ```
   https://raw.githubusercontent.com/CookieJobs/dsh-git-activity/main/market/index.json
   ```

2. 找到 **项目进展看板** 并安装。
3. 刷新页面（⌘R / Ctrl-R）。左侧栏的面板图标列表里（插件、定时任务旁边）会多一个看板图标。

### 从 npm 安装

包已发布到 npm，凡是 DSH 需要填 registry spec 的地方都可以直接用：

```
dsh-git-activity
```

`0.1.0` 是本地手工发布的；之后版本改由 GitHub OIDC Trusted Publishing 发布，会带 provenance 证明
（`npm audit signatures` 可校验）。任何版本的 tarball 都能和 registry 记录核对：

```sh
npm view dsh-git-activity@0.1.0 dist.integrity dist.shasum
```

### 从本地目录安装

```sh
git clone https://github.com/CookieJobs/dsh-git-activity.git
```

然后在 DSH 里：**插件** → **添加插件** → 选择刚 clone 的 `dsh-git-activity` 目录；如果 bundle 没有
自动启用，手动启用；刷新页面。

**请不要移动 clone 下来的目录**：本地安装保存的是指向它的链接，不是副本。卸载时在**插件**页面移除即可；
插件不会往仓库目录里写任何东西。

## 配置

默认值写在 `cordis.patch.yml`。要改就在自己的
`~/.dsh/profiles/<profile>/cordis.patch.yml` 里用同一个 id 覆盖（覆盖是替换整段 `config`，不是深合并）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `days` | `14` | 默认提交窗口（天） |
| `maxCommits` | `30` | 每个仓库最多回传的提交条数 |
| `historyLimit` | `400` | 计算每日柱状图时每个仓库最多读的提交条数 |
| `scanChildren` | `true` | 工作区本身不是仓库时，是否扫描其直接子目录里的仓库 |
| `cacheMs` | `8000` | 扫描结果复用时长；页面轮询不会反复拉起 git |
| `gitTimeoutMs` | `6000` | 单条 git 命令超时 |
| `maxReposPerWorkspace` | `16` | 每个工作区最多识别的子仓库数 |
| `extraRepos` | `[]` | 额外纳管的仓库绝对路径（不在任何工作区里也能看） |
| `staleCommitDays` | `30` | 多少天没提交算「陈旧」 |
| `staleDirtyDays` | `7` | 未提交改动放多少天算「陈旧」 |
| `staleUnpushedDays` | `3` | 提交多少天没推算「陈旧」 |
| `maxDiffLines` | `400` | 单条提交最多返回的 diff 行数 |
| `maxDiffFiles` | `30` | 单条提交最多返回的文件数 |
| `maxWorktrees` | `8` | 每个仓库最多检查的 worktree 数；被截断时仍会显示完整总数 |
| `morningBrief` | 关闭 | 创建每日晨报定时任务，见下文 |
| `backfillSessions` | `150` | 启动时回填一次归属，最多扫描多少个会话 |
| `backfillDays` | `90` | 回填往回看多少天 |
| `telemetry.enabled` | `true` | 是否在看板页脚提供默认折叠的匿名统计设置；`false` 隐藏该设置并完全关闭发送 |
| `telemetry.endpoint` | 内置官方采集端 | 自建匿名统计采集端时覆盖，见[隐私说明](docs/TELEMETRY.zh.md) |

```yaml
- insert:
    - id: git-activity
      name: 'dsh-git-activity'
      config:
        days: 30
        scanChildren: false
        cacheMs: 15000
        extraRepos:
          - /Users/me/work/another-repo
```

## 每日晨报

给 Agent 一条定时指令，就能每天早上收到摘要 —— 用的是 DSH 自己的**自动化任务**机制，任务在自动化页面里可见、可改、可删：

> 每天早上 8 点总结一下昨天各仓库的进展。

Agent 会用 `schedule_create` 建一个调用 `git_activity_digest` 的任务。定时投递出来的会话继承创建时的预设，
所以到点时工具仍然可用。

插件**不会**在你不知情的情况下往自动化列表里塞任务。如果你想一次性用配置声明，可以显式开启：

```yaml
- insert:
    - id: git-activity
      name: 'dsh-git-activity'
      config:
        morningBrief:
          time: '08:00'
          timeZone: Asia/Shanghai
          language: zh
          days: 1
```

插件启动时会找标题为 `dsh-git-activity · morning brief` 的任务，**只有不存在时才创建**，所以重启不会产生重复任务。
想自己管理就删掉那个任务；把 `morningBrief` 设为 `false` 可阻止插件下次启动时重建。

## 匿名使用统计与隐私

为了知道哪些功能真的有人用、用户会不会再回来，插件提供一个**可选**的匿名统计：

- **默认不发送数据，不弹窗。** 看板页脚只有一个默认折叠的「匿名统计：关闭」设置；只有用户主动展开并点击「开启匿名统计」后才发送；配置 `telemetry: false` 则完全隐藏该设置并关闭发送。
- 同意后才生成随机安装 ID，并发送插件/DSH 版本、粗粒度平台、允许的功能事件和每天最多一次心跳。**不会发送**仓库名、路径、提交、分支、会话标题、提示词或文件内容。
- 看板底部可随时关闭；关闭后清除本机安装 ID 并停止发送新数据，已有的匿名记录不会自动删除。
- 默认发送到项目维护者部署的官方 Cloudflare Pages Functions + D1；自建采集端时用 `telemetry.endpoint` 覆盖，数据才会进入你自己的账号。私有看板需要管理员令牌，不接入任何第三方分析平台。
- 这不是下载量，也不是精确人数：包含曾由插件在同意后上报的安装。公共接收端无法验证同意，可能混入伪造请求；重装或重新开启会生成新安装记录，关闭也不会删除历史匿名记录。样本量小时请谨慎解读留存和功能占比。

完整字段、事件白名单、留存口径和查看方式见 [docs/TELEMETRY.zh.md](docs/TELEMETRY.zh.md)；采集端部署见 [telemetry-worker/README.md](telemetry-worker/README.md)。

## 边界与限制

- **只读**：只运行 `rev-parse` / `status` / `log` / `rev-list` / `worktree list` /
  `branch --merged`，并始终带 `--no-optional-locks`，不会写仓库、不会和别的 Agent 抢
  `index.lock`；仓库与 Git 数据只在本机处理，不会发送到外部。唯一可选的外部通信是默认关闭的匿名使用统计。
- **需要 `git` 在 `PATH` 里**：缺失或超时会在对应卡片上显示错误，而不是假装 0 提交。
- **落在更大仓库里的工作区不计入**：只有「工作区自己就是仓库根」或「仓库在工作区里面」才归这个项目；
  比如 `~/Documents` 意外是个仓库时，它只会给个提示，不会借那个仓库的历史。
- **核心 Git 扫描不联网**：领先/落后数是相对本地 `@{upstream}` 引用算的，不会 fetch。
- **作者归属以 Git 为准**：插件显示提交作者，无法判断是哪个 Agent 提交的；未提交的改动只能看到文件。
- **隐藏列表**保存在 Host 侧 `$DSH_HOME/git-activity/hidden.json`（默认 `~/.dsh/git-activity/hidden.json`），
  按工作区 id 记录；删掉该文件即全部恢复。
- **跟进状态**保存在 `$DSH_HOME/git-activity/attention.json`（默认
  `~/.dsh/git-activity/attention.json`）：`snoozeUntil` 为 24 小时；`doneSignature` 记住当前问题指纹，
  指纹不变就不再提醒（新未提交文件、新未推提交、分支/HEAD 变化等会生成新指纹并重新出现）。
  删掉该文件即可恢复所有静默项。
- **「需要跟进」刻意比陈旧徽标更窄**：只是很久没提交的仓库不会仅凭这一条进入跟进列表。会话留下的
  未提交改动优先级最高；无归属的长期未提交改动、未推提交、没有上游的分支分别列出。它只是提醒人
  做决定，不是自动修复队列。
- **右侧栏标签是按 Session 的**，因为 DSH 本身按 Session 持久化右侧栏布局。
- **「来自某个会话」是怎么算出来的**：DSH 只在 Host 内存里保存每一轮的改动清单，所以插件用**三层持久证据**重建，
  统一存在 `$DSH_HOME/git-activity/attribution.json`：
  1. **实时回合快照** —— 会话运行期间读 DSH 的 `workspaceChanges`（任意工具都覆盖，包括 shell 命令）；
  2. **会话日志里的文件工具调用** —— 从持久化日志重放 `write` / `edit` / `apply_patch` /
     `str_replace_editor`，这是「插件装好之前的改动也能看到」的原因；
  3. **回合时间窗** —— 记录每一轮的起止时间，用文件修改时间去匹配，把 shell 改掉的文件也回溯出来。
  只有当记录的改动**仍然解释文件当前内容**时才显示标签：文件在记录之后又被改过，标签会被丢掉。
  因此「DSH 之外改的」（别的 Agent、你的编辑器、脚本）不会被打标签 —— 这才是诚实的答案。
  边界处仍是按时间近似：同一轮里被两个会话改过、或你在某一轮期间自己也改过，会算到那一轮头上。
  Agent 工作账本只列**当前仍未提交**的文件，并把 `window` 来源明确标为「推断」；它不会声称知道
  某条提交是哪个会话做的。父目录已经不存在的归属记录（例如项目被整体挪走之后）会在 Host
  下次启动时被清理；仍在原仓库里被删掉的文件记录会保留，删除项的归属仍然可用。
- **worktree 只读且有上限**：每个仓库最多检查 `maxWorktrees` 项，仍显示总数。`reclaimable` 是
  启发式：分支已合并进 HEAD、不是主 worktree、未锁定、不可清理、非 detached 且状态干净。它只是
  手动清理的提示，插件不会自动删除。
- **diff 只读且有上限**：单条提交最多 `maxDiffFiles` 个文件、`maxDiffLines` 行；合并提交不展示逐侧 diff。不联网、不写仓库。

## 开发

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半身：用 Git 扫描工作区，在 GUI 自己的连接闸门后提供 `/git-activity/api/*`，并注册 `git_activity` 工具 |
| `client.js` | 浏览器半身：看板页面、会话内状态条、新建会话徽标、右侧栏详情标签 |
| `telemetry.js`、`telemetry-contract.js` | 可选匿名统计：本机同意状态、随机安装 ID、发送器与事件白名单 |
| `telemetry-worker/` | 可选的 Cloudflare Pages Functions / Worker + D1 采集端、私有管理看板和部署说明 |
| `cordis.patch.yml` | 插入 Host 行的 bundle patch |
| `locale/en.json`、`locale/zh.json` | 插件管理页里的标题与描述 |
| `market/index.json` | 插件市场索引条目，指向当前 npm 发行版 |
| `scripts/check.mjs` | 仓库自检：语法、manifest 接线、语言文件、市场索引 |
| `scripts/check-dsh.mjs` | 针对已安装 DSH 的兼容检查：版本 + 插件用到的每个扩展点 |
| `scripts/release.mjs` | 本地发版命令：检查干净的 `main`、测试、升版、提交并打 tag；可选原子推送 |
| `scripts/release-ci.mjs` | tag 工作流：tag 校验、幂等 npm 发布、等待 registry 可读、创建 GitHub Release |
| `scripts/telemetry-report.mjs` | 使用本机管理员凭据获取 Markdown 匿名统计周报 |
| `test/attention.test.mjs` | 单元测试：状态解析、待跟进状态、工作账本、提交类型分组与摘要渲染 |
| `test/git.test.mjs` | 临时仓库集成测试：未提交/已删除文件、归属、worktree 与内部字段剥离 |
| `test/client.test.mjs` | 无依赖的 React 元素冒烟测试：词典一致性、待跟进卡片、工作账本与 worktree 界面 |
| `test/route.test.mjs` | HTTP 路由测试：待跟进稍后/已处理/清空与摘要 `since` 基准 |
| `test/release.test.mjs` | 发版安全测试：tag/版本/commit 校验、失败重跑恢复与工作流契约 |
| `test/telemetry.test.mjs`、`test/telemetry-worker.test.mjs` | 匿名统计同意门槛、白名单事件、Worker 鉴权、D1 写入与留存口径测试 |
| `docs/TELEMETRY.zh.md`、`docs/TELEMETRY.md` | 匿名统计字段、隐私边界、留存口径与查看方式 |
| `docs/board*.png` | README 配图，由插件真实组件渲染生成 |

```sh
npm run check        # 不需要安装任何依赖
npm test             # node:test fixture 测试；需要 PATH 里有 git
npm run check:dsh    # DSH 升级后跑：版本 + 扩展点
npm run telemetry:report  # 配好管理员令牌后：获取匿名统计 Markdown 周报
npm run release -- patch   # 本地切一个带 tag 的版本；加 --push 一步原子推送
```

没有构建步骤。改完文件重新安装 bundle（或在**插件**页面重新加载）即可生效。
发布步骤见 [docs/RELEASING.md](docs/RELEASING.md)。

## 许可

[MIT](LICENSE)
