/**
 * Pure helpers shared by the local release script and the tag-triggered
 * publish workflow. No network or filesystem access here, so the tricky
 * decisions stay reproducible under `node --test`.
 */

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/
const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/

/** @param {unknown} input */
export function parseVersion(input) {
  const text = String(input ?? '').trim().replace(/^v/, '')
  const match = SEMVER_RE.exec(text)
  if (match === null) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

export function formatVersion(parts) {
  return `${parts.major}.${parts.minor}.${parts.patch}`
}

export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) {
    throw new Error(`cannot compare non-X.Y.Z versions: ${left} and ${right}`)
  }
  return Math.sign(a.major - b.major) || Math.sign(a.minor - b.minor) || Math.sign(a.patch - b.patch)
}

/**
 * Accepts patch/minor/major or an explicit X.Y.Z (optionally prefixed with v).
 * The next version must be strictly greater than the current stable version.
 */
export function bumpVersion(current, spec) {
  const now = parseVersion(current)
  if (now === null) throw new Error(`current version is not X.Y.Z: ${current}`)
  let next
  if (spec === 'patch' || spec === 'minor' || spec === 'major') {
    next = { ...now }
    if (spec === 'major') {
      next = { major: now.major + 1, minor: 0, patch: 0 }
    } else if (spec === 'minor') {
      next = { major: now.major, minor: now.minor + 1, patch: 0 }
    } else {
      next = { major: now.major, minor: now.minor, patch: now.patch + 1 }
    }
  } else {
    const parsed = parseVersion(spec)
    if (parsed === null) throw new Error(`release spec must be patch, minor, major or X.Y.Z: ${spec}`)
    next = parsed
  }
  const nextText = formatVersion(next)
  if (compareVersions(nextText, current) <= 0) {
    throw new Error(`next version ${nextText} must be greater than current ${current}`)
  }
  return nextText
}

export function releaseTagOf(version) {
  return `v${version}`
}

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function normalizeSha(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/**
 * Refuse a tag that does not describe the commit/package being released.
 * Used both by the tag workflow and by the local release preflight.
 */
export function assertTagMatchesPackage({ tag, packageVersion, headSha, tagCommitSha }) {
  if (typeof tag !== 'string' || !TAG_RE.test(tag)) {
    throw codedError('INVALID_RELEASE_TAG', `release tag must look like vX.Y.Z, got ${JSON.stringify(tag)}`)
  }
  const tagVersion = parseVersion(tag)
  if (tagVersion === null || formatVersion(tagVersion) !== packageVersion) {
    throw codedError(
      'TAG_VERSION_MISMATCH',
      `release tag ${tag} does not match package.json version ${packageVersion}`,
    )
  }
  const head = normalizeSha(headSha)
  const tagged = normalizeSha(tagCommitSha)
  if (head === '' || tagged === '' || head !== tagged) {
    throw codedError(
      'TAG_COMMIT_MISMATCH',
      `tag ${tag} points at ${tagged || '(unknown)'} but HEAD is ${head || '(unknown)'}; check out the tagged commit`,
    )
  }
  return tag.slice(1)
}

export function getPublishedVersion(packument, version) {
  const versions = packument !== null && typeof packument === 'object' ? packument.versions : null
  if (versions === null || typeof versions !== 'object') return null
  return Object.prototype.hasOwnProperty.call(versions, version) ? versions[version] : null
}

export function getNpmLatest(packument) {
  const tags = packument !== null && typeof packument === 'object' ? packument['dist-tags'] : null
  return tags !== null && typeof tags === 'object' && typeof tags.latest === 'string'
    ? tags.latest
    : null
}

/**
 * Decide whether this run should publish, skip as already-published, or refuse.
 * The `existing.gitHead === HEAD` check is what makes reruns safe after npm
 * accepted a publish but a later GitHub Release step failed.
 */
export function planNpmPublish({ version, latest, existing, headSha }) {
  if (existing !== null && existing !== undefined) {
    const publishedFrom = normalizeSha(existing.gitHead)
    if (publishedFrom === '') {
      throw codedError(
        'NPM_VERSION_ALREADY_PUBLISHED',
        `npm version ${version} already exists but has no gitHead; refusing to guess which commit it came from`,
      )
    }
    if (publishedFrom !== normalizeSha(headSha)) {
      throw codedError(
        'NPM_VERSION_CONFLICT',
        `npm version ${version} already exists from ${publishedFrom}, not from this commit ${normalizeSha(headSha)}`,
      )
    }
    return { action: 'skip', reason: `npm ${version} is already published from this commit` }
  }
  if (latest !== null && latest !== undefined) {
    if (parseVersion(latest) === null) {
      throw codedError('NPM_LATEST_UNSUPPORTED', `npm latest is not a stable X.Y.Z version: ${latest}`)
    }
    if (compareVersions(version, latest) <= 0) {
      throw codedError(
        'NPM_VERSION_NOT_NEWER',
        `new version ${version} must be greater than npm latest ${latest}; bump the version first`,
      )
    }
  } else {
    throw codedError('NPM_LATEST_UNAVAILABLE', 'npm dist-tags.latest is missing; cannot safely order this release')
  }
  return { action: 'publish' }
}

export function isPublishConflictOutput(output) {
  return /EPUBLISHCONFLICT|previously published versions|cannot publish over|can't publish over/i.test(
    String(output ?? ''),
  )
}

