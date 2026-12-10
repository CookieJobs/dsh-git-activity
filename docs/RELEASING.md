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

## 4. Optional: publish to npm

Only needed if you want `pnpm add dsh-git-activity` to work outside the market. The package is already
pub-ready: no dependencies, `files` lists every runtime asset, and `publishConfig.access` is public.

```sh
npm login          # one-time, interactive: needs an npm account with rights to the name
npm publish        # publishes the version in package.json
```

Adding an npm source to the index instead of `git` skips the commit pin:

```jsonc
"source": { "type": "npm" }
```

## Figure regeneration

`docs/board.png` and `docs/board.zh.png` are rendered from the shipped `client.js` with fixture data, so
they can never drift from the components. To regenerate after a UI change, render the plugin's board
module outside DSH with React, feed it a fixture board payload, and screenshot the result at 1280 px
wide with the figure cut at 1320 px. The harness lives outside the repository on purpose: the plugin
itself stays zero-dependency.