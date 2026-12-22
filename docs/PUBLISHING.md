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

1. For a package not yet on npm, follow **First publish / new package** below.
2. On npmjs.com, for `@thomasfosterau/effect-wikimedia`: Settings → Trusted Publisher → GitHub Actions, repository `thomasfosterau/effect-wikimedia`, workflow `release.yml`, environment `release`.
3. Deploy [`alchemy.run.ts`](../alchemy.run.ts) for the `release` environment, the rulesets and the security settings (below).
4. Settings → Actions → General: allow GitHub Actions to create and approve pull requests.

[`alchemy.run.ts`](../alchemy.run.ts) declares the `release` environment (deployments from `trunk` only, the owner as a required reviewer), the `trunk` and release-tag rulesets, immutable releases, Dependabot alerts, private vulnerability reporting and secret scanning with push protection. The owner runs it, never CI or an agent:

```sh
vp run github:plan     # what differs from the live settings
vp run github:deploy   # applies it
```

Both need a `GITHUB_TOKEN` with admin access to this repository, and `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the state store, from the environment or an untracked `.env`. A later plan shows any setting changed by hand.

## First publish / new package

npm can attach a Trusted Publisher only to a package that already exists. Check out the Version Packages PR head and confirm which package versions are absent from npm. Use the repository-pinned pnpm through `vp` for installation, building and packing; use the npm CLI only for login, tarball publication and logout. Publish **only the unpublished package(s)**. Do not use the release task for this manual step: it can publish other unpublished packages and create local tags.

```sh
vp install --frozen-lockfile
vp run build
PACK_DIR="$PWD/.first-publish"
mkdir -p "$PACK_DIR"
vp pm pack --pack-destination "$PACK_DIR"
npm login
npm publish "$PACK_DIR/<tarball>" --access public
npm logout
```

Replace `<tarball>` with the filename printed by `vp pm pack`. Run these commands only while `@thomasfosterau/effect-wikimedia` at the Version Packages PR version is absent from npm; never republish a version already on npm.

Do not push local tags, including with `git push origin --tags`. After the Version Packages PR merges, the release workflow skips versions already on npm and creates the tags and GitHub releases.

After the first publish creates the npm package, configure its Trusted Publisher on npmjs.com for GitHub Actions: repository `thomasfosterau/effect-wikimedia`, workflow `release.yml`, environment `release`. Under **Allowed actions**, enable **Allow `npm publish` / Direct publishing**. npm defaults new Trusted Publishers to staged publishing only; without this setting, the release workflow fails with `403 OIDC permission denied for this action`. Configure the Trusted Publisher within 2 days of running the release workflow so it does not expire; a new unused binding expires after 2 days.