/**
 * Poll the registry until the version is actually served with the expected
 * gitHead (and, after a fresh publish, is the latest tag).
 */
export async function waitForPublishedVersion({
  version,
  headSha,
  readPackument,
  attempts = 45,
  intervalMs = 20_000,
  sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms)),
  log = () => {},
  requireLatest = true,
}) {
  let last = 'version not visible yet'
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const packument = await readPackument()
      const published = getPublishedVersion(packument, version)
      const latest = getNpmLatest(packument)
      if (published !== null) {
        const visibleSha = normalizeSha(published.gitHead)
        if (visibleSha !== '' && visibleSha !== normalizeSha(headSha)) {
          throw codedError(
            'NPM_GITHEAD_MISMATCH',
            `npm version ${version} is already published from ${visibleSha}, not from this commit ${normalizeSha(headSha)}`,
          )
        }
      }
      if (published !== null && normalizeSha(published.gitHead) === normalizeSha(headSha)) {
        if (!requireLatest || latest === version) return published
        last = `version is visible but dist-tags.latest is ${latest ?? '(missing)'}`
      } else if (published !== null) {
        last = `version is visible but gitHead is ${published.gitHead ?? '(missing)'}`
      }
    } catch (error) {
      if (error instanceof Error && error.code === 'NPM_GITHEAD_MISMATCH') throw error
      last = error instanceof Error ? error.message : String(error)
    }
    log(`npm ${version} not verified yet (${attempt}/${attempts}): ${last}`)
    if (attempt < attempts) await sleep(intervalMs)
  }
  throw codedError(
    'NPM_VISIBILITY_TIMEOUT',
    `npm ${version} did not become visible with the expected gitHead within ${attempts} polls: ${last}`,
  )
}

/** Return a copy of market/index.json with the single version entry moved to this release. */
export function withMarketRelease(index, pluginName, version, publishTimestamp) {
  if (!Number.isInteger(publishTimestamp) || publishTimestamp <= 0) {
    throw new Error(`publishTimestamp must be a positive integer, got ${publishTimestamp}`)
  }
  const next = structuredClone(index)
  const plugin = Array.isArray(next?.plugins) ? next.plugins.find(item => item.name === pluginName) : null
  if (plugin === null || plugin === undefined) {
    throw new Error(`market/index.json has no plugin named ${pluginName}`)
  }
  const previous = Array.isArray(plugin.versions) && plugin.versions.length > 0 ? plugin.versions[0] : {}
  plugin.versions = [{
    ...(previous && typeof previous === 'object' ? previous : {}),
    version,
    publishTimestamp,
    source: { type: 'npm' },
    engines: previous?.engines ?? { dsh: '>=0.2.2-rc.5' },
  }]
  return next
}

/**
 * Read the two live npm endpoints for one version. The whole packument is CDN
 * cached for five minutes, so polling it can keep reporting old versions and
 * dist-tags even after a successful publish. Version manifests and dist-tags
 * are served dynamically; a 404 for the version simply means "not visible yet".
 */
export async function fetchNpmState(name, version, {
  fetchImpl = globalThis.fetch,
  registry = 'https://registry.npmjs.org',
} = {}) {
  const base = registry.replace(/\/+$/, '')
  const encoded = encodeURIComponent(name).replace(/^%40/, '@').replace('%2F', '%2f')
  const request = path => fetchImpl(path, {
    headers: { accept: 'application/json', 'cache-control': 'no-cache' },
    signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(20_000)
      : undefined,
  })
  const [versionResponse, tagsResponse] = await Promise.all([
    request(`${base}/${encoded}/${encodeURIComponent(version)}`),
    request(`${base}/-/package/${encoded}/dist-tags`),
  ])
  const state = { versions: {}, 'dist-tags': {} }
  if (versionResponse.status !== 404) {
    if (!versionResponse.ok) {
      throw new Error(`npm version endpoint returned HTTP ${versionResponse.status} for ${name}@${version}`)
    }
    state.versions[version] = await versionResponse.json()
  }
  if (tagsResponse.status === 404) {
    // No package or no dist-tags yet; the caller sees missing latest and
    // refuses to publish without an ordering reference.
  } else if (!tagsResponse.ok) {
    throw new Error(`npm dist-tags endpoint returned HTTP ${tagsResponse.status} for ${name}`)
  } else {
    const tags = await tagsResponse.json()
    if (typeof tags?.latest === 'string') state['dist-tags'].latest = tags.latest
  }
  return state
}
