# Releasing

A release is one local command and one push. Pushing ordinary commits to `main` runs CI only; a
`v*` tag is the release gate. That gate publishes npm with Trusted Publishing (OIDC, no long-lived
token), waits for the registry to serve the exact commit, and only then creates the GitHub Release.

Agent-facing guardrails live in [AGENTS.md](../AGENTS.md); read both before changing the workflow.

## 1. Cut a release locally

From a clean `main` that equals `origin/main` after fetching:

```sh
npm run release -- patch           # or minor / major / an explicit X.Y.Z
git push --atomic origin main refs/tags/vX.Y.Z
```

Or combine the final push with the script:

```sh
npm run release -- patch --push
```

`npm run release` is deliberately conservative. Before changing anything it checks that the tree is
clean, the branch is `main`, `main` equals `origin/main`, the tag is free, and npm has neither this
version nor a newer `latest`. It runs `npm run check` and `npm test`, updates `package.json` and the
single npm-sourced entry in `market/index.json`, verifies the index, commits `release: X.Y.Z`, and
creates the annotated tag `vX.Y.Z`. `--push` performs `git push --atomic origin main
refs/tags/vX.Y.Z`; without it the script only prints that command. `--dry-run` prints the planned
version/tag without changing files.

The market's `publishTimestamp` is set when the local release starts, not from npm's later
publishing receipt. That small approximation is intentional: the workflow does not need a follow-up
bot commit on `main` (and therefore cannot race a human push or depend on bypassing branch
protection).

## 2. What the tag workflow does

`.github/workflows/publish.yml` runs on a `v*` tag push and on manual dispatch. **Dispatch must be
against the tag ref**, for example `gh workflow run publish.yml --ref v0.3.2`; dispatching from
`main` is refused. The job:

1. checks out the tagged commit (`fetch-depth: 0`) and verifies that the tag, `package.json`,
   `market/index.json` and `HEAD` all describe the same version and commit;
2. runs `npm test && npm run check`;
3. publishes with `npm publish --provenance --access public` only when needed;
4. polls npm's live version-manifest and dist-tags endpoints (up to 15 minutes) until that version is
   served with the expected `gitHead` and is `dist-tags.latest`; this avoids the five-minute cached
   packument, which can still report the previous version right after a publish;
5. creates the GitHub Release with generated notes only after npm is visible. If the Release already
   exists it is left alone; if it is a draft, older than current npm `latest`, or npm metadata does
   not match the tagged commit, the step refuses rather than guessing.

Reruns are safe. If npm already has the version **from this commit**, the publish step skips it and
the following step creates the missing GitHub Release. If a publish reports that the version exists
but the registry initially looked empty, the workflow accepts the conflict only after the registry
confirms the same `gitHead`. A version published from a different commit, or a new version that is
not greater than npm's current `latest`, fails before publishing.

Keep the workflow filename `publish.yml`: npm Trusted Publisher is configured against that filename.
Creating the Release with `github.token` is intentional; the workflow has `contents: write` only for
that and `id-token: write` for npm OIDC.

## 3. The plugin-market index

`market/index.json` is the format-1 index DSH's Discover tab reads. This plugin's current entry uses
`"source": { "type": "npm" }`; `scripts/check.mjs` requires its version to equal `package.json`.
`npm run release` rewrites that one version entry (version, release-start `publishTimestamp`, npm
source) and keeps engines; DSH picks it up after its index refresh (10-minute default `cacheTtlMs`).
The release script, not a separate manual edit, is the source of truth for this bookkeeping.

The awesome-dsh-plugin listing is separate: once the listing PR is merged, routine version releases
need no catalog PR. Only changes to its description/category/etc. require a new upstream PR.

## 4. When something goes wrong

- A tag/version mismatch, a tag on the wrong commit, or a non-increasing version fails before any npm
  publish. Fix the issue and push a new tag; do not reuse that tag for a published npm version.
