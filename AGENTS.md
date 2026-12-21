# AGENTS.md — dsh-git-activity

本文件是给所有在这个仓库工作的 Agent 的项目指令。DSH 会自动读取根目录的 `AGENTS.md`；其他 Agent 开工前也应完整阅读。做任何发布相关改动前，再读一遍 [docs/RELEASING.md](docs/RELEASING.md) 和实际脚本，不要只凭对话记忆。

## 先记住这三件事

1. **普通 push `main` 只跑 CI，不会发布。** 只有 push `v*` tag（或针对 tag ref 的 `workflow_dispatch`）才会触发 npm 发布和 GitHub Release。
2. **发布是不可逆的外部操作。** 只有用户明确要求发版时才发版；不要“顺手”升版本、打 tag、发布 npm 或创建 Release。只改文档、测试或内部工具通常不需要发版。
3. **发布只走一条入口：** `npm run release` 创建提交和 tag，再由 `.github/workflows/publish.yml` 完成其余步骤。不要恢复手工发布流程，也不要去掉下面的防误发校验。

## 唯一正确发布路径

先确认工作区没有混入别的任务留下的文件，`main` 干净且等于 `origin/main`，所有功能改动已经单独提交、CI 已通过。然后：

```sh
npm run release -- patch           # 或 minor / major / 明确的 X.Y.Z
git push --atomic origin main refs/tags/vX.Y.Z
```

也可以一步完成：

```sh
npm run release -- patch --push
```

`npm run release` 会依次做：干净树 / `main` / 与远端同步检查 → tag 未被占用 → npm 版本预检 → `npm run check` 与 `npm test` → 同时更新 `package.json` 和 `market/index.json` → 再次校验 → 提交 `release: X.Y.Z` → 创建 annotated tag `vX.Y.Z`。不要用 `npm version`、手工编辑版本号或手工更新 market index 来代替这一步。

可先用 `npm run release -- patch --dry-run` 看计划，它不会改文件。版本选择由用户意图决定：修复通常 patch，向后兼容的新功能 minor，破坏性改动 major。

## 绝对不能做

- **不要**普通 `git push` 一个 `v*` tag 来测试发布。推上去就会真实发布 npm 并创建 GitHub Release，npm 版本不可覆盖。
- **不要**在正常发布流程中手工运行 `npm publish`、`gh release create`、`gh release edit`。
- **不要**为了修一次失败而强行 force-push `main`、移动/删除/重建已推送的 tag，或手改 npm 上已有版本。
- **不要**把 `.github/workflows/publish.yml` 改文件名、改到别的路径或改触发方式；npm Trusted Publisher 绑定的是当前的仓库、文件名 `publish.yml` 和空 environment。若确需改这些，必须同步修改 npmjs.com 的 Trusted Publisher 配置并得到用户同意。
- **不要**把触发改成 `release: published`，也不要拆成“先建 Release 再触发另一个 npm 工作流”：用 `github.token` 创建的 Release 不会可靠地触发下游工作流，且会产生“Release 有了、npm 没有”的半成品。当前是同一个工作流先发布 npm、确认可见，再创建 Release。
- **不要**为了“先让 CI 过”删除或放宽 tag、version、commit、gitHead、latest 的校验。
- **不要**自动给 awesome-dsh-plugin 开 PR 或提交新条目。该插件已经通过 PR #24942 被收录；常规发版不需要改目录，只有名称/描述/分类等元数据变化才需要人工向上游提 PR。
- **不要**把无来源的未跟踪文件加入提交（例如其他 Session 的交付物）。只 stage 自己的改动。

## 不要破坏的工作流契约

`.github/workflows/publish.yml` 必须保持以下行为：

