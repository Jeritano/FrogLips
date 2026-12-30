#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")/.."

# npm puts the node_modules/.bin folder of the checkout, and of every folder
# above it, in front of the PATH. Anything may have been written there, so the
# commands below come from the user's own PATH; the project's own tools are
# started by their path, once `npm ci` has reinstalled them.
CLEAN_PATH=""
while IFS= read -r -d ':' entry; do
  case "$entry" in
    "" | */node_modules/.bin | */node_modules/.bin/ | */node-gyp-bin) continue ;;
  esac
  CLEAN_PATH+="${CLEAN_PATH:+:}$entry"
done <<<"$PATH:"
export PATH="$CLEAN_PATH"

VERSION=$(node -p "require('./package.json').version")
echo "▶ Building Froglips v${VERSION}…"

# ── Version lockstep preflight ──────────────────────────────────────────────
# package.json, tauri.conf.json and src-tauri/Cargo.toml MUST all declare the
# SAME version. A mismatch ships a bundle whose Info.plist / updater manifest /
# Cargo metadata disagree (the stale-updater class of bug). Fail loudly here,
# before the expensive build, rather than discovering it post-install.
# (Git-tag agreement is checked by hand at publish time — this only enforces the
# three in-tree files.)
TAURI_VERSION=$(node -p "require('./src-tauri/tauri.conf.json').version")
CARGO_VERSION=$(grep -m1 '^version = ' src-tauri/Cargo.toml | sed -E 's/^version = "(.*)"/\1/')
if [[ "$VERSION" != "$TAURI_VERSION" || "$VERSION" != "$CARGO_VERSION" ]]; then
  echo "✗ Version mismatch — refusing to build:" >&2
  echo "    package.json      = $VERSION" >&2
  echo "    tauri.conf.json   = $TAURI_VERSION" >&2
  echo "    src-tauri/Cargo.toml = $CARGO_VERSION" >&2
  echo "  Bring all three into lockstep before releasing." >&2
  exit 1
fi
echo "✓ Version lockstep OK (package.json = tauri.conf.json = Cargo.toml = $VERSION)"

# ── Source preflight ────────────────────────────────────────────────────────
# A release is built from a committed tree, so the shipped bundle is exactly a
# commit that can be tagged and reviewed. Order: commit → npm run release → tag.
# scripts/check-release-source.sh also refuses what `git status` does not show:
# ignored files the build reads, and cargo settings or packages in the folders
# above the checkout.
# FROGLIPS_LOCAL_BUILD=1 allows a dirty tree for a local-only install; such a
# build gets no updater signature and no notarization, so it cannot be shipped.
LOCAL_BUILD=0
if [[ "${FROGLIPS_LOCAL_BUILD:-}" == "1" ]]; then
  LOCAL_BUILD=1
  unset TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD \
        APPLE_SIGNING_IDENTITY APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD \
        APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID \
        APPLE_API_ISSUER APPLE_API_KEY APPLE_API_KEY_PATH
  echo "▶ FROGLIPS_LOCAL_BUILD=1 — local-only build (unsigned updater, not notarized, not publishable)."
else
  if ! git rev-parse --git-dir >/dev/null 2>&1; then
    echo "✗ Not a git checkout — a release must be built from a committed tree." >&2
    exit 1
  fi
  if ! /bin/bash scripts/check-release-source.sh; then
    echo "  For a local-only test install of uncommitted work: FROGLIPS_LOCAL_BUILD=1 npm run release" >&2
    exit 1
  fi
  HEAD_SHA=$(git rev-parse HEAD)
  if [[ -n "${FROGLIPS_RELEASE_COMMIT:-}" ]]; then
    WANT_SHA=$(git rev-parse --verify -q "${FROGLIPS_RELEASE_COMMIT}^{commit}" || true)
    if [[ "$WANT_SHA" != "$HEAD_SHA" ]]; then
      echo "✗ HEAD ($HEAD_SHA) is not FROGLIPS_RELEASE_COMMIT (${FROGLIPS_RELEASE_COMMIT}) — refusing to build." >&2
      exit 1
    fi
  fi
  TAG_SHA=$(git rev-parse --verify -q "refs/tags/v${VERSION}^{commit}" || true)
  if [[ -n "$TAG_SHA" && "$TAG_SHA" != "$HEAD_SHA" ]]; then
    echo "✗ Tag v${VERSION} already points at $TAG_SHA, not HEAD ($HEAD_SHA) — refusing to build a second v${VERSION}." >&2
    exit 1
  fi