- If the workflow fails after npm accepted the publish, wait for registry visibility and rerun the
  same workflow (Actions **Re-run jobs**, or `gh workflow run publish.yml --ref vX.Y.Z`). It skips
  the already-published commit and only fills in the missing steps.
- Never delete/recreate a tag or force-push `main` to repair a release. npm versions are immutable:
  if the wrong commit was published, publish a new version.
- If a GitHub Release exists as a draft, publish or delete it before re-running. A release older
  than npm `latest` is refused so an old tag cannot mark itself latest again.

## 5. Publishing to npm — historical bootstrap notes

The first publish (0.1.0) had to be done by hand; these notes are kept for npm account recovery, not
for normal releases. Current releases use the tag workflow above.

Two things did not go as expected the first time, so they are worth knowing before the next release:

- **Enabling 2FA revokes existing CLI tokens.** After turning on 2FA, `npm whoami` returns 401 until
  `npm login` is run again. Re-login once, then continue.
- **npm reserved the name with a `0.0.0-stage` placeholder.** A brand-new package that goes through
  npm's staged-publishing path can leave this stub version behind (a 364-byte package with
  `"stub": true`). It is harmless — `dist-tags.latest` moves to the real version — but
  `npm view <name> versions` still lists it. Remove it with `npm unpublish <name>@0.0.0-stage --force`
  if you want a clean version list; that command needs 2FA.



The package is pub-ready: no dependencies, `files` lists every runtime asset, and
`publishConfig.access` is public. npm itself is the hard part.

### npm rejects the first publish without 2FA

Since 2025 npm refuses `npm publish` from an account that has neither 2FA nor a granular
access token with bypass-2FA enabled:

```
403 Forbidden - PUT https://registry.npmjs.org/<name> - Two-factor authentication or
granular access token with bypass 2fa enabled is required to publish packages.
```

A web-login session (`npm login`) does not satisfy this on its own. Note also that npm is
restricting bypass-2FA tokens for direct publishing, so treat them as a stopgap.

### Bootstrap once (one of these)

**A. Enable 2FA, then publish with an OTP** — recommended.

1. npmjs.com → account settings → **Two-Factor Authentication** → enable it with an
   authenticator app (TOTP), mode *Authorization and writes*.
2. Publish; npm prompts for the 6-digit code (or pass it up front):

   ```sh
   npm publish                      # prompts for OTP
   npm publish --otp=123456         # non-interactive form
   ```

**B. Granular access token with bypass 2FA** — when no authenticator app is available.

1. npmjs.com → **Access Tokens** → Generate New Token → **Granular**.
2. Permissions *Read and write*, packages *All packages* (or this package), and check
   **Bypass 2FA**.
3. Store it outside the repository:

   ```sh
   npm config set //registry.npmjs.org/:_authToken <token>
   npm publish
   ```

### Then switch to Trusted Publishing (no OTP, no token)

Trusted Publishing can only be configured **after the package exists**, which is why the
first publish above is manual. Afterwards:

1. npmjs.com → `dsh-git-activity` → **Settings** → **Trusted Publisher** → GitHub Actions:
   - Organization/user: `CookieJobs`
   - Repository: `dsh-git-activity`
   - Workflow filename: `publish.yml`
   - Environment: leave empty
2. Release through CI from then on: `.github/workflows/publish.yml` publishes on a `v*` tag push
   (or a manual dispatch against the tag ref), signs the package with provenance using GitHub's
   OIDC identity, and stores no long-lived secret.

### Point the market entry at npm (optional)

A version's `source` is either `git` or `npm`. npm installs are faster and cached; the git
pin is easier to audit. Either way the market index is validated by `npm run check`.

```jsonc
"source": { "type": "npm" }
```

## After a DSH upgrade

A DSH upgrade can break this plugin **without any error** — the bundle still loads, the sidebar icon
still appears, and a surface just stops working. That is not hypothetical: it happened on the
0.2.2-rc.5 → 0.3.0-rc.1 upgrade, twice.

