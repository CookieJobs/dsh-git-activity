# dsh-git-activity

[![CI](https://github.com/CookieJobs/dsh-git-activity/actions/workflows/ci.yml/badge.svg)](https://github.com/CookieJobs/dsh-git-activity/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-git-activity?label=npm)](https://www.npmjs.com/package/dsh-git-activity)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.3.0--rc.4%2B-4f6bff)](https://github.com/CookieJobs/dsh-git-activity)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

English | [中文](README.zh.md)

A DeepSeek Harness (DSH) plugin that answers two questions every day:
**what changed recently in each of my projects, and what needs me now?**

It reads Git locally and read-only — no GitHub/GitLab account, no tokens, and no network for the core scan — so work
committed by DSH agents, other agents, your editor or your own terminal all lands in the same view.
It then adds the part a commit graph cannot give you: an attention list for work that is stuck,
an Agent work ledger for uncommitted files touched by DSH Sessions, and read-only worktree context.

The core stays local. The only optional network feature is anonymous usage telemetry, which sends **nothing by default** and requires an explicit opt-in on the board (see [Anonymous usage telemetry and privacy](#anonymous-usage-telemetry-and-privacy)).

![The activity board: an overview strip, one row per project with its branch, uncommitted count, daily commit histogram and latest commit, and a merged commit timeline across all repositories](docs/board.png)

## Why

DSH shows you a Session, not a project. If you also commit from other agents or editors, there is no
single place that says "these are the projects that moved today". This plugin adds that place, plus a
compact status line inside every Session so you never have to leave the conversation to check.
Because parallel Sessions also leave uncommitted work behind, the board says which of that work is
still open and which Session touched it; the Agent work ledger shows where the evidence came from.

## What you get

| Where | What it shows |
| --- | --- |
| **Sidebar → board icon** | The full board: overview strip, one row per workspace project (branch, ahead/behind, uncommitted count, daily commit histogram, last commit, stale-work warnings), and a merged commit timeline. Switch 7 / 14 / 30-day windows. |
| **Needs follow-up** | At the top of the board, only work that needs a person: uncommitted files still linked to DSH Sessions (high priority, with Session links), long-lived uncommitted changes, unpushed commits, and branches with no upstream. Every item lists why it needs attention and the next step. Snooze for 1 day or mark it done; done items return only when the problem fingerprint changes. Muted items can be restored together. |
| **Agent work ledger** | Groups currently uncommitted files by DSH Session, shows project/repository/path and evidence confidence (`file tool log`, `Session change snapshot`, or `time-window inference`), and opens the Session in one click. Unattributed dirty files are counted separately instead of being guessed. |
| **"Since your last visit"** | On the first load of each visit, a banner counts what changed since you last opened the board, per project. Dismiss it and it stays gone until the next visit. |
| **Click any commit** | Opens that commit in place: author, line stats, per-file hunks with add/remove colouring, and a "back to the board" control. Works from the timeline and from a card's commit list. |
| **Right sidebar detail** | A per-project tab: branch and upstream, changed files, daily histogram, full commit list. "Open full board" switches back. |
| **Worktrees** | For repositories with more than one worktree: branch or detached HEAD, dirty count, locked/prunable state, and whether a clean merged worktree is a reclaimable candidate. Each worktree lists its DSH Sessions (live cwd plus attributed dirty files). Read-only: the plugin never adds, removes or prunes a worktree. |
| **Changed files → Session** | Every uncommitted file that a DSH Session touched is tagged with that Session; click the tag to jump to it. |
| **Monorepos** | A workspace holding several repositories gets one labelled row per repository instead of a single merged view. |
| **Stale warnings** | Per repository: no commit for N days, uncommitted changes sitting for N days, commits never pushed, a branch with no upstream. |
| **Copy note / digest** | Renders Markdown for a PR, a stand-up note or a chat message. It leads with the top three follow-ups, adds what changed since your last visit, then groups commits by Conventional Commit type (`feat`, `fix`, `docs`, `refactor`, …). |
| **Inside a Session** (under the composer) | One line for the current project: branch, uncommitted files, commits in the window, latest commit. Click it to open the detail panel. |
| **New Session page** | A compact branch / uncommitted chip next to the workspace and preset controls, so you know the state before you type. |
| **Agent tool** | `git_activity(days)` returns the board data; `git_activity_digest(days, language)` renders the Markdown note. Both read-only. |

Clicking a commit opens it in the right sidebar, with per-file hunks:

![The right-sidebar commit view: subject, author, added and deleted counts, and expandable per-file hunks with add and remove colouring](docs/diff.png)

Hiding is supported too: projects you do not want to follow can be hidden from the board — they also
drop out of the overview numbers, the timeline and the in-Session strip, and an "N hidden" control
beside the Projects heading restores them one by one or all at once.

## Requirements

- DSH **0.3.0-rc.4** or newer (the Web / Desktop client — this is a UI plugin). Plugin HTTP routes use
  the WebServer `auth` policy and the admitted Peer passed to handlers.
- `git` on `PATH`.
- No dependencies, no build step: the browser half is a plain `window.__ModuleLoader__` module and the
  Host half uses only Node built-ins plus plain local ESM files.

## Install

### From the plugin market (recommended)

The Discover tab installs the published npm package.

1. Open **Settings → Plugins → Discover** (or the Discover tab on the Plugins page) and add this index
   URL:

   ```
   https://raw.githubusercontent.com/CookieJobs/dsh-git-activity/main/market/index.json
   ```

2. Find **Project activity board** and install it.
3. Reload the page (⌘R / Ctrl-R). A board icon appears in the sidebar panel-icon list, next to
   *Plugins* and *Schedules*.

### From npm

The package is published on npm, so a registry spec works wherever DSH asks for one:

```
dsh-git-activity
```

`0.1.0` was published by hand. Later versions go out through GitHub OIDC trusted publishing and
carry a provenance attestation, which `npm audit signatures` verifies. The tarball for any version
can be checked against the registry record:

```sh
npm view dsh-git-activity@0.1.0 dist.integrity dist.shasum
```

### From a local checkout

```sh
git clone https://github.com/CookieJobs/dsh-git-activity.git
```

Then in DSH: **Plugins** → **Add plugin** → choose the cloned `dsh-git-activity` directory, enable the
bundle if it is not enabled yet, and reload the page.

Keep the cloned directory where it is: a local install stores a link to it, not a copy. Uninstalling is
symmetric — remove the bundle from **Plugins**. The plugin stores nothing inside the repository.

## Configuration

Defaults live in `cordis.patch.yml`. To change them, override the same row id in your own
`~/.dsh/profiles/<profile>/cordis.patch.yml` (the override replaces the whole `config` object):

| Key | Default | Meaning |
| --- | --- | --- |
| `days` | `14` | Default commit window, in days |
| `maxCommits` | `30` | Commits returned per repository |
| `historyLimit` | `400` | Commits read per repository when building the histogram |
| `scanChildren` | `true` | When a workspace is not itself a repository, also look for repositories in its direct subdirectories |
| `cacheMs` | `8000` | How long one scan is reused, so polling never re-runs Git |
| `gitTimeoutMs` | `6000` | Timeout for a single Git command |
| `maxReposPerWorkspace` | `16` | Cap on repositories recognised inside one workspace |
| `extraRepos` | `[]` | Absolute paths of repositories outside any workspace to include |
| `staleCommitDays` | `30` | Warn when a repository has had no commit for this many days |
| `staleDirtyDays` | `7` | Warn when uncommitted changes have been sitting this long |
| `staleUnpushedDays` | `3` | Warn when commits have been unpushed this long |
| `maxDiffLines` | `400` | Diff lines returned for one commit before truncating |
| `maxDiffFiles` | `30` | Files returned for one commit |
| `maxWorktrees` | `8` | Worktrees inspected per repository; the total count is still reported when truncated |
| `morningBrief` | off | Create a daily digest task; see below |
| `backfillSessions` | `150` | Sessions scanned once at startup to rebuild Session attribution from logs |
| `backfillDays` | `90` | How far back that scan looks |
| `telemetry.enabled` | `true` | Whether to show the default-collapsed anonymous telemetry disclosure in the board footer; `false` hides it and disables all sends |
| `telemetry.endpoint` | Built-in official collector | Override when self-hosting the anonymous telemetry collector; see [privacy notes](docs/TELEMETRY.md) |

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

## Morning brief

Give the agent a scheduled instruction and it can deliver a digest every morning — the ordinary
`scheduled tasks` mechanism, visible and editable in DSH's Automations page:

> Every morning at 8, summarise yesterday's repository activity.

The agent calls `git_activity_digest` through a `schedule_create` task. Because the scheduled Session
inherits the preset it was created from, the tool stays available at delivery time.

A plugin should not add rows to your automation list behind your back, so the plugin never creates a
task by itself. If you would rather declare it once in configuration, opt in explicitly:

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

On activation the plugin looks for a task titled `dsh-git-activity · morning brief` and creates it only
when it is missing, so restarts never duplicate it. Delete the task in Automations if you would rather
manage it yourself; setting `morningBrief: false` stops the plugin from recreating it.

## Anonymous usage telemetry and privacy

To understand which capabilities are actually used and whether installations return, the plugin offers **optional** anonymous telemetry:

- **Nothing is sent by default, and there is no popup.** The board footer has only a default-collapsed **Anonymous stats: off** disclosure; nothing is sent unless the user actively expands it and clicks **Share anonymous stats**. Setting `telemetry: false` hides the disclosure and disables all sending completely.
- After consent, the Host generates a random install id and sends only plugin/DSH versions, a coarse platform, allowlisted feature events and at most one heartbeat per day. It does **not** send repository names or paths, commits, branches, Session titles, prompts or file contents.
- The footer control can turn it off at any time. Turning it off clears the local install id and stops future sends; anonymous rows already received are not automatically deleted.
- The default collector is the official Cloudflare Pages Functions + D1 deployment operated by the project maintainer. Override `telemetry.endpoint` to self-host in your own account. The private dashboard requires an admin token, and no third-party analytics platform is involved.
- This is neither a download count nor a count of real people: it includes installations that were ever reported by the plugin after opt-in. The public collector cannot verify consent, so forged requests may pollute the numbers; reinstalls or turning statistics back on create new records, and turning it off does not delete historical anonymous rows. Treat small-sample retention and feature shares cautiously.

See [docs/TELEMETRY.md](docs/TELEMETRY.md) for exact fields, the event allowlist, retention definitions and viewing instructions; deployment is documented in [telemetry-worker/README.md](telemetry-worker/README.md).

## Notes and limitations

- **Read-only.** Only `rev-parse`, `status`, `log`, `rev-list`, `worktree list` and
  `branch --merged` run, always with `--no-optional-locks`, so the plugin never writes to a repository
  and never fights another agent for `index.lock`. Repository and Git data stay local; the only optional external communication is the default-off anonymous telemetry described above.
- **Git on `PATH` is required.** When it is missing or a command times out, the affected card shows the
  error instead of pretending there are zero commits.
- **A workspace inside a larger repository is not counted.** Only repositories at or under the
  workspace path belong to that project; a workspace that merely lives inside some big repo (for
  example `~/Documents` accidentally being a repo) shows a hint instead of borrowing that repo's
  history.
- **No network for the core Git scan.** Ahead/behind counts compare against the local `@{upstream}` ref; nothing is fetched.
- **Attribution is Git's.** The plugin shows the commit author. It cannot tell which agent made a
  commit, and uncommitted work is only visible as changed files.
- **The hidden list** is stored on the Host at `$DSH_HOME/git-activity/hidden.json` (default
  `~/.dsh/git-activity/hidden.json`), keyed by workspace id. Delete that file to clear it.
- **Follow-up state** lives at `$DSH_HOME/git-activity/attention.json` (default
  `~/.dsh/git-activity/attention.json`). `snoozeUntil` lasts 24 hours; `doneSignature` hides a done
  item until its fingerprint changes (new uncommitted files, a new unpushed commit, a branch/HEAD
  change, etc.). Delete the file to restore every muted item.
- **Attention is deliberately narrower than the stale chips.** A repository with no commits for a
  long time does not enter "Needs follow-up" on that fact alone. Agent-dirty work is high priority;
  unattributed dirty work, unpushed commits and a missing upstream are listed separately. The list is
  a prompt for a human decision, not an auto-fix queue.
- **The right-sidebar tab is per Session**, because DSH persists right-sidebar layouts per Session.
- **How "changed in Session X" is worked out.** DSH keeps a turn's changed-file list in Host memory only,
  so the plugin rebuilds attribution from durable evidence in three layers, all stored in
  `$DSH_HOME/git-activity/attribution.json`:
  1. **live turn snapshots** — DSH's `workspaceChanges` while the Session runs (covers any tool,
     including shell commands);
  2. **file-tool calls from the session log** — every `write` / `edit` / `apply_patch` /
     `str_replace_editor` call is replayed from the persisted log, which is what makes history from
     before the plugin was installed visible;
  3. **turn windows** — each turn's start and end, matched against a file's modified time, which
     recovers shell-driven edits retroactively.
  A tag is only shown while the recorded change still explains the file's current contents: if the file
  was modified after the recording, the tag is dropped. Files changed outside any DSH turn — by another
  agent, your editor, or a script — therefore stay untagged, which is the honest answer. Attribution is
  a time-based approximation at the edges: a file edited by two Sessions in one turn, or edited by you
  during a turn, is attributed to that turn.
  The Agent work ledger only lists **currently uncommitted** files and labels `window` evidence as
  inferred. It does not claim to know which Session made a commit. Attribution entries whose parent
  directory no longer exists (for example after a project folder is moved) are pruned on the next
  Host start; a missing path inside an existing repository is kept so deleted-file attribution still
  works.
- **Worktrees are inspected read-only and capped.** At most `maxWorktrees` entries per repository are
  checked; the total count is still shown. `reclaimable` is a heuristic: the branch is already merged
  into HEAD, the worktree is not main/locked/prunable/detached and its status is clean. It is a hint
  for manual cleanup, never an automatic deletion.
- **Diff reading is read-only and bounded.** One commit returns at most `maxDiffFiles` files and
  `maxDiffLines` lines; merge commits show no per-side diff. Nothing is fetched or written.

## Development

| File | Role |
| --- | --- |
| `index.js` | Host half: scans workspaces with Git, serves `/git-activity/api/*` behind the GUI's own connection gate, registers the `git_activity` tool |
| `client.js` | Browser half: the board page, the in-Session strip, the New Session chip, and the right-sidebar detail tab |
| `telemetry.js`, `telemetry-contract.js` | Optional anonymous telemetry: local consent state, random install id, sender and shared allowlist |
| `telemetry-worker/` | Optional Cloudflare Pages Functions / Worker + D1 collector, private dashboard and deployment notes |
| `cordis.patch.yml` | The bundle patch that inserts the Host row |
| `locale/en.json`, `locale/zh.json` | Plugin Manager title and description |
| `market/index.json` | The plugin-market index entry for the current npm release |
| `scripts/check.mjs` | Repository checks: syntax, manifest wiring, locales, market index |
| `scripts/check-dsh.mjs` | Compatibility check against the installed DSH: version and every extension point the plugin uses |
| `scripts/release.mjs` | Local release command: verify clean `main`, test, bump, commit and tag; optional atomic push |
| `scripts/release-ci.mjs` | Tag workflow: verify, idempotent npm publish, registry wait and GitHub Release |
| `scripts/telemetry-report.mjs` | Fetches the Markdown anonymous telemetry report using local admin credentials |
| `test/attention.test.mjs` | Unit tests for status parsing, attention state, work ledger, commit grouping and digest rendering |
| `test/git.test.mjs` | Temp-repository integration tests for dirty/deleted files, attribution, worktrees and output stripping |
| `test/client.test.mjs` | Dependency-free React-element smoke tests for dictionaries, attention cards, ledger and worktree UI |
| `test/route.test.mjs` | HTTP route tests for attention snooze/resolve/clear and digest `since` handling |
| `test/release.test.mjs` | Release safety tests: tag/version/commit checks, rerun recovery, workflow contract |
| `test/telemetry.test.mjs`, `test/telemetry-worker.test.mjs` | Consent gate, allowlisted events, Worker auth, D1 writes and retention calculations |
| `docs/TELEMETRY.md`, `docs/TELEMETRY.zh.md` | Telemetry fields, privacy boundary, retention definitions and viewing instructions |
| `docs/board*.png` | README figures, rendered from the shipped components |

```sh
npm run check        # no dependencies required
npm test             # node:test fixtures; needs git on PATH
npm run check:dsh    # after a DSH upgrade: version + extension points
npm run telemetry:report  # after admin credentials are configured: fetch the Markdown report
npm run release -- patch   # cut a tagged release; add --push for the one-command atomic push
```

There is nothing to build. Edit a file, then reinstall the bundle (or reload it from **Plugins**) to
pick the change up. See [docs/RELEASING.md](docs/RELEASING.md) for the release steps.

## License

[MIT](LICENSE)