fi

# ── Dependencies from the lockfiles ─────────────────────────────────────────
# The frontend is bundled from node_modules, so reinstall it from
# package-lock.json; cargo builds with --locked (build_attempt) so Cargo.lock
# cannot drift during the build.
echo "▶ Installing frontend dependencies from package-lock.json (npm ci)…"
if ! npm ci; then
  echo "✗ npm ci failed — package-lock.json and package.json must agree." >&2
  exit 1
fi
echo "✓ node_modules matches package-lock.json"

# ── Lint + advisory preflight ────────────────────────────────────────────────
# Mirror the CI gates that the build itself does NOT run, so a local release can
# no longer push a commit that turns CI red after the fact (which is exactly how
# v0.14.30-32 shipped green locally but failed CI on cargo fmt + a quinn-proto
# advisory). Fail FAST, before the long notarized build.
echo "▶ Rust formatting check (cargo fmt --check)…"
if ! ( cd src-tauri && cargo fmt --check ); then
  echo "✗ cargo fmt --check failed — run 'cargo fmt' in src-tauri before releasing." >&2
  exit 1
fi
echo "✓ cargo fmt clean"

echo "▶ Dependency advisory scan (cargo audit)…"
if ! command -v cargo-audit >/dev/null 2>&1; then
  echo "✗ cargo-audit is not installed — the release cannot be checked for advisories (install: 'cargo install cargo-audit --locked')." >&2
  exit 1
fi
# cargo audit exits non-zero on VULNERABILITIES; unmaintained/yanked are
# warnings and do not fail it — same posture as the CI gate.
if ! ( cd src-tauri && cargo audit ); then
  echo "✗ cargo audit found a vulnerability (or could not fetch the advisory database) — resolve it before releasing." >&2
  exit 1
fi
echo "✓ cargo audit clean"

echo "▶ Frontend advisory scan (npm audit, production, high+)…"
if ! npm audit --omit=dev --audit-level=high; then
  echo "✗ npm audit found a high/critical advisory in a production dependency (or could not reach the registry) — resolve it before releasing." >&2
  exit 1
fi
echo "✓ npm audit clean"

# Quit a running Froglips. Only called once its replacement is built and checked,
# so the app stays usable during the build.
# NOTE: matches Contents/MacOS specifically — avoids killing bundle_dmg.sh,
# which has "Froglips.app" in its argv and was getting clobbered before.
quit_running_app() {
  pkill -f "Froglips.app/Contents/MacOS" 2>/dev/null || true
  # Wait for the instance AND its WebKit helpers to fully exit. Installing and
  # relaunching ~1s after a kill produced "unsealed contents" rejections and a
  # self-deleting bundle (2026-06-10) — teardown of the killed instance was
  # still touching the bundle path. Poll until gone, then settle.
  for _ in $(seq 1 20); do
    pgrep -f "Froglips.app/Contents/MacOS" >/dev/null 2>&1 || break
    sleep 1
  done
  sleep 3
}

# Detach disk images an earlier build left mounted — they break DMG bundling.
# Only images inside this checkout's build folder: any other is the user's.
detach_build_images() {
  hdiutil info 2>/dev/null | awk -v build="$PWD/src-tauri/target/" '
    /^image-path/ { ours = index($0, build) > 0 }
    ours && /^\/dev\/disk/ { print $1 }' | \
    xargs -I{} hdiutil detach {} -force >/dev/null 2>&1 || true
}
detach_build_images

