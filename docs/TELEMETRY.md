# Anonymous usage statistics and privacy

[中文](TELEMETRY.zh.md) | English

The core of dsh-git-activity (reading local Git, the board, Agent tools and digests) does not need the network. The only network behavior is default-on anonymous usage statistics: users just use the plugin normally, with no authorization, click or form required. It can be disabled completely in configuration.

## Behavior and privacy control

- There is no popup, authorization page or telemetry switch in the board, sidebar or plugin settings. Users take no action; normal plugin use automatically reports minimized anonymous events.
- On first start, `$DSH_HOME/git-activity/telemetry.json` (default `~/.dsh/git-activity/telemetry.json`, mode 0600) receives a random UUID install id. At most one heartbeat is sent per day, along with allowlisted feature events.
- To opt out, set `telemetry: false` (or `telemetry.enabled: false`) in the profile configuration. Anonymous rows already received are not deleted automatically; they contain no repository, path, commit or Session content.
- Starting with the automatic-reporting version, manual consent choices written by 0.4.x no longer act as a switch; configuration alone decides whether anything is sent.


## What is collected

| Field | Purpose |
| --- | --- |
| Random install UUID | Distinct installs, active counts and retention; not derived from machine ids, accounts, hostnames or repositories |
| Plugin version and DSH version | Version distribution shown in the dashboard for upgrade and compatibility decisions |
| Coarse platform (`darwin` / `linux` / `win32`, …) | Platform distribution shown in the dashboard for compatibility analysis |
| Allowlisted event name | Which capabilities are used; each event increments a count, with at most one startup heartbeat per day |
| UTC day | Assigned by the collector when a record arrives, for daily activity and retention |

**Not collected or sent:** repository names or paths, branches, commit hashes or messages, file names, Session titles or ids, prompts or model replies, account identity, device identifiers, hostname, IP address, or precise activity timestamps. The collector code neither reads nor stores request IPs; generic Cloudflare edge logging is outside this plugin's control.

The exact event allowlist lives in [telemetry-contract.js](../telemetry-contract.js) and is the only set the collector accepts:

- `plugin_active` — Host heartbeat, at most once per day
- `board_open` — open the full board
- `range_switch` — switch the 7 / 14 / 30-day window
- `commit_diff` — open a commit diff
- `digest_copy` — successfully copy a digest / weekly note
- `attention_action` / `attention_restore` — act on or restore a follow-up item
- `project_hide` / `project_restore` — hide or restore a project
- `session_open` — open a linked Session
- `detail_strip_open` / `detail_hero_open` / `detail_tab_open` — open project details
- `worktree_seen` — render worktree context
- `agent_tool_board` / `agent_tool_digest` — Agent use of the two read-only tools
- `morning_brief` — create the daily brief task

## Metric definitions

- **Active install**: any event received that day, including the heartbeat.
- **Engaged install**: at least one non-heartbeat event in the last 30 days.
- **Feature usage**: distinct installs per day; the dashboard also keeps trigger counts, which are not user counts.
- **Retention**: per anonymous install. D1 means active again one day after first seen; D7 / D30 mean active again within days 1–7 / 1–30 after first seen. Small samples are noisy.
- These numbers include **anonymous installations that were automatically reported by the plugin**. They are not a count of unique people. The public collector cannot verify request origins, so forged requests can pollute the statistics. Reinstalls create new install records; turning telemetry off does not delete historical anonymous rows, so historical totals and retention may still include them.
- The default collector is the official endpoint operated by the project maintainer. Override `telemetry.endpoint` to self-host and keep data in your own Cloudflare account.

## Where to view it

- **Private dashboard**: the Cloudflare collector root URL (default `https://git-activity-metrics.pages.dev/`; self-hosted Pages Functions or Worker otherwise). With an email provider configured, enter the one-time code sent to the current admin email — no admin token needed. Without email delivery configured, an admin-token fallback remains on the login page. After signing in, **Change email** sends a code to the new address; the admin email changes only after that code is verified, and all existing sessions are invalidated.
- `/api/stats` and `/api/report.md` accept an email-login session or `Authorization: Bearer <ADMIN_TOKEN>` (the scheduled report script uses the latter).
- **Weekly summary**: run this from a DSH automation task:

  ```sh
  npm run telemetry:report
  ```

  The script reads the dashboard URL and admin token from local `$DSH_HOME/git-activity/telemetry-admin.json` (or `--url` / `--token`, or `DSH_GIT_ACTIVITY_TELEMETRY_DASHBOARD_URL` / `DSH_GIT_ACTIVITY_TELEMETRY_ADMIN_TOKEN`) and prints Markdown. It never prints the token.

Maintainer deployment steps are in [telemetry-worker/README.md](../telemetry-worker/README.md).

## Configuration

```yaml
- insert:
    - id: git-activity
      name: 'dsh-git-activity'
      config:
        # Disable anonymous telemetry completely:
        # telemetry: false
        telemetry:
          enabled: true
          # Override only when self-hosting a collector:
          # endpoint: https://collector.example/v1/events
```

The environment variable `DSH_GIT_ACTIVITY_TELEMETRY_URL` overrides the endpoint (loopback HTTP is accepted for local tests; everything else must use HTTPS).
