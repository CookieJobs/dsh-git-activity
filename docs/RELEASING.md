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
npm run check          # syntax, manifest wiring, locales, market index consistency
git commit -am "release: 0.2.0"
git push origin main
git tag -a v0.2.0 -m "dsh-git-activity 0.2.0" && git push origin v0.2.0
```

The CI workflow runs the same check on Node 22 and 24 for every push and pull request.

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

## Figure regeneration

`docs/board.png` and `docs/board.zh.png` are rendered from the shipped `client.js` with fixture data, so
they can never drift from the components. To regenerate after a UI change, render the plugin's board
module outside DSH with React, feed it a fixture board payload, and screenshot the result at 1280 px
wide with the figure cut at 1320 px. The harness lives outside the repository on purpose: the plugin
itself stays zero-dependency.