# Updater signing key path (out-of-tree). Skip signing if absent.
if [[ "$LOCAL_BUILD" -ne 1 && -z "${TAURI_SIGNING_PRIVATE_KEY:-}" && -f "$HOME/.tauri/froglips.key" ]]; then
  export TAURI_SIGNING_PRIVATE_KEY="$HOME/.tauri/froglips.key"
  export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
fi

# ── Developer ID signing + notarization (DISTRIBUTION builds) ───────────────
# This script ad-hoc signs for LOCAL install (bottom of file). To ship a build
# strangers can open WITHOUT the Gatekeeper "damaged/unverified" warning, the
# Tauri bundler signs + notarizes + staples AUTOMATICALLY when these env vars
# are exported before this script runs — no extra code needed here. Requires an
# Apple Developer account ($99/yr) + a "Developer ID Application" cert.
#
#   export APPLE_SIGNING_IDENTITY="Developer ID Application: NAME (TEAMID)"
#   # cert as base64 .p12 + its password (or rely on the login keychain):
#   export APPLE_CERTIFICATE="$(base64 -i DeveloperID.p12)"
#   export APPLE_CERTIFICATE_PASSWORD="<p12-password>"
#   # notarization creds — EITHER an app-specific password…
#   export APPLE_ID="you@apple.id"; export APPLE_PASSWORD="<app-specific-pw>"
#   export APPLE_TEAM_ID="TEAMID"
#   # …OR an App Store Connect API key:
#   # export APPLE_API_ISSUER=…; export APPLE_API_KEY=…; export APPLE_API_KEY_PATH=AuthKey_*.p8
#
# With those set, `tauri build` (invoked below) produces a signed, notarized,
# stapled .app + .dmg. Verify after: `spctl -a -vvv /Applications/Froglips.app`
# should report "accepted / Notarized Developer ID". The ad-hoc codesign at the
# bottom is then redundant but harmless for the local copy.
# Auto-source local notarization creds when present (developer machine).
# The file lives OUTSIDE the repo (~/.tauri, chmod 600) and is never
# committed. The same values must not be stored as repository secrets (see
# docs/RELEASE_PROCESS.md, CI secrets); the CI release refuses to run while
# they are.
if [[ "$LOCAL_BUILD" -ne 1 && -z "${APPLE_SIGNING_IDENTITY:-}" && -f "$HOME/.tauri/froglips-notary.env" ]]; then
  # shellcheck source=/dev/null
  source "$HOME/.tauri/froglips-notary.env"
