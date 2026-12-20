# Publishing

[Changesets](https://github.com/changesets/changesets) manages versions and changelogs; publishing is npm trusted publishing (OIDC) from the protected `release` environment. There is no `NPM_TOKEN`.

## Release flow

1. A PR with a changeset merges into `trunk`.
2. The Release workflow ([release.yml](../.github/workflows/release.yml)) opens or updates the `chore: version packages` PR, which bumps the version and writes `CHANGELOG.md`.
3. Merging that PR runs three isolated jobs:
   - **Build** (`contents: read`, no `id-token`) installs with `--ignore-scripts` and no cache, runs the existing build/dist checks, and uses `changesets/action/pack` to emit tarballs plus `publish-plan.json` with SHA-256 integrity metadata. It publishes nothing unless the commit is the merge of the `chore: version packages` PR.
   - **Publish** (the protected `release` environment, `contents: read` and `id-token: write`) installs nothing, downloads the artifact into a fresh temporary directory, verifies every tarball and its package name/version, then publishes those exact tarballs with `vp pm publish --ignore-scripts`.
   - **Tag** (`contents: write`, no `id-token`) runs only after publishing succeeds and pushes the Changesets tags and GitHub releases.

`vp run release:dry-run` builds, checks and lists what would be published, without publishing or tagging.

Don't add `--provenance`: trusted publishing records provenance itself. The release jobs install with `--ignore-scripts`, so no dependency script runs in a job holding `id-token: write`.

## Versioning

The package stays on 0.x. 1.0.0 was published in error and unpublished, and npm never reuses a version, so a `major` changeset would fail at publish. Going stable means a one-off manual bump to 2.0.0 in the version PR: edit `package.json` and the new `CHANGELOG.md` heading on the `changeset-release/trunk` branch as the last step before merging, since any push to `trunk` regenerates that branch.

## One-time owner setup

1. A trusted publisher needs an existing package. To publish a version by hand (a bootstrap), from a clean `trunk`: `vp install --frozen-lockfile`, `vp run release:dry-run`, then `vp run release`, then `git push origin --tags`.
2. On npmjs.com, for `@thomasfosterau/effect-wikimedia`: Settings → Trusted Publisher → GitHub Actions, repository `thomasfosterau/effect-wikimedia`, workflow `release.yml`, environment `release`.
3. Repository settings → Environments → `release`: deployments from `trunk` only; the owner as a required reviewer.
4. Settings → Actions → General: allow GitHub Actions to create and approve pull requests.
