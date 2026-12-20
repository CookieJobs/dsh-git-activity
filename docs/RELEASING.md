# Releasing

The plugin ships through three channels. Two need nothing but a push; the third needs an npm account.

## 1. Bump the version

```sh
# keep these in step: package.json, the git tag, and market/index.json
npm version minor --no-git-tag-version
```

Update `market/index.json` **after** the release commit exists, because a market entry pins an exact
commit (see step 3).

## 2. Publish the commit

```sh
npm run check && npm test   # static checks + unit/fixture/client/route tests
git commit -am "release: 0.2.0"
git push origin main
git tag -a v0.2.0 -m "dsh-git-activity 0.2.0" && git push origin v0.2.0
```

The CI workflow runs the same checks and tests on Node 22 and 24 for every push and pull request.

## 3. Update the plugin-market index

`market/index.json` is a format-1 index that DSH's Discover tab reads. One entry lists installable
versions, each pinned to a **40-hex commit** so an install is reproducible even as `main` moves on.

```jsonc
{
  "version": "0.2.0",
  "publishTimestamp": 1798761600,     // Unix seconds of the release commit
  "source": {
    "type": "git",
    "url": "https://github.com/CookieJobs/dsh-git-activity.git",
    "commit": "<40-hex sha of the release commit>"   // git rev-parse v0.2.0^{commit}
  },
  "engines": { "dsh": ">=0.2.2-rc.5" }
}
```

Steps:

1. Push the release commit (step 2) and note its SHA: `git rev-parse v0.2.0^{commit}`.
2. Prepend the new version object to `plugins[0].versions` (newest first).
3. `npm run check` — it fails when the index version or name drifts from `package.json`.
4. Commit and push. Users see the new version on the next index refresh (`cacheTtlMs`, 10 minutes by
   default).

Keep older versions listed: DSH lets a user pick a version, and a pin keeps old installs working.

## 4. Publishing to npm

**Status: `0.1.0` is published** — https://www.npmjs.com/package/dsh-git-activity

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
2. Release through CI from then on: `.github/workflows/publish.yml` publishes on a published
   GitHub release (or by hand from the Actions tab) using GitHub's OIDC identity, signs the
   package with provenance, and stores no long-lived secret.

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

State the **lowest** release the plugin actually supports, not the one you happened to test on. This
plugin needs `>=0.2.2-rc.2` because that release introduced the route `auth` policy and the `Peer`
argument; anything higher would lock out users for no reason.

## Figure regeneration

`docs/board.png` and `docs/board.zh.png` are rendered from the shipped `client.js` with fixture data, so
they can never drift from the components. To regenerate after a UI change, render the plugin's board
module outside DSH with React, feed it a fixture board payload, and screenshot the result at 1280 px
wide with the figure cut at 1320 px. The harness lives outside the repository on purpose: the plugin
itself stays zero-dependency.