fi
# A release is notarized or it is not built. NOTARY_AUTH holds whichever set of
# notarytool credentials is present, for the repair step after the build.
if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  if [[ -n "${APPLE_ID:-}" && -n "${APPLE_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
    NOTARY_AUTH=(--apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID")
  elif [[ -n "${APPLE_API_ISSUER:-}" && -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_PATH:-}" ]]; then
    NOTARY_AUTH=(--key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" --issuer "$APPLE_API_ISSUER")
  else
    echo "✗ APPLE_SIGNING_IDENTITY is set but the notarization credentials are incomplete: set APPLE_ID, APPLE_PASSWORD and APPLE_TEAM_ID, or APPLE_API_ISSUER, APPLE_API_KEY and APPLE_API_KEY_PATH." >&2
    exit 1
  fi
  echo "▶ Developer ID signing identity set — tauri build will notarize."
elif [[ "$LOCAL_BUILD" -eq 1 ]]; then
  echo "▶ No APPLE_SIGNING_IDENTITY — local ad-hoc build (not notarized)."
else
  echo "✗ No APPLE_SIGNING_IDENTITY (is ~/.tauri/froglips-notary.env there?) — a release must be notarized." >&2
  echo "  For a local-only test install: FROGLIPS_LOCAL_BUILD=1 npm run release" >&2
  exit 1
fi

# Try the build up to 2 times if DMG bundling flakes out
# The browser tools are always included (they use the Chrome on the user's Mac).
# Native inference enabled by default; set FROGLIPS_SKIP_NATIVE=1 to skip the
# heavy mistralrs+candle+Metal compile (faster builds when you only need
# Ollama / MLX paths).
#
# Phase 2 split the umbrella `native-inference` feature into per-backend
# flags. On macos-aarch64 we still ship mistralrs; the cross-platform
# llama.cpp backend (`native-llamacpp`) lives behind its own feature.
# Arguments after the second `--` go to cargo: --locked keeps Cargo.lock as committed.
build_attempt() {
  local features=browser-automation
  [[ "${FROGLIPS_SKIP_NATIVE:-}" == "1" ]] || features+=,native-mistralrs
  local tauri_args=(--features "$features")
  # No signing key → no updater archive (otherwise tauri build fails at signing).
  [[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]] || tauri_args+=(--config '{"bundle":{"createUpdaterArtifacts":false}}')
  node_modules/.bin/tauri build "${tauri_args[@]}" -- --locked
}

# The updater only installs an archive whose signature names its version
# (plugins.updater.requireSignedVersion), so check the trusted comment.
require_signed_version() {
  local sig="$1"
  if [[ ! -s "$sig" ]]; then
    echo "⚠ No updater signature at $sig (DMG/updater bundling did not finish) — this build cannot be published." >&2
    return 0
  fi
  if ! base64 --decode < "$sig" | grep '^trusted comment:' | tr '\t' '\n' | grep -qx "version:${VERSION}"; then
    echo "✗ Updater signature $sig is not bound to version ${VERSION} — the updater would reject it." >&2
    exit 1
  fi
  echo "✓ Updater signature carries version ${VERSION}"
}

# Stale-artifact guard (2026-12, v0.14.36): the fallback below accepts an .app
# when DMG bundling flakes — but an .app left over from an EARLIER release also
# satisfied `-d`, so a failed compile once re-signed + installed the previous
# version under the new version number. Remove any prior bundle up front and
# stamp the build start so only an .app produced by THIS run can be accepted.
rm -rf src-tauri/target/release/bundle/macos/Froglips.app \
       src-tauri/target/release/bundle/macos/Froglips.app.tar.gz \
       src-tauri/target/release/bundle/macos/Froglips.app.tar.gz.sig \
       "src-tauri/target/release/bundle/dmg/Froglips_${VERSION}_aarch64.dmg"
BUILD_MARKER=$(mktemp -t froglips-build)

# A release is compiled from nothing: cargo runs the build programs an earlier
# build left in this folder without compiling them again. It also takes crate
# sources as it finds them on disk, so they are compared with Cargo.lock first.
if [[ "$LOCAL_BUILD" -ne 1 ]]; then
  rm -rf src-tauri/target/release
  /bin/bash scripts/check-release-source.sh crates || exit 1
fi

if ! build_attempt; then
  echo "▶ First build attempt failed, cleaning state + retrying…"
  detach_build_images
  rm -f src-tauri/target/release/bundle/dmg/rw.*.dmg 2>/dev/null || true
  sleep 2
  if ! build_attempt; then
    echo "▶ Second attempt also failed."
    BUILT_APP=src-tauri/target/release/bundle/macos/Froglips.app
    BUILT_VER=$(defaults read "$PWD/$BUILT_APP/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || true)
    if [[ -d "$BUILT_APP" && "$BUILT_APP" -nt "$BUILD_MARKER" && "$BUILT_VER" == "$VERSION" ]]; then
      echo "  → .app v$BUILT_VER was produced by this run; continuing with install + skipping DMG."
    else
      echo "  → no fresh v$VERSION .app from this run (found: '${BUILT_VER:-none}'); aborting." >&2
      exit 1
    fi
  fi
fi

set -e

# The bundle must still be exactly the commit checked above: nothing may have
# been edited or committed while it was building.
if [[ "$LOCAL_BUILD" -ne 1 ]]; then
  if [[ "$(git rev-parse HEAD)" != "$HEAD_SHA" ]] ||
    ! /bin/bash scripts/check-release-source.sh ||
    ! /bin/bash scripts/check-release-source.sh crates; then
    echo "✗ The checkout or the crate sources changed during the build (started at $HEAD_SHA) — refusing to ship it." >&2
    exit 1
  fi
fi

# ── Bundle budget gate ──────────────────────────────────────────────────────
# `tauri build` ran the frontend build (beforeBuildCommand: npm run build),
# producing dist/. Hard-fail the release if any window's boot graph or a
# watched chunk grew past its committed limit (scripts/check-bundle-budget.mjs).
# This is the ENFORCED counterpart to vite's log-only chunkSizeWarningLimit:
# a regression that re-welds the markdown payload onto the lightweight Quick
# Prompt window, or bloats the shared vendor chunk, stops the release here.
echo "▶ Checking bundle budget…"
node scripts/check-bundle-budget.mjs

# ── Notarization verify + self-heal ─────────────────────────────────────────
# Observed 2026-06-09 (first notarized build): the Tauri bundler notarized and
# stapled the .app, then a later bundling step RE-SIGNED it AD-HOC — stripping
# the Developer ID signature, hardened runtime, and ticket binding. Gatekeeper
# then rejected the "notarized" build. This block detects that clobber, repairs
# it (proper re-sign → re-notarize → re-staple → rebuild DMG + updater tarball
# from the repaired app), and HARD-GATES the release on a Gatekeeper accept.
NOTARIZE_APP="src-tauri/target/release/bundle/macos/Froglips.app"
if [[ -n "${APPLE_SIGNING_IDENTITY:-}" && -d "$NOTARIZE_APP" ]]; then
  sig_ok=1
  codesign -dvv "$NOTARIZE_APP" 2>&1 | grep -q "Authority=Developer ID Application" || sig_ok=0
  xcrun stapler validate "$NOTARIZE_APP" >/dev/null 2>&1 || sig_ok=0
  if [[ "$sig_ok" -ne 1 ]]; then
    echo "▶ Bundler clobbered the Developer ID signature — repairing…"
    codesign --force --options runtime --timestamp \
      --entitlements src-tauri/Entitlements.plist \
      --sign "$APPLE_SIGNING_IDENTITY" "$NOTARIZE_APP"
    rm -f /tmp/froglips-notarize.zip
    ditto -c -k --keepParent "$NOTARIZE_APP" /tmp/froglips-notarize.zip
    xcrun notarytool submit /tmp/froglips-notarize.zip "${NOTARY_AUTH[@]}" --wait
    xcrun stapler staple "$NOTARIZE_APP"

    # Rebuild distribution artifacts from the repaired app so the DMG and the
    # updater tarball carry the SAME (notarized) binary.
    REPAIR_DMG="src-tauri/target/release/bundle/dmg/Froglips_${VERSION}_aarch64.dmg"
    rm -f "$REPAIR_DMG"
    # The image holds the app and an Applications shortcut to drag it onto.
    DMG_STAGE=$(mktemp -d -t froglips-dmg)
    ditto "$NOTARIZE_APP" "$DMG_STAGE/Froglips.app"
    ln -s /Applications "$DMG_STAGE/Applications"
    hdiutil create -volname "Froglips" -srcfolder "$DMG_STAGE" -ov -format UDZO "$REPAIR_DMG" >/dev/null
    rm -rf "$DMG_STAGE"
    codesign --force --timestamp --sign "$APPLE_SIGNING_IDENTITY" "$REPAIR_DMG"
    xcrun notarytool submit "$REPAIR_DMG" "${NOTARY_AUTH[@]}" --wait
    xcrun stapler staple "$REPAIR_DMG"

    REPAIR_TAR="src-tauri/target/release/bundle/macos/Froglips.app.tar.gz"
    rm -f "$REPAIR_TAR" "$REPAIR_TAR.sig"
    # Without the variable, macOS tar adds a hidden "._" file per entry.
    COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -czf "$REPAIR_TAR" \
      -C src-tauri/target/release/bundle/macos Froglips.app
    if [[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
      # The signer CLI treats TAURI_SIGNING_PRIVATE_KEY env as --private-key
      # (key CONTENT) and refuses to combine it with --private-key-path; our
      # env var holds a PATH, so clear both vars for this one call and pass
      # the path explicitly.
      env -u TAURI_SIGNING_PRIVATE_KEY -u TAURI_SIGNING_PRIVATE_KEY_PASSWORD \
        node_modules/.bin/tauri signer sign \
        --private-key-path "$TAURI_SIGNING_PRIVATE_KEY" \
        --password "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" \
        --app-version "$VERSION" "$REPAIR_TAR"
    fi
  fi
  # Hard gate: never ship a build Gatekeeper rejects. spctl's ONLINE assessment
  # is flaky for the first few seconds after a staple (same race the installed
  # check at the bottom of this script already retries for) — so retry here too
  # instead of aborting on the first transient "rejected".
  gate_ok=0
  for _ in 1 2 3 4 5 6; do
    if spctl -a -vv "$NOTARIZE_APP" 2>&1 | grep -q "Notarized Developer ID"; then
      gate_ok=1
      break
    fi
    sleep 2
  done
  if [[ "$gate_ok" -ne 1 ]]; then
    echo "✗ Gatekeeper does not accept the build as Notarized Developer ID — aborting." >&2
    exit 1
  fi
  echo "✓ Notarization verified (Notarized Developer ID, stapled)"
fi

# ── Updater signature gate ──────────────────────────────────────────────────
if [[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  require_signed_version "src-tauri/target/release/bundle/macos/Froglips.app.tar.gz.sig"
  # A hidden "._" file makes the updater give up while unpacking. Python lists
  # them; macOS tar hides them.
  python3 -I - src-tauri/target/release/bundle/macos/Froglips.app.tar.gz <<'PY'
import sys, tarfile
names = tarfile.open(sys.argv[1]).getnames()
if not names or names[0] != "Froglips.app" or any(p.startswith("._") for n in names for p in n.split("/")):
    sys.exit("✗ The updater archive holds hidden '._' files or does not start with Froglips.app: in-app update would fail.")
PY
else
  echo "⚠ No updater signing key — this build has no updater archive and cannot be published." >&2
fi

# ── Smoke test ───────────────────────────────────────────────────────────
# Launch the freshly built .app, wait for its ready line, keep watching it, and
# assert it stayed alive and produced no new crash.log entry. A failed smoke test
# aborts the release — we never install a build that crashes on launch.
BUILT_APP="src-tauri/target/release/bundle/macos/Froglips.app"
LOG_DIR="$HOME/.local-llm-app"
CRASH_LOG="$LOG_DIR/crash.log"
# tracing-appender rotates daily as app.YYYY-MM-DD.log. lib.rs logs this line as
# the app starts, before the windows and database are set up, so the process is
# watched for SMOKE_WATCH_SECONDS more after it appears.
READY_MARKER="Froglips backend starting"
SMOKE_WATCH_SECONDS=10

quit_running_app
if [[ -d "$BUILT_APP" ]]; then
  echo "▶ Smoke testing built app…"
  crash_before=0
  [[ -f "$CRASH_LOG" ]] && crash_before=$(wc -c < "$CRASH_LOG" | tr -d ' ')

  # Snapshot the current log size for every existing app.*.log so we only
  # treat *new* output as smoke-test evidence (the log file persists across
  # runs). Use a tempdir of per-log size files instead of an associative
  # array — macOS ships bash 3.2 which has no `declare -A`.
  SNAP_DIR=$(mktemp -d -t froglips-smoke.XXXXXX)
  trap 'rm -rf "$SNAP_DIR"' EXIT
  shopt -s nullglob
  for lf in "$LOG_DIR"/app.*.log; do
    sz=$(wc -c < "$lf" 2>/dev/null | tr -d ' ')
    echo "${sz:-0}" > "$SNAP_DIR/$(basename "$lf")"
  done
  shopt -u nullglob

  # Ad-hoc sign so Gatekeeper lets an UNSIGNED build run for the probe.
  # ONLY for unsigned local builds: this line was the post-gate signature
  # clobberer (2026-06-10) — it ad-hoc re-signed the freshly notarized,
  # stapled bundle right before the smoke launch, after the verification
  # gate had already passed, so every "verified" build installed broken.
  # A Developer-ID build needs no help to launch.
  if [[ -z "${APPLE_SIGNING_IDENTITY:-}" ]]; then
    codesign --sign - --deep --force --timestamp=none "$BUILT_APP" >/dev/null 2>&1 || true
  fi

  # The executable inside the bundle is the Cargo bin name (local-llm-app),
  # not "Froglips" — read CFBundleExecutable so a rename can't break this.
  smoke_exe=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' \
    "$BUILT_APP/Contents/Info.plist" 2>/dev/null \
    || ls "$BUILT_APP/Contents/MacOS" | head -1)
  smoke_bin="$BUILT_APP/Contents/MacOS/$smoke_exe"
  "$smoke_bin" >/dev/null 2>&1 &
  smoke_pid=$!

  # Up to 20s for the ready line; it has to appear.
  saw_ready=0
  deadline=$(( $(date +%s) + 20 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    alive=0
    kill -0 "$smoke_pid" 2>/dev/null && alive=1

    shopt -s nullglob
    for lf in "$LOG_DIR"/app.*.log; do
      snap_file="$SNAP_DIR/$(basename "$lf")"
      start_off=0
      [[ -f "$snap_file" ]] && start_off=$(cat "$snap_file" 2>/dev/null || echo 0)
      cur_size=$(wc -c < "$lf" 2>/dev/null | tr -d ' ' || echo 0)
      if [[ "$cur_size" -gt "$start_off" ]]; then
        # tail just the new bytes since launch and look for the marker
        # (grep reads to the end, so pipefail never sees a cut-off tail)
        if tail -c +$((start_off + 1)) "$lf" 2>/dev/null | grep "$READY_MARKER" >/dev/null; then
          saw_ready=1
        fi
      fi
    done
    shopt -u nullglob

    if [[ "$saw_ready" -eq 1 || "$alive" -eq 0 ]]; then
      break
    fi
    sleep 1
  done

  # A crash right after start must fail too, so the app has to stay up.
  smoke_ok=0
  if [[ "$saw_ready" -ne 1 ]]; then
    echo "  ✗ no '$READY_MARKER' line appeared in $LOG_DIR/app.*.log" >&2
  else
    smoke_ok=1
    for _ in $(seq 1 "$SMOKE_WATCH_SECONDS"); do
      sleep 1
      if ! kill -0 "$smoke_pid" 2>/dev/null; then
        echo "  ✗ the app exited right after starting" >&2
        smoke_ok=0
        break
      fi
    done
  fi

  crash_after=0
  [[ -f "$CRASH_LOG" ]] && crash_after=$(wc -c < "$CRASH_LOG" | tr -d ' ')
  if [[ "$crash_after" -gt "$crash_before" ]]; then
    echo "  ✗ new crash.log entry appeared during smoke test" >&2
    smoke_ok=0
  fi

  # Quit the probe instance regardless of outcome.
  kill "$smoke_pid" 2>/dev/null || true
  wait "$smoke_pid" 2>/dev/null || true
  pkill -f "Froglips.app/Contents/MacOS" 2>/dev/null || true

  if [[ "$smoke_ok" -ne 1 ]]; then
    echo "▶ Smoke test FAILED — refusing to install a broken build." >&2
    exit 1
  fi
  echo "✓ Smoke test passed (ready line seen, alive ${SMOKE_WATCH_SECONDS}s later)"
fi

# Install fresh copy — ATOMICALLY (2026-06-11). Direct ditto into
# /Applications left a window where the bundle existed half-flushed:
# spctl read "unsealed contents present in the bundle root", the launch
# proceeded anyway, and macOS later treated the running app as damaged —
# the repeated "vanishing Froglips.app" incidents all followed exactly
# this dirty-install state. Staging + rename makes the appearance of the
# bundle a single atomic filesystem event; there is no observable
# half-copied state.
STAGE=$(mktemp -d /Applications/.froglips-stage.XXXXXX)
ditto src-tauri/target/release/bundle/macos/Froglips.app "$STAGE/Froglips.app"
sync
rm -rf /Applications/Froglips.app
mv "$STAGE/Froglips.app" /Applications/Froglips.app
rmdir "$STAGE"
sync

# Per-machine trust for UNSIGNED builds only. When a Developer ID identity
# was used, the bundle already carries a notarized signature — the old
# unconditional `codesign --sign - --force` here REPLACED it with an ad-hoc
# one, silently unsigning the installed copy.
if [[ -z "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  xattr -dr com.apple.quarantine /Applications/Froglips.app || true
  codesign --sign - --deep --force --timestamp=none /Applications/Froglips.app
else
  # Final end-to-end check on the INSTALLED copy — the bundle-side gate
  # passed once and the build still shipped broken (the smoke-prep ad-hoc
  # sign above, before it was guarded). Never print success unless the app
  # the user will actually launch is Gatekeeper-clean.
  # IMPORTANT (2026-06-12): this block USED to `rm -rf /Applications/Froglips.app`
  # whenever spctl didn't print "Notarized Developer ID" within 10s. That was a
  # foot-gun behind the recurring "installs then silently vanishes" reports:
  # spctl's ONLINE Gatekeeper assessment is flaky for the first ~seconds after a
  # notarization (it round-trips Apple's ticket CDN; syspolicyd can be busy), so
  # a transient miss deleted a perfectly good, notarized install. The bundle,
  # the DMG, and the staple ALL passed the pre-install gates above, so an
  # inconclusive online re-check is NOT grounds to destroy the install.
  # New policy: widen the window; only an EXPLICIT reject is fatal; NEVER delete.
  ok=0
  rejected=0
  for _ in $(seq 1 10); do
    out=$(spctl -a -vv /Applications/Froglips.app 2>&1)
    if grep -q "Notarized Developer ID" <<<"$out"; then ok=1; break; fi
    if grep -qi "rejected\|not notarized\|invalid" <<<"$out"; then rejected=1; break; fi
    sleep 2
  done
  if [[ "$ok" -ne 1 ]]; then
    if [[ "$rejected" -eq 1 ]]; then
      echo "✗ Installed copy was REJECTED by Gatekeeper. Leaving it in place for inspection (NOT deleting). Do not distribute until resolved." >&2
      exit 1
    fi
    # Inconclusive (transient assessment delay) — leave the install ALONE.
    echo "⚠ spctl did not confirm 'Notarized Developer ID' within the window — likely a transient online-assessment delay. The bundle/DMG/staple all passed the pre-install gates, so the install is LEFT IN PLACE. Verify manually: spctl -a -vv /Applications/Froglips.app" >&2
  else
    echo "✓ Installed copy verified (Notarized Developer ID)"
  fi
fi

echo "✓ Installed v${VERSION} at /Applications/Froglips.app"

# Refresh Desktop alias.
# CRITICAL (2026-06-12): this WAS `ln -sf /Applications/Froglips.app
# "$HOME/Desktop/Froglips"`. When ~/Desktop/Froglips already existed as a
# SYMLINK to the bundle (which it does after the first release), `ln -sf`
# DEREFERENCES it and creates the new link INSIDE the target dir — i.e.
# /Applications/Froglips.app/Froglips.app -> /Applications/Froglips.app. That
# self-link in the bundle ROOT broke the code-signature seal ("unsealed
# contents present in the bundle root"), so Gatekeeper rejected the app and
# macOS removed it on launch. THIS was the recurring "vanishing Froglips" bug.
# Fix: remove any existing alias first, then create a fresh symlink — never let
# `ln` follow a stale symlink into the installed bundle.
rm -f "$HOME/Desktop/Froglips"
ln -s /Applications/Froglips.app "$HOME/Desktop/Froglips"

echo "✓ Desktop alias refreshed"