### What broke, and why it looked fine

**The board rendered "cannot reach the Host".** The route handler authenticated requests itself with
`connection.admit()`. That call had started reaching the nested `connection.authentication` service,
which a plugin context may not read without injecting it, so `admit` threw and **every** request came
back 403 — including a fully authenticated browser one. The fix was to stop authenticating manually
and register the route with `auth: 'required'`, reading the `Peer` WebServer passes to the handler.

**Clicking a commit did nothing.** `sidebarRight.openTab()` had started requiring a mounted Session
surface; the board is a root-scoped panel, so it threw `no session surface is mounted`, and the
surrounding `catch {}` swallowed it. A silent `catch` around an optional feature is how a regression
becomes invisible — prefer surfacing the failure, or restructure so the call is unnecessary.

Both were found only by driving the running app. Neither showed up in unit checks, and neither
logged anything on the Host.

### The checks to run

```sh
npm run check                        # repo checks: syntax, manifest, locales, market index
npm test                             # Node built-in tests: unit, temp Git repo, client smoke, routes
npm run check:dsh                    # against the installed DSH: version + extension points
npm run check:dsh -- --url http://127.0.0.1:PORT   # + live route probe
```

`check:dsh` reads the **installed** DSH (through the Electron binary, so it can open `app.asar`) and
reports:

- whether the installed version satisfies `engines.dsh`;
- whether every extension point the plugin uses is still present — the sidebar slot, the composer
  dock, the hero options, the right-sidebar tab registry and slot, the route auth policy, the
  `workspaceChanges` service, the session-log reads, the schedule service.

A missing symbol is a hard failure. It also points at the installed `docs/upgrade-guide`, because a
renamed symbol usually means a documented migration rather than something to patch by name.

The optional `--url` probe answers one question per route: **is it mounted and auth-gated?** A 401 or
403 is the correct answer for an anonymous probe — the carrier authenticates before dispatch. A
**404 means the route is gone** (bundle not mounted or not enabled), and a 200 means something else
answered — typically the SPA fallback.

### The surfaces to click

Static checks cannot see a broken render. After an upgrade, open the app and exercise all four:

1. **Board** — the sidebar icon opens it and the counts are real, not "cannot reach the Host".
2. **A commit** — clicking one opens its diff and the back control returns to the board.
3. **In-Session strip** — in a Session inside a Git workspace, the line under the composer shows the
   branch and commit count; clicking it opens the project tab on the right.
4. **New Session page** — the workspace row carries the branch/uncommitted chip.

### When a surface fails but the Host looks fine

A browser-only failure (a component that throws, a `catch` that hides something) leaves no Host log.
The fast loop is to make the browser tell the Host directly:

1. Add a temporary route that appends its JSON body to `/tmp/<name>.log`.
2. In the failing client path, `fetch` that route from inside the `catch`, sending the error stack.
3. Reload the page, reproduce, read the file, delete the probe and the route.

Tag the probe (`[DEBUG-xxxx]`) so cleanup is one grep. This is how both regressions above were
diagnosed, in minutes, without devtools access.

### Keep `engines.dsh` honest

State the **lowest** release the plugin actually supports, not the one you happened to test on. The
route `auth` policy and the `Peer` argument arrived in DSH 0.2.3-alpha.1, but this plugin's declared
floor is **0.3.0-rc.4**, the release it was runtime-checked against. DSH 0.2.2 ignores `auth` and
passes no Peer, so every route answers 401 there; the 0.2.2 line is not supported.

## Figure regeneration

`docs/board.png` and `docs/board.zh.png` are rendered from the shipped `client.js` with fixture data, so
they can never drift from the components. To regenerate after a UI change, render the plugin's board
module outside DSH with React, feed it a fixture board payload, and screenshot the result at 1280 px
wide with the figure cut at 1320 px. The harness lives outside the repository on purpose: the plugin
itself stays zero-dependency.
