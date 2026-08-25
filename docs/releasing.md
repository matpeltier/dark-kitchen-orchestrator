# Releasing

How the `dark-kitchen` npm package, the GHCR image, and GitHub releases are
produced. The pipeline lives in [.github/workflows/release.yml](../.github/workflows/release.yml).

## Automatic publish on merge (default path)

1. Bump `"version"` in [`apps/cli/package.json`](../apps/cli/package.json)
   (root manifest version is irrelevant to publishing).
2. Merge to `main`.
3. The Release workflow triggers on that change, validates the repository,
   packs the CLI tarball, smoke-tests it in a clean npm project, and publishes
   it with provenance. Already-published versions are skipped by integrity
   comparison; a version published with _different_ content hard-fails and
   asks for a bump.

No tag is required. Container image tags and the GitHub Release object are
still reserved for tagged releases (below).

## Tagged release (GitHub Release + images)

```sh
node -p "require('./apps/cli/package.json').version"   # must be vX.Y.Z
git tag v0.4.0 && git push origin v0.4.0
```

The tag must equal the CLI package version or the run fails fast. On success:

- npm publish (same tested tarball as automatic mode),
- `ghcr.io/matpeltier/dark-kitchen-orchestrator:vX.Y.Z` + `:latest`,
- a GitHub Release carrying the tarball.

## Manual dispatch

`gh workflow run release.yml` runs the identical pipeline for current `main`
(useful after editing the workflow itself or re-running a failed publish).

## Requirements and failure modes

| Symptom                                                     | Cause / fix                                                                                                                                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Repository secret NPM_TOKEN is not set`                    | Add an npm **automation** token with publish rights on `dark-kitchen` as the repository secret `NPM_TOKEN`. Nothing publishes without it — this check fails before any registry call. |
| `already published with a DIFFERENT integrity`              | The same version was previously published from different content. Bump the version; never reuse a released number.                                                                    |
| Provenance error                                            | Publishing uses `--provenance`; it requires the workflow's `id-token: write` (already configured) and an npmjs.com account with provenance enabled.                                   |
| `Only stable vMAJOR.MINOR.PATCH release tags are supported` | Prerelease suffixes (`-beta`, …) are not supported by this pipeline.                                                                                                                  |

`npm audit` runs non-blocking in both CI and Release: newly disclosed
transitive advisories annotate the run instead of wedging releases. Review the
annotations and bump dependencies deliberately.
