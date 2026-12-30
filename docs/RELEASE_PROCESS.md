# Release Process

How to ship a new Froglips version.

## Versioning

[Semver](https://semver.org). Bump in lockstep across three files:

- `package.json` → `"version"`
- `src-tauri/tauri.conf.json` → `"version"`
- `src-tauri/Cargo.toml` → `version`

Patch (0.0.X) — bug fixes, no API change.
Minor (0.X.0) — new features, no breaking change to user data.
Major (X.0.0) — schema migrations, breaking config changes.

### Pre-1.0 policy (current)

While the project is still pre-1.0 the patch and minor bumps **may
include forward-only DB schema migrations** that change the user-data
contract. Migrations run automatically via the `PRAGMA user_version`
ladder in `src-tauri/src/history.rs`. Most add columns, indexes or
tables; a few also drop an unused table or clear data that is no longer
kept. The last entry of that file's `MIGRATIONS` array is the current
schema version.

Once the schema and IPC surface stabilise enough that we feel comfortable
calling a major bump a breaking-change marker, we'll cut **1.0.0** and
switch to the standard semver contract. Track readiness as: stable IPC
surface (no command renames between minor versions), stable DB schema
(no migrations between minor versions), and a non-empty co-maintainer
roster.

## Build prerequisites

- **Full Xcode** (App Store) — not just the Command Line Tools. `mistralrs` requires the `metal` compiler, which comes with Xcode's Metal toolchain and not with the Command Line Tools.
- After installing Xcode:
  ```bash
  sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
  sudo xcodebuild -runFirstLaunch
  sudo xcodebuild -license accept
  xcodebuild -downloadComponent MetalToolchain
  xcrun -f metal   # should print a path
  ```
- Node 20.19+ (the `engines` field in `package.json`; CI uses Node 22), and Rust 1.96.0 (pinned in `rust-toolchain.toml`)
- `cargo-audit` (`cargo install cargo-audit --locked`); `scripts/release.sh` stops without it
- Updater minisign keypair at `~/.tauri/froglips.key` (outside the repository)

## Build

Commit first, then build, then tag. The script refuses to build from a
checkout that is not exactly the commit, so the shipped bundle is the commit
you tag. The script itself runs from that checkout, so it cannot vouch for
itself: when agent commands could write there (it is, or is inside, the agent's
workspace), quit Froglips and release from a fresh clone.

```bash
git add -A && git commit -m "v${VERSION}: <summary>"
npm run release
```

This script (`scripts/release.sh`):

1. Checks the three version files agree
2. **Refuses a checkout that is not the commit** (`scripts/check-release-source.sh`, which prints what it looked at). It compares every file with HEAD in a git folder of its own, so the repository's exclude list, attributes, hooks, index marks and settings cannot hide a change or start a program. Untracked files are refused, and so are ignored ones the build may read, such as `.env.local` or a `.cargo` folder; `node_modules`, `dist`, `src-tauri/target`, `src-tauri/gen`, test reports and editor folders are allowed. A `.cargo/config`, a `Cargo.toml` or a `node_modules` folder with packages in a folder above the checkout is refused too, because cargo and Node would use it; `~/.cargo` is allowed. The same check runs again after the build. The script also refuses to build if tag `v<version>` already exists on a different commit. Set `FROGLIPS_RELEASE_COMMIT=<sha>` to also require HEAD to be that commit. `FROGLIPS_LOCAL_BUILD=1 npm run release` builds uncommitted work for a local install only: it skips the updater signature and notarization, so the result cannot be published.
3. Reinstalls frontend dependencies from `package-lock.json` (`npm ci`)
4. Fails on `cargo fmt --check`, on a `cargo audit` vulnerability (a missing `cargo-audit` is fatal too), and on `npm audit --omit=dev --audit-level=high`. These need network access to the advisory databases; an unreachable database also stops the release.
5. Detaches disk images an earlier build left mounted from this checkout's build folder
6. Exports `TAURI_SIGNING_PRIVATE_KEY=~/.tauri/froglips.key` if present
7. Deletes `src-tauri/target/release`, so nothing an earlier build left there is run or linked (a release build takes about 10 minutes), and compares the crate archives and unpacked crate sources in `~/.cargo/registry` with the checksums in `Cargo.lock` (`scripts/check-crate-sources.py`), before and after the build. Then runs `node_modules/.bin/tauri build --features browser-automation,native-mistralrs -- --locked`, so cargo builds exactly the committed `Cargo.lock` (set `FROGLIPS_SKIP_NATIVE=1` to build without mistralrs / candle / Metal kernels, and so without the Native backend — faster when you only need Ollama / MLX). The `native-inference` feature on its own enables nothing; use `native-mistralrs`. The build is tried a second time if it fails, and the release then fails if the frontend bundle grew past the limits in `scripts/check-bundle-budget.mjs`.
8. **Checks the updater signature names this version.** `Froglips.app.tar.gz.sig` must carry `version:<version>` in its signed trusted comment (`tauri build` adds it; the notarization repair path re-signs with `--app-version`). The updater refuses archives whose signature lacks it, so the release stops here instead of shipping an archive no client will install.
9. **Smoke-tests the built app before installing** — quits a running `Froglips.app`, launches the bundle and, within 20 seconds, requires it to stay running or log its startup line, with no new `crash.log` entry, so a build that fails to start does not replace a working install. (The probe reads `CFBundleExecutable` from the bundle `Info.plist`; the executable inside the bundle is the Cargo bin name `local-llm-app`, not `Froglips`.)
10. Replaces `/Applications/Froglips.app`
11. For a build without a Developer ID: strips Gatekeeper quarantine and ad-hoc codesigns (`codesign --sign - --deep --force`)
12. Refreshes the `~/Desktop/Froglips` alias

Build artifacts land in:

```
src-tauri/target/release/bundle/macos/
├── Froglips.app                  (installed bundle)
├── Froglips.app.tar.gz           (updater archive; published as Froglips_<version>_aarch64.app.tar.gz)
└── Froglips.app.tar.gz.sig       (its minisign signature; published with the same name plus .sig)
src-tauri/target/release/bundle/dmg/
└── Froglips_<version>_aarch64.dmg
```

## Publish to GitHub

After a successful build of the committed tree:

```bash
VERSION=$(node -p "require('./package.json').version")
B=src-tauri/target/release/bundle
S=/tmp/froglips-$VERSION   # the release assets are gathered here
mkdir -p "$S"

# 0. Copy the bundles under the names releases publish them with
cp "$B/dmg/Froglips_${VERSION}_aarch64.dmg" "$S/"
cp "$B/macos/Froglips.app.tar.gz"     "$S/Froglips_${VERSION}_aarch64.app.tar.gz"
cp "$B/macos/Froglips.app.tar.gz.sig" "$S/Froglips_${VERSION}_aarch64.app.tar.gz.sig"
SIG=$(cat "$S/Froglips_${VERSION}_aarch64.app.tar.gz.sig")

# 1. Build the updater manifest
cat > "$S/latest.json" <<EOF
{
  "version": "${VERSION}",
  "notes": "Short release notes...",
  "pub_date": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "platforms": {
    "darwin-aarch64": {
      "signature": "${SIG}",
      "url": "https://github.com/Jeritano/FrogLips/releases/download/v${VERSION}/Froglips_${VERSION}_aarch64.app.tar.gz"
    }
  }
}
EOF

# 2. Write the checksum manifest and sign it with the updater key. The Tauri
#    signer writes a base64-wrapped minisign signature (SHA256SUMS.sig);
#    publish it as SHA256SUMS.minisig.
( cd "$S" && shasum -a 256 "Froglips_${VERSION}_aarch64.dmg" \
    "Froglips_${VERSION}_aarch64.app.tar.gz" ) > "$S/SHA256SUMS"
npx @tauri-apps/cli signer sign --private-key-path ~/.tauri/froglips.key "$S/SHA256SUMS"
mv "$S/SHA256SUMS.sig" "$S/SHA256SUMS.minisig"

# 3. Tag the commit that was built (committed before `npm run release`)
git status --porcelain   # must print nothing
git tag -a v${VERSION} -m "v${VERSION} — <summary>"
#    main only takes a commit whose version-sync, frontend and
#    supply-chain-advisory checks have passed. A push to a release/ branch runs
#    them, and their result belongs to the commit. The two Mac jobs are not
#    required: read them too, and re-run one that GitHub cancelled because it
#    had no Mac free ("not acquired by Runner").
git push origin HEAD:refs/heads/release/v${VERSION}
sleep 15   # until GitHub has started the run
gh run watch --exit-status "$(gh run list --workflow ci.yml \
  --commit "$(git rev-parse HEAD)" --limit 1 --json databaseId -q '.[0].databaseId')"
git push origin main v${VERSION}
git push origin --delete release/v${VERSION}

# 4. Create the GitHub release with all six assets. The release body is this
#    version's CHANGELOG.md section, the same slice the manual release
#    workflow uses (see "Release notes" below).
awk -v ver="$VERSION" '$0 ~ "^## \\[" ver "\\]"{g=1;next} g&&/^## \[/{exit} g' CHANGELOG.md > "$S/notes.md"
gh release create v${VERSION} \
  --title "v${VERSION} — <summary>" \
  --notes-file "$S/notes.md" \
  "$S/Froglips_${VERSION}_aarch64.dmg" \
  "$S/Froglips_${VERSION}_aarch64.app.tar.gz" \
  "$S/Froglips_${VERSION}_aarch64.app.tar.gz.sig" \
  "$S/latest.json" \
  "$S/SHA256SUMS" \
  "$S/SHA256SUMS.minisig"
```

### Release notes (auto-derived from CHANGELOG)

The manual release workflow (`.github/workflows/release.yml`, run by hand on a
`v*` tag) takes its release notes from `CHANGELOG.md`. Its `publish` job
extracts this version's section — slicing from the
`## [<version>] — <date>` header to the next `## [` header — and uses it for
**both** the GitHub release body (`gh release create/edit --notes-file`) **and**
the `notes` field of `latest.json` (the app's update notice shows only the
version, not these notes). If `CHANGELOG.md` has no section for the tagged
version, the workflow falls back to a stable placeholder instead of failing the
release.

**Consequence:** commit the version's `CHANGELOG.md` section *before* you build
and tag, or the release body shows the fallback (in the workflow) or nothing
(step 4 above). The release checklist's `CHANGELOG.md` item matters for both
release paths, not just for hygiene.

The auto-updater queries `https://github.com/Jeritano/FrogLips/releases/latest/download/latest.json`. GitHub redirects `latest/download/<filename>` to the asset on the release it marks as Latest (by default the newest release that is not a draft or pre-release) — so as long as you upload `latest.json` to every release, the URL stays stable.

### Updater endpoint resilience (single-host risk)

`tauri.conf.json` → `plugins.updater.endpoints` currently lists **one**
endpoint (the GitHub `latest/download/latest.json` URL above). A GitHub
release-download outage therefore stalls the auto-updater until GitHub
recovers. This is a deliberate, documented limitation rather than an
oversight — there is no second host that *actually serves the updater
manifest today*, and Tauri tries endpoints in order, so listing a dead
mirror would only add a guaranteed-failing request to every check.

Why a naive "second endpoint" does not help here:

- **Versioned-tag fallback** (`releases/download/v<next>/latest.json`) is not
  expressible. Tauri only fills in its `current_version` (the *installed*
  version), `target`, `arch` and `bundle_type` placeholders (each written in
  double braces in the URL) — none of which can name the *next* release's tag.
  A static tag URL would go stale every release.
- **A second copy of the manifest** (e.g. on the GitHub Pages site at
  `https://jeritano.github.io/FrogLips/`, which is served from Pages infra
  independent of release-asset object storage) only rescues the narrow case
  where the *manifest fetch* fails but the *asset download* still works — the
  `url`/`signature` inside `latest.json` still point at
  `github.com/.../releases/download/...`, so a github.com release-asset outage
  breaks the actual download regardless of which host served the manifest.

**Mitigation in place today:**

1. The updater is **best-effort and non-blocking** — a failed check is logged
   to diagnostics and surfaced on the manual *Settings → Check for updates*
   button ("Update failed: …"); the background poll retries on its next
   interval (`src/lib/updater.ts`, `src/hooks/useUpdateCheck.ts`). A host
   hiccup never wedges the app, and the next successful check picks the update
   up.
2. **Manual install is always available** as the out-of-band path: download
   the DMG from the releases page and verify it with the signed
   `SHA256SUMS` / `SHA256SUMS.minisig` (see *Verifying a downloaded release*).
   This is the same recovery path used for the key-rotation and
   redaction cases.

**If a true second host is ever wanted** (full redundancy, not just
manifest redundancy), the complete fix is to mirror *both* `latest.json`
**and** the `.app.tar.gz` updater asset to an independent origin (GitHub
Pages, an R2/S3 bucket, etc.), rewrite the manifest's `url` to that origin
for the mirrored copy, and add that origin as the second
`plugins.updater.endpoints` entry. That mirror must be published on every
release (a deploy job in `release.yml`) or it goes stale and starts handing
out an old version — which is why it is intentionally **not** wired up for a
sole-maintainer cadence. Until that mirror exists, do not add a second
endpoint to `tauri.conf.json`.

### Downgrade prevention

`latest.json` itself is not signed; the minisign signature covers only the
archive. The updater's semver-greater check compares the running version with
the `version` that `latest.json` announces, so on its own it cannot stop a
crafted manifest from pairing a high version number with the genuine archive
and signature of an older release.

Two things close that:

1. Every updater signature records the version in its signed trusted comment
   (`version:<version>`). `tauri build` adds it, the repair path signs with
   `--app-version`, and `scripts/release.sh` / `release.yml` stop if it is
   missing. When a signature carries a version, the updater rejects any
   manifest whose `version` differs from it.
2. `tauri.conf.json` sets `plugins.updater.requireSignedVersion: true`, so the
   updater also rejects signatures that carry no version at all — which is
   every release signed before this change.

Limits: protection starts only once a user runs a build with the flag on.
Older clients still accept an old unversioned signature paired with a higher
announced version. Every future release must be signed with its version, or
clients with the flag will refuse it (the release script enforces this).

**The updater cannot protect a manual install:** a user who downloads an older DMG from a prior release page and replaces `/Applications/Froglips.app` will end up on the older binary regardless of the auto-updater. If a release ever needs to be redacted (e.g. a security regression), the only authoritative remediation is to **delete the affected release** on GitHub — `latest.json` updates automatically because we publish a fresh one with every release, but the older DMG asset will stay reachable until the release itself is removed.

This is documented behaviour, not a bug. Each release's signed `SHA256SUMS`
(which lists its DMG) and the Developer ID notarization let you detect a
*tampered* DMG; they cannot retroactively expire a *legitimate older* one.

Every published release carries a `SHA256SUMS` file covering its DMG and its
updater archive, so they can be integrity-verified, plus a detached minisign
signature `SHA256SUMS.minisig` over that manifest (signed with the same key
used for updater bundles — see "Signing key" below). Releases are cut locally
(`scripts/release.sh` plus the publish steps above), and the Tauri signer used
there writes a base64-wrapped `.minisig`; the steps below unwrap it.

### Verifying a downloaded release

```bash
# 1. Get the public key (second line of the decoded updater key in tauri.conf.json)
PK=$(echo "<plugins.updater.pubkey value>" | base64 -d | tail -1)
# 2. The .minisig is base64-wrapped by the Tauri signer; unwrap it, then verify
base64 -d < SHA256SUMS.minisig > SHA256SUMS.sig
minisign -V -P "$PK" -m SHA256SUMS -x SHA256SUMS.sig
# 3. Now that SHA256SUMS is trusted, check the files you downloaded
shasum -a 256 -c SHA256SUMS --ignore-missing
```

If the first line of `SHA256SUMS.minisig` already starts with
`untrusted comment:`, skip the base64 step and pass `-x SHA256SUMS.minisig`.

If step 2 fails, **do not trust** the hashes in step 3 — the manifest may
have been tampered with after the release was published.

## Signing key

Generated once with:

```bash
npx @tauri-apps/cli signer generate -w ~/.tauri/froglips.key -p ""
```

- Private: `~/.tauri/froglips.key` — **DO NOT COMMIT**. Losing it means no further updates work (you'd have to rotate the public key and push a forced re-install).
- Public: embedded in `tauri.conf.json` under `plugins.updater.pubkey`.

### Key custody (bus-factor protection)

Single-developer custody is a bus-factor of 1 — lost laptop, forgotten
passphrase, or sudden absence breaks the auto-updater forever. Maintain
**three independent copies** of the private key + passphrase:

1. **Primary:** `~/.tauri/froglips.key` on the build machine (current).
2. **Cold backup:** GPG-encrypted copy on an offline encrypted USB drive
   stored in a physically separate location (home safe, bank box).
   Encrypt with `gpg --symmetric --cipher-algo AES256 froglips.key`;
   the passphrase for the GPG layer is *different* from the minisign
   passphrase and is itself stored in a password manager entry titled
   `froglips-key-gpg-passphrase` (so a single password-manager breach
   does not yield a usable signing key).
3. **Password manager:** an entry titled `froglips-minisign-private-key`
   carrying the raw private key file contents and the minisign
   passphrase, shared with a co-maintainer (when one exists). 1Password
   Secure Notes / Bitwarden attachments both work.

Verify the cold backup yearly by decrypting it on an air-gapped machine
and re-signing a known-good SHA256SUMS file; check that the new signature
verifies with the public key in `tauri.conf.json` (see *Verifying a
downloaded release*). Yearly verify-only, never re-import to the primary.

If the project has *no* co-maintainer yet, the password-manager copy
still protects against drive failure but does not protect against the
maintainer becoming unavailable. The bus-factor remains 1. Resolve by
adding a trusted co-maintainer with custody-only access (no commit
rights) to the password-manager entry. Document the co-maintainer in
this file (currently: **none — sole-maintainer project**).

### Key rotation playbook

The minisign pubkey is embedded in `tauri.conf.json` and is what existing
installs use to validate updater bundles, and what people use to check
`SHA256SUMS.minisig` by hand. If
you ever need to rotate (suspected compromise, lost passphrase, planned
hygiene), use a **dual-sign window** so users on the old version can still
verify and auto-update onto the new key:

1. Generate the new keypair:
   ```bash
   npx @tauri-apps/cli signer generate -w ~/.tauri/froglips-NEW.key -p ""
   ```
2. **Two consecutive releases** are signed with **both** keys:
   - Build once normally (signed with the old key, as today).
   - Sign each `.tar.gz` again with the new key using
     `npx tauri signer sign --private-key-path ~/.tauri/froglips-NEW.key --app-version <version> <file>`
     (the updater requires the version in the signature), rename the output
     to `*.sig.new`, and run
     `npx @tauri-apps/cli signer sign --private-key-path ~/.tauri/froglips-NEW.key SHA256SUMS`
     and rename `SHA256SUMS.sig` to `SHA256SUMS.minisig.new`.
   - Upload both `*.sig` (old) and `*.sig.new` (new) to the release.
   - `latest.json` carries only one signature, and the updater checks it
     against the one public key built into the running app; it does not read
     the `.sig` or `.sig.new` files. During the window `latest.json` keeps the
     **old** signature so installs from before N can update. Installs that
     already trust only the new key (N and later) cannot verify these updates;
     they update again once `latest.json` carries a new-key signature (step 4).
     The `.sig.new` and `SHA256SUMS.minisig.new` files let people check
     downloads by hand with the new key.
3. On release N (first dual-signed), update `tauri.conf.json` →
   `plugins.updater.pubkey` to the **new** pubkey. Anyone fresh-installing
   from N onward now trusts only the new key.
4. After **two** dual-signed releases have shipped, drop the old key from
   the signing pipeline, so `latest.json` carries the new-key signature from
   then on. Anyone still on a pre-N version must reinstall manually (download
   a dual-signed release's DMG, verify it with that release's *old*
   `SHA256SUMS.minisig`, install, then auto-updates resume).
5. Securely destroy the old private key (`shred -u`, then remove the
   password-manager entry).

If the old key is **already known-compromised**, skip the dual-sign window
and force a manual reinstall instead — a single release signed with the
new key, plus a security notice in the release notes directing users to
download from GitHub manually. Auto-update cannot bridge a hostile-key
gap.

## Notarization (current)

Releases ship **Developer ID-signed, notarized, and stapled** — Gatekeeper
trusts the binary, so there is no first-launch right-click or quarantine
workaround. `scripts/release.sh` does this automatically when the signing
credentials are present.

Credentials live out-of-tree in `~/.tauri/froglips-notary.env` (mode `0600`,
**never committed**), sourced by `release.sh`:

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: <name> (<team-id>)"
export APPLE_ID="<apple-id-email>"
export APPLE_PASSWORD="<app-specific-password>"   # appleid.apple.com → App-Specific Passwords
export APPLE_TEAM_ID="<team-id>"
```

When `APPLE_SIGNING_IDENTITY` is set, `tauri build` codesigns the app with that
identity, notarizes it via `notarytool` and staples it. `release.sh` then checks the app's
Developer ID signature and staple; if the bundler clobbered them, it re-signs,
re-notarizes and staples the app, rebuilds, signs, notarizes and staples the
`.dmg`, and rebuilds and re-signs the updater tarball from the repaired app. It
stops unless Gatekeeper accepts the built app as Notarized Developer ID,
smoke-tests it, swaps it into `/Applications`, and checks the installed copy
again (an explicit Gatekeeper rejection fails the script).
With no signing identity present the build falls back to an ad-hoc signature for
local-only use (Gatekeeper will warn — fine for a dev machine, not for release).

Notarization and updater signing happen on the maintainer's machine during
`npm run release`. The minisign updater signature independently carries
integrity for in-place updates.

### CI secrets

The updater key and the Apple credentials must **not** be stored as repository
secrets: anyone who can push a workflow file could read them, which defeats the
point of signing. Releases are cut locally, so CI needs none of them.

`.github/workflows/release.yml` is manual-only. Its first job,
`secrets-scope`, stops the run while any of the eight signing names is set as a
repository or organization secret (it sees only whether each is set). That is a
check on the settings, not a protection: while such secrets exist, any workflow
on any branch pushed by someone with write access can read them, so they have
to be deleted from the repository settings. Its `build` job compiles an
unsigned app with no environment and no secrets, so no build script,
dependency or bundler step ever sees signing material. The `sign` job runs only
for `v*` tags, in the `release` environment, and gives each secret only to the
step that uses it: the certificate to the keychain import, the Apple ID
credentials to signing and notarization, and the updater key to the updater
signature. `publish` (also in `release`) uses the updater key only to sign
`SHA256SUMS`.

If CI signing is ever wanted, put the secrets in the `release` environment
only, with a required reviewer and a deployment rule limited to `v*` tags.
Naming the environment in the workflow protects nothing by itself: GitHub
creates a missing environment on first use with no reviewers or branch rules,
and repository-level secrets stay visible to it, so the protected environment
has to be created in the repository settings first. The workflow pins every
action to a full commit SHA and uses no build cache.

## Troubleshooting builds

### DMG bundling fails

`hdiutil` can leave stale mounts that block new ones. Fix:

```bash
hdiutil info | awk '/^\/dev\/disk/{print $1}' | xargs -I{} hdiutil detach {} -force
```

Then retry. The `.app` is built before the DMG, but the updater `.tar.gz` and its signature are made *after* it, so a DMG failure leaves no new updater bundle to publish. Don't skip this step.

### Codesign warns "replacing existing signature"

That's fine — signing is idempotent; each build re-signs (Developer ID for a
release build, ad-hoc when no signing identity is configured).

### Updater says "no update available" when there clearly is

- Confirm `latest.json` was actually uploaded to the release page (it's easy to miss).
- Confirm the version in `latest.json` is *higher* than the running app's version.
- Confirm the `url` field points to a working asset (paste in browser).

### Updater rejects a release that verifies

If the signature checks out with `minisign -V` but clients refuse the update,
the archive was signed without its version, or `latest.json` announces a
different version than the signature names. Re-sign it with
`npx tauri signer sign --app-version <version> …` and re-upload the `.sig`
and `latest.json`.

### "Tampered" / "signature failure" from updater

The archive that the `url` in `latest.json` points to does not verify with the `signature` there and the public key in `tauri.conf.json`: the archive was signed with a different key, or the archive and its signature come from different builds (for example, one was rebuilt or re-uploaded without the other). Without `TAURI_SIGNING_PRIVATE_KEY`, `scripts/release.sh` builds no updater archive at all, so check that `~/.tauri/froglips.key` exists and publish the archive, its `.sig` and `latest.json` from the same build.

## Release checklist

- [ ] All three version files updated
- [ ] `CHANGELOG.md` section for this version added, dated the day the release is published
- [ ] User-facing changes documented in `docs/USER_GUIDE.md`
- [ ] Engineering changes documented in `docs/ARCHITECTURE.md` or `docs/AGENT_LAYER.md`
- [ ] Everything committed (`git status --porcelain` prints nothing)
- [ ] `npm run release` completes cleanly (including "Updater signature carries version")
- [ ] App launches and version shows correctly in `About Froglips`
- [ ] CI green for the built commit on its `release/` branch
- [ ] Git tag created on the built commit and pushed
- [ ] GitHub release created with all six assets
- [ ] In-app "Check for updates" finds and installs the release from the previous version
