# dsh-git-activity 匿名统计采集端

这是可选的 Cloudflare 采集服务，接收 `dsh-git-activity` 新版插件自动发送的匿名事件，并提供一个私有看板。看板支持管理员邮箱验证码登录；邮件服务尚未配置时保留管理员令牌作为备用。匿名统计默认开启、可在插件配置关闭；核心 Git 看板不依赖它。

同一个请求处理代码可以运行成两种 Cloudflare 形态，共用同一个 D1：

- **推荐：Pages Functions**，地址形如 `https://<project>.pages.dev`。本插件默认使用 Pages 地址，因为 `workers.dev` 在部分网络和代理规则下无法访问。
- **可选：Workers**，地址形如 `https://<worker>.<subdomain>.workers.dev`，配置更直接，但可达性受网络环境影响。

## 接口

| 路由 | 认证 | 作用 |
| --- | --- | --- |
| `POST /v1/events` | 无（只接受白名单匿名事件） | 接收一次心跳或功能事件，限制请求体、类型与字段 |
| `GET /healthz` | 无 | 健康检查 |
| `GET /`、`GET /admin` | 无 | 静态看板外壳；加载后凭登录会话读取数据 |
| `GET /api/auth/config` | 无 | 是否启用邮箱登录、脱敏的管理员邮箱提示、令牌登录是否可用 |
| `POST /api/auth/request-login` | 无 | 向当前绑定的管理员邮箱发送一次性登录验证码 |
| `POST /api/auth/verify-login` | 无 | 验证验证码并签发 HttpOnly 会话 cookie |
| `POST /api/auth/logout` | 可选会话 | 清除当前会话 |
| `POST /api/auth/change-email/request` | 邮箱登录会话 | 向新邮箱发送更换管理员邮箱的验证码 |
| `POST /api/auth/change-email/verify` | 邮箱登录会话 | 验证新邮箱验证码，更新管理员邮箱并使所有现有会话失效 |
| `GET /api/stats` | 邮箱登录会话或 `Authorization: Bearer <ADMIN_TOKEN>` | 看板 JSON 数据 |
| `GET /api/report.md` | 同上 | Markdown 周报（定时脚本通常用令牌） |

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

# 初始管理员邮箱（只在首次登录/尚未在设置里更换时使用；不要写进仓库）
printf '%s' 'you@example.com' | npx wrangler pages secret put ADMIN_EMAIL --project-name git-activity-metrics

# 启用邮箱验证码登录。推荐直接用 QQ 邮箱 SMTP：
# 需要先在 QQ 邮箱设置里开启 SMTP 服务并生成“授权码”（不是 QQ 登录密码）。
printf '%s' 'smtp' | npx wrangler pages secret put EMAIL_PROVIDER --project-name git-activity-metrics
printf '%s' '731226012@qq.com' | npx wrangler pages secret put EMAIL_FROM --project-name git-activity-metrics
printf '%s' '<QQ 邮箱 SMTP 授权码>' | npx wrangler pages secret put SMTP_AUTH_CODE --project-name git-activity-metrics
# 也可选 Resend/Brevo（EMAIL_PROVIDER + EMAIL_FROM + 对应 API Key）

npx wrangler pages deploy public --project-name git-activity-metrics --branch main --commit-dirty=true
```

部署输出给出 `https://git-activity-metrics.pages.dev`（或预览 URL；官方默认使用这个生产地址）。启用邮件服务后，在根地址输入当前管理员邮箱收到的一次性验证码即可登录；没有邮件服务时可在页面展开“使用管理员令牌登录”。首次部署后 `pages.dev` 的 TLS 可能需要几分钟才生效；选择项目名时也应留意当前网络/代理对该域名的可达性。

### 看板登录与更换邮箱

- 初始管理员邮箱从 `ADMIN_EMAIL` 读取；首次通过验证码登录后，它不会写入仓库，而是保存在 D1 的 `settings` 表；之后在 `ADMIN_EMAIL` 里改值不会覆盖已通过界面更换的邮箱。
- 每次登录都会向当前绑定的管理员邮箱发送一个新的 6 位验证码；验证码 10 分钟过期、最多 5 次尝试、30 秒内不能重复发送。验证码与会话令牌只以 SHA-256 哈希存入 D1。
- 邮件发送失败或服务商未配置时，邮箱登录不可用，页面保留管理员令牌备用登录；`/api/report.md` 定时脚本始终可用本机 `ADMIN_TOKEN`。
- 登录后点“更换邮箱”，输入新邮箱并请求验证码；新邮箱收到并提交正确验证码后才会更新管理员邮箱，同时所有现有会话失效，需要用新邮箱重新登录。旧邮箱不会收到本次通知。
- 首选 `EMAIL_PROVIDER=smtp`：默认连接 `smtp.qq.com:465`（隐式 TLS，AUTH LOGIN），`SMTP_USER` 默认等于 `EMAIL_FROM`，需要 `SMTP_AUTH_CODE`（QQ 邮箱 SMTP 授权码，不是登录密码）；`SMTP_HOST` / `SMTP_PORT` 可覆盖。Cloudflare 侧走运行时自带的 `cloudflare:sockets`，不依赖 npm 邮件库。
- 也支持 `EMAIL_PROVIDER=brevo`（`BREVO_API_KEY`）或 `resend`（`RESEND_API_KEY`），都需要先用服务商验证 `EMAIL_FROM` 发件地址/域名；不同服务商对无自定义域名发信的限制不同。
- `GET /api/auth/smtp-probe`（需要管理员令牌）只读取 QQ SMTP 问候和 EHLO，不发送认证信息或邮件，可用于确认 Cloudflare 到 SMTP 的连通性。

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

Workers 与 Pages 可以指向同一个 D1 和同一组管理员凭据；也可以只保留其中一个。若用纯 Workers，除了 `ADMIN_TOKEN`，也需要用 `wrangler secret put` 配 `ADMIN_EMAIL` 与邮件服务密钥。

## 本机保存周报脚本凭据

看板日常使用邮箱验证码登录；定时汇总脚本仍使用本机管理员令牌，无需在对话里暴露令牌。把下面内容写到仓库外，权限 600：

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
- `/v1/events` 是匿名公共采集接口，**不能验证请求确实来自插件**，也无法阻止有人伪造合法 UUID 和事件灌入数据；统计是近似值，不是经过认证的审计数据。Cloudflare 免费计划的配额会限制滥用造成的资源消耗，但如需真正防刷，应在 Cloudflare 侧另外配置限流/WAF 或自建网关。
- 已上传的匿名记录不会因用户关闭统计而自动删除；需要清空时，在 Cloudflare 控制台或 `wrangler d1 execute --remote --command ...` 按 `install_id` 或日期删除。
- 看板统计的是自动上报的匿名安装，不是下载量或真实人数；重装会产生新安装记录，关闭统计也不会删除历史记录。样本量小时的比例请谨慎解读。
- 部署后建议把管理员令牌只保存在你的密码管理器或本机 600 权限文件里。
