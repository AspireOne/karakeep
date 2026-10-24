# Fork release maintenance

This fork follows upstream Karakeep releases while publishing its own all-in-one
container image. `.github/workflows/fork-release.yml` is the only fork release
path.

## Release model

- Upstream is reconciled by hand every few months; nothing syncs on a
  schedule. A manually dispatched run queries published, non-prerelease
  `karakeep-app/karakeep` releases whose tags exactly match `vX.Y.Z`.
- A clean upstream release is merged into `main`, validated, and published with
  the bare upstream version. For example, `v0.33.0` becomes fork release
  `0.33.0` under Git tag `fork-v0.33.0`.
- A push to `main` publishes the current fork tip only when the head commit
  message contains `[release]`. Personal releases following `0.33.0` are
  `0.33.0.1`, `0.33.0.2`, and so on.
- Ordinary pushes accumulate on `main` without building an image or creating a
  release. A later `[release]` commit includes all accumulated changes. To
  release without another source change:

  ```bash
  git commit --allow-empty -m "chore: release fork [release]"
  git push
  ```

- `[skip ci]` remains available when all GitHub Actions should be suppressed; it
  is not needed merely to avoid a fork release.
- The initial fork release is intentionally `0.32.0.1` because the fork already
  contains changes on top of upstream `v0.32.0`.
- Fork-prefixed Git tags never collide with upstream server or mobile tags.

Every release builds only `ghcr.io/aspireone/karakeep` for `linux/amd64`, using
the `aio` Docker target. The immutable version tag and mutable `release` tag are
promoted from the same verified direct image manifest. Build provenance is
disabled so the amd64 image is not wrapped in an OCI index containing an
attestation manifest. Coolify should track:

```text
ghcr.io/aspireone/karakeep:release
```

The full fork version is stored in `SERVER_VERSION`. The three-component
upstream base is stored separately in `CHANGELOG_VERSION`, allowing the UI to
display the fork version while loading and comparing official upstream release
information correctly.

## Failure and recovery behavior

The workflow is serialized and validates source before changing `main` or
deployable image tags. It fails without touching `main` when an upstream merge
conflicts. Validation, E2E, or Docker failures likewise leave `main`, the
immutable image tag, and `release` unchanged. A content-addressed, untagged
image may remain in GHCR after a late failure; it is harmless and is not
deployable by the configured tags.

Rerunning the same source reuses its existing fork version. A published GitHub
release counts as complete only when its recorded digest matches both the
immutable image tag and mutable `release` tag, and its Git tag points to the
built commit. If a verified immutable image already exists, recovery reuses its
digest instead of rebuilding or overwriting it. The workflow fails if that tag
has the wrong source labels, platform, or manifest type.

The mutable tag is promoted only after the immutable tag and GitHub release
exist, with `main` checked immediately before and after the registry update. If
`main` advances during that update, the workflow restores the previously
observed mutable digest when it can do so safely. The immutable version remains
published as an auditable successful build; the queued run for the newer
`main` tip receives the next fork version.

To resolve an upstream conflict:

```bash
git fetch --tags upstream
git merge <upstream-vX.Y.Z-tag>
# Resolve conflicts while preserving both upstream intent and fork patches.
git push origin main
```

Push the resolved merge with `[release]` to publish it as a fourth-component
personal release. Pushing it without the marker accumulates the merge on `main`
without building anything; a manual workflow dispatch would then publish the
bare upstream version instead.

If a run fails after moving an image tag but before creating the GitHub release,
rerun the workflow. It will verify and reuse the immutable digest, then repair
the missing release state. Do not manually reuse a `fork-v...` tag for
different source.

## One-time GitHub and Coolify setup

1. In the fork's Actions settings, keep `CI` and `Sync, Build, and Release
   Fork` enabled. `Keep Fork Release Schedule Active` stays disabled: it only
   existed to stop GitHub retiring the nightly cron, which no longer exists.
2. Disable upstream artifact-publishing workflows in the GitHub UI:
   `Build and Push Docker`, the Android/iOS/extension release builds, and the
   CLI/SDK/MCP npm publishing workflows. Keep their files unchanged so upstream
   merges remain clean.
3. Allow Actions to read and write repository contents and packages. The fork
   workflow uses only its scoped `GITHUB_TOKEN`; no PAT is required.
4. After the first run creates the GHCR package, change its visibility to
   public and confirm both the immutable version and `release` tags exist.
5. Configure Coolify for
   `ghcr.io/aspireone/karakeep:release` and enable its normal mutable-tag pull
   behavior (or redeploy manually). The workflow does not call Coolify.

For rollback, select an immutable version tag or the digest recorded in its
GitHub release, then redeploy that reference in Coolify.
