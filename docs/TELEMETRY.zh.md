# 匿名使用统计与隐私

[English](TELEMETRY.md) | 中文

dsh-git-activity 的核心功能（读取本地 Git、看板、Agent 工具、摘要）不依赖网络。唯一可选的联网行为是匿名使用统计：**默认不发送任何数据**，只有用户在看板里明确同意后才启用。

## 用户会看到什么

- 第一次打开完整看板时，如果插件启用了统计且尚未选择，会显示一次授权区域，提供「开启匿名统计」和「不开启」。
- 选择后，看板底部会保留「匿名统计：已开启 · 关闭 / 已关闭 · 开启」入口，可随时改变选择。
- 选择保存在 `$DSH_HOME/git-activity/telemetry.json`（默认 `~/.dsh/git-activity/telemetry.json`，权限 0600）。同意时生成一个随机 UUID 作为安装 ID；关闭时清除本地安装 ID 并停止发送新数据。
- 已在服务端收到的历史匿名记录不会因关闭而自动删除；它们不包含仓库、路径、提交或会话内容。

配置 `telemetry: false`（或 `telemetry.enabled: false`）会完全关闭询问和发送，适合不想在界面看到此提示的用户或组织。

## 收集什么

| 字段 | 用途 |
| --- | --- |
| 随机安装 UUID | 区分安装、估算活跃和留存；不来自机器码、账号、主机名或仓库 |
| 插件版本、DSH 版本 | 看板中展示版本分布，用于升级与兼容性判断 |
| 粗粒度平台（`darwin` / `linux` / `win32` 等） | 看板中展示平台分布，用于兼容性分析 |
| 允许的事件名 | 哪些功能被使用；每个事件计数，插件启动每天最多一次心跳 |
| UTC 日期 | 由采集端按收到时间生成，用于每日活跃与留存 |

**不收集、不发送**：仓库名或路径、分支、提交哈希或提交信息、文件名、会话标题或 ID、提示词或模型回复、账号身份、设备标识、Host 名、IP 地址、时间戳之外的精确活动。采集端代码不读取或存储请求 IP；Cloudflare 边缘运行时的通用日志不在本插件控制范围内。

事件白名单（也是采集端唯一接受的名称）见 [telemetry-contract.js](../telemetry-contract.js)：

- `plugin_active`：启动心跳（每天最多一次）
- `board_open`：打开完整看板
- `range_switch`：切换 7 / 14 / 30 天范围
- `commit_diff`：查看提交 diff
- `digest_copy`：成功复制摘要 / 周报
- `attention_action` / `attention_restore`：处理或恢复待跟进事项
- `project_hide` / `project_restore`：隐藏或恢复项目
- `session_open`：打开关联会话
- `detail_strip_open` / `detail_hero_open` / `detail_tab_open`：打开项目详情
- `worktree_seen`：展示 worktree 视图
- `agent_tool_board` / `agent_tool_digest`：Agent 使用两个只读工具
- `morning_brief`：创建每日晨报任务

## 指标口径

- **活跃安装**：某天至少收到一次事件（含心跳）。
- **用过功能的安装**：近 30 天至少触发一个非心跳事件。
- **功能使用**：按当天去重到安装；看板同时保留触发次数，但不应把次数当人数。
- **留存**：按匿名安装计算。D1 是首次出现后的第 1 天再次活跃；D7 / D30 是首次出现后 1–7 / 1–30 天内再次活跃。样本量小时比例不稳定。
- 这些数字包含**曾由插件在用户明确同意后上报过事件的安装**，不等于真实用户数。公共接收端无法验证请求确实来自已同意的插件，恶意伪造请求可能污染统计。重装、关闭后重新开启会产生新的安装记录；关闭统计不会删除历史匿名记录，所以历史安装与留存仍可能包含它们。
- 默认上报到项目维护者部署的官方采集端；自建时用 `telemetry.endpoint` 覆盖，数据才会进入你自己的 Cloudflare 账号。

## 在哪里看

- **私有看板**：Cloudflare 采集端根地址（默认是 `https://git-activity-metrics.pages.dev/`；自建可为 Pages Functions 或 Worker）。打开后输入管理员令牌，数据接口为 `/api/stats`，Markdown 报告为 `/api/report.md`；两者都要求 `Authorization: Bearer <ADMIN_TOKEN>`。
- **每周汇总**：在 DSH 的自动化任务里运行：

  ```sh
  npm run telemetry:report
  ```

  脚本从本机 `$DSH_HOME/git-activity/telemetry-admin.json` 读取看板地址和管理员令牌（也可用 `--url` / `--token`，或环境变量 `DSH_GIT_ACTIVITY_TELEMETRY_DASHBOARD_URL` / `DSH_GIT_ACTIVITY_TELEMETRY_ADMIN_TOKEN`），输出 Markdown 报告。令牌不会打印。

维护者的部署步骤见 [telemetry-worker/README.md](../telemetry-worker/README.md)。

## 配置

```yaml
- insert:
    - id: git-activity
      name: 'dsh-git-activity'
      config:
        # 完全关闭询问与发送：
        # telemetry: false
        telemetry:
          enabled: true
          # 自建采集端时可覆盖；默认使用官方采集端：
          # endpoint: https://collector.example/v1/events
```

环境变量 `DSH_GIT_ACTIVITY_TELEMETRY_URL` 可覆盖采集端（本地回环 HTTP 仅用于测试，其他地址必须 HTTPS）。
