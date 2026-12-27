# dsh-git-activity 匿名统计采集端

这是可选的 Cloudflare 采集服务，接收 `dsh-git-activity` 用户在明确同意后发送的匿名事件，并提供一个需要管理员令牌的私有看板。插件和这个服务之间只有这一种可选的网络通信；核心 Git 看板不依赖它。

同一个请求处理代码可以运行成两种 Cloudflare 形态，共用同一个 D1：

- **推荐：Pages Functions**，地址形如 `https://<project>.pages.dev`。本插件默认使用 Pages 地址，因为 `workers.dev` 在部分网络和代理规则下无法访问。
- **可选：Workers**，地址形如 `https://<worker>.<subdomain>.workers.dev`，配置更直接，但可达性受网络环境影响。

## 接口

| 路由 | 认证 | 作用 |
| --- | --- | --- |
| `POST /v1/events` | 无（只接受白名单匿名事件） | 接收一次心跳或功能事件，限制请求体、类型与字段 |
| `GET /healthz` | 无 | 健康检查 |
| `GET /`、`GET /admin` | 无 | 静态看板外壳；数据必须凭令牌读取 |
| `GET /api/stats` | `Authorization: Bearer <ADMIN_TOKEN>` | 看板 JSON 数据 |
| `GET /api/report.md` | 同上 | Markdown 周报 |

采集端自己按 UTC 给事件记日期。一次事件只包含随机安装 UUID、白名单事件名、插件/DSH 版本、粗粒度平台；不会出现仓库、路径、提交、分支、会话标题或文件内容。详细边界见 [docs/TELEMETRY.zh.md](../docs/TELEMETRY.zh.md)。

## 部署（Pages Functions，推荐）

需要 Node 20+ 和 Cloudflare 账号。Wrangler 通过 `npx` 临时使用，不写进插件依赖。

```sh
cd telemetry-worker
npx wrangler login
npx wrangler d1 create dsh-git-activity-telemetry
cp wrangler.pages.toml.example wrangler.toml
# 编辑 wrangler.toml，把 database_id 换成上一步返回的 id
npx wrangler d1 execute dsh-git-activity-telemetry --remote --file schema.sql
npx wrangler pages project create git-activity-metrics --production-branch main

# 生成管理员令牌；不要把令牌写进仓库
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"

# 粘贴上一步生成的令牌：
npx wrangler pages secret put ADMIN_TOKEN --project-name git-activity-metrics
npx wrangler pages deploy public --project-name git-activity-metrics --branch main --commit-dirty=true
```

部署输出给出 `https://git-activity-metrics.pages.dev`（或预览 URL；官方默认使用这个生产地址）。看板就在根地址，输入 `ADMIN_TOKEN` 即可查看。首次部署后 `pages.dev` 的 TLS 可能需要几分钟才生效；选择项目名时也应留意当前网络/代理对该域名的可达性。

`wrangler.toml` 只作为本机部署配置存在，不提交到 git；仓库里提交的是 `wrangler.pages.toml.example`。

要让插件默认向你的自建地址发送，在用户的插件配置里覆盖（官方发布则由维护者更新 `telemetry-contract.js` 的 `DEFAULT_TELEMETRY_ENDPOINT`）：

```yaml
telemetry:
  endpoint: https://git-activity-metrics.pages.dev/v1/events
```

## 可选：纯 Workers 部署

如果更想用 Workers，复制 `wrangler.toml.example` 为 `wrangler.worker.toml`，填入同一个 D1 id，然后：

```sh
npx wrangler deploy --config wrangler.worker.toml
npx wrangler secret put ADMIN_TOKEN --config wrangler.worker.toml
```

Workers 与 Pages 可以指向同一个 D1 和同一个管理员令牌；也可以只保留其中一个。

## 本机保存管理员凭据

为了让定时汇总脚本无需在对话里暴露令牌，把下面内容写到仓库外，权限 600：

```json
{
  "dashboardUrl": "https://git-activity-metrics.pages.dev",
  "adminToken": "<ADMIN_TOKEN>"
}
```

默认读取路径是 `$DSH_HOME/git-activity/telemetry-admin.json`（`DSH_HOME` 默认 `~/.dsh`）。然后：

```sh
npm run telemetry:report
```

脚本只输出 Markdown 报告；也可以用 `--url` / `--token` 或环境变量 `DSH_GIT_ACTIVITY_TELEMETRY_DASHBOARD_URL` / `DSH_GIT_ACTIVITY_TELEMETRY_ADMIN_TOKEN`。脚本只接受 HTTPS（本机回环地址除外），并在凭据文件权限过宽时提醒 `chmod 600`。不要把令牌放到命令行参数或提交到仓库。

## 本地验证

```sh
cd telemetry-worker
# tomllib：将 wrangler.toml 配成 pages_build_output_dir = "./public"
npx wrangler d1 execute dsh-git-activity-telemetry --local --file schema.sql
npx wrangler pages dev public
```

或者直接跑仓库根目录的 `npm test`。Worker 的身份校验、流式请求体上限、D1 原子写入与 SQL 聚合、留存计算、看板鉴权和周报都有无网络测试；测试数据库用 Node 内置的 `node:sqlite`（Node 22 / 24）。

## 运维、数据边界与限制

- D1 只保存随机安装 ID、日期、版本、平台、白名单事件计数；Worker/Pages 代码不读取或存储 IP，也没有广告或第三方分析平台。
- `/api/stats` 和 `/api/report.md` 需要管理员令牌；`ADMIN_TOKEN` 未配置时返回 503，静态看板页不含数据。
- `/v1/events` 是匿名公共采集接口，**不能验证请求确实来自已同意的插件**，也无法阻止有人伪造合法 UUID 和事件灌入数据；统计是近似值，不是经过认证的审计数据。Cloudflare 免费计划的配额会限制滥用造成的资源消耗，但如需真正防刷，应在 Cloudflare 侧另外配置限流/WAF 或自建网关。
- 已上传的匿名记录不会因用户关闭统计而自动删除；需要清空时，在 Cloudflare 控制台或 `wrangler d1 execute --remote --command ...` 按 `install_id` 或日期删除。
- 看板只统计曾由插件在明确同意后上报过的安装，不是下载量或真实人数；重装或重新开启会产生新安装记录，关闭不会删除历史记录。样本量小时的比例请谨慎解读。
- 部署后建议把管理员令牌只保存在你的密码管理器或本机 600 权限文件里。