- 触发：`push` 的 `v*` tag + `workflow_dispatch`；手动 dispatch 必须指定 tag ref，例如 `gh workflow run publish.yml --ref vX.Y.Z`，从 `main` dispatch 会故意失败。
- 权限只用 `contents: write`（创建 GitHub Release）和 `id-token: write`（npm OIDC provenance）。不要重新引入长期 `NPM_TOKEN` / PAT。
- 顺序：`release-ci.mjs verify`（tag = `package.json` = market index = HEAD）→ `npm test && npm run check` → `publish` → `release`。
- npm 幂等逻辑：版本已存在且 `gitHead` 等于当前提交时跳过发布，继续创建缺失的 GitHub Release；来自其他提交或版本不高于 npm `latest` 时拒绝；发布冲突只有在实时 registry 确认相同 `gitHead` 后才可视为成功。
- registry 等待必须用实时版本清单 + dist-tags 端点，不能用完整 packument（有 5 分钟 CDN 缓存）。
- GitHub Release 只在 npm 已可见后创建；已有草稿、npm latest 已更新到别的版本、`gitHead` 不匹配时故意拒绝。
- `concurrency` 保持 `queue: max` 且 `cancel-in-progress: false`，避免排队中的发布被新 run 挤掉，也避免并发发布同一 npm 包与 latest。
- `market/index.json` 当前只有一个 npm source 的版本条目，且 `scripts/check.mjs` 要求其版本等于 `package.json`；不要再改回 git commit pin 或加入旧版本条目而不改校验与文档。
- `publishTimestamp` 取本地发版开始时间，是近似值；当前有意不做 npm 发布后的 bot 回写 commit。不要引入会与人工 push 竞争、或依赖绕过分支保护的回写步骤。

## 失败时怎么处理

1. **先看日志，不要盲目重跑或直接升下一个版本。** 阅读失败步骤和 `docs/RELEASING.md` 的排查部分。
2. **如果脚本已经本地 commit/tag，但 atomic push 失败：** 解决网络/远端问题后重试 `git push --atomic origin main refs/tags/vX.Y.Z`；不要 reset 或 force push。若 tag 已存在或版本错误，停下来告诉用户。
3. **如果 npm 已接受发布，但后续 GitHub Release 或等待步骤失败：** 等 registry 可读后，对同一个 tag 重跑工作流：Actions 页的 Re-run jobs，或 `gh workflow run publish.yml --ref vX.Y.Z`。不要因为第一次等待失败就升一个新版本；幂等路径会跳过已发布的同 commit，只补缺失步骤。
4. **如果失败提示 npm 版本已存在但来自另一个 commit，或版本号低于/等于 npm latest：** 不要覆盖、不要 `npm unpublish`、不要改 dist-tags；告诉用户具体冲突，只有用户同意后才选一个更高的新版本重新走发布流程。
5. **如果 GitHub Release 是草稿或已被标记为 latest 的版本更新了：** 工作流会故意拒绝。先向用户说明并让人决定是否处理草稿/旧 tag，不要删除校验绕过。
6. **如果 workflow_dispatch 从 main 跑失败：** 这是预期保护；改用 tag ref，不要减去 verify。

## 修改代码和验证

- 这是零运行时依赖的 DSH 插件，没有构建步骤。除非用户明确要求，否则不要引入依赖、构建器或发布框架。
- 最低验证：`npm run check` 和 `npm test`（测试中包括发布安全测试；数量以运行时输出为准）。CI 在 Node 22 和 24 上跑；涉及 DSH 扩展点或升级 DSH 时再跑 `npm run check:dsh`。
- 改发布脚本、工作流、market 规则、校验或失败恢复逻辑，必须同时更新 `test/release.test.mjs` 和 `docs/RELEASING.md`，并保持本文件与实际行为一致。不要只改实现而留下过期指令。
- 改完用 `git diff --check` 并检查 `git status`；只提交本次相关文件。测试应保持无需网络/真实 npm 发布（用注入的 adapter / fake registry），真实端到端只由用户授权的版本 tag 触发。
- 版本号的唯一来源是 `package.json`；不要在本文件或 README 里手工写死当前版本号，不要相信对话里旧的状态。

## 相关入口

- 发版细则：[docs/RELEASING.md](docs/RELEASING.md)
- 本地发版：[scripts/release.mjs](scripts/release.mjs)
- CI 发布步骤：[scripts/release-ci.mjs](scripts/release-ci.mjs)
- 可测试的发布决策：[scripts/release-lib.mjs](scripts/release-lib.mjs)
- 发布安全测试：[test/release.test.mjs](test/release.test.mjs)
- 实际工作流：[.github/workflows/publish.yml](.github/workflows/publish.yml)
