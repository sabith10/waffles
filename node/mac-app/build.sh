#!/bin/sh
# Build Waffles.app, one per chip plus a universal one, and
# what the server publishes for it:
#   sh mac-app/build.sh
#     → dist/mac-app/{arm64,x64,universal}/Waffles.app
#       dist/Waffles-darwin-{arm64,x64}.zip   Waffles.app, for the installer and the app's updater
#       dist/waffles-macos.json               version, build, sizes and SHA-256s of those two
#       dist/Waffles-mac.zip                  universal Waffles.app: the "Download for Mac" button
#
# Identity: bundle id dev.luqmaan.waffles, executable WafflesApp, the kept
# certificate "Waffles" (signing.sh). Apps signed before the rename (another
# bundle id and certificate) don't take this as an update; people reinstall,
# so it is published under its own manifest, waffles-macos.json, and waffles-mac.json stays frozen for the old apps.
#
# Inside the bundle:
#   Contents/MacOS/WafflesApp         the app (Swift: window, menu bar, keeps the node running)
#   Contents/MacOS/waffles            the node (the Bun binary for that chip)
#   Contents/Resources/ui/sidebar.html  the page the window shows
#   Contents/Resources/AppIcon.icns
#
# Needs only Apple's Command Line Tools (swiftc, codesign, iconutil) and Bun.
# Signing: see signing.sh (WAFFLES_SIGN_ID; a kept self-signed identity by default).
# WAFFLES_NOTARY_PROFILE=<notarytool profile> notarizes and staples what a Developer ID signs.
# WAFFLES_BUILD=<integer> sets the build number (default: the time, YYYYMMDDHHMM).
set -eu
cd "$(dirname "$0")/.."
HERE=mac-app
BUNDLE_ID=dev.luqmaan.waffles
APP_EXE=WafflesApp
MIN="${MACOSX_DEPLOYMENT_TARGET:-12.0}"

# The page first: the node may embed it when it is compiled, and the bundle carries it too.
(cd ../ui && (bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null) && bun build.ts >/dev/null)
# Always compile the node afresh: a bundle must never carry a `waffles` older than the source beside it.
bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null
. ./telegram-app.sh
for t in arm64 x64; do
  # shellcheck disable=SC2046
  bun build src/cli.ts --compile --minify --target="bun-darwin-$t" --outfile="dist/waffles-darwin-$t" $(telegram_defines) >/dev/null
done

HOST=arm64; [ "$(uname -m)" = x86_64 ] && HOST=x64
# The fresh binary runs in a throwaway home: a build must never reach the developer's real ~/.waffles.
VTMP=$(mktemp -d); VERSION=$(HOME="$VTMP" WAFFLES_HOME="$VTMP/.waffles" "dist/waffles-darwin-$HOST" --version); rm -rf "$VTMP"
BUILD="${WAFFLES_BUILD:-$(date -u +%Y%m%d%H%M)}"
# What changed, for the note the app shows once after an update (UpdateNote.swift):
# up to three lines from release-notes.txt (or WAFFLES_NOTES=<file>), as a JSON array.
NOTES_JSON=$(bun -e 'const t = require("fs").readFileSync(process.argv[1], "utf8"); console.log(JSON.stringify(t.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).slice(0, 3)))' "${WAFFLES_NOTES:-$HERE/release-notes.txt}")
OUT=dist/mac-app
rm -rf "$OUT" && mkdir -p "$OUT/obj"

echo "building the app (Swift) for arm64 and x86_64, macOS $MIN+"
for a in arm64 x86_64; do
  swiftc -O -swift-version 5 -target "$a-apple-macos$MIN" -o "$OUT/obj/app-$a" "$HERE"/Sources/*.swift
done
lipo -create "$OUT/obj/app-arm64" "$OUT/obj/app-x86_64" -output "$OUT/obj/app"

mkdir -p dist/mac-icon && swift "$HERE/make-icon.swift" dist/mac-icon/AppIcon.icns >/dev/null
# Both nodes in one file, for the universal app. (Copied first: lipo reading
# them in place was killed by the system on one Mac; from a copy it isn't.)
cp dist/waffles-darwin-arm64 "$OUT/obj/node-a" && cp dist/waffles-darwin-x64 "$OUT/obj/node-x"
lipo -create "$OUT/obj/node-a" "$OUT/obj/node-x" -output "$OUT/obj/node-universal"

# codesign only finds an identity in a keychain on the search list. Put the
# signing keychain there for the length of this build, then put the list back.
KC=$(sh "$HERE/signing.sh" keychain)
if [ -n "$KC" ]; then
  KEPT=$(security list-keychains -d user | sed 's/^ *"//; s/"$//')
  restore_keychains() { printf '%s\n' "$KEPT" | tr '\n' '\0' | xargs -0 security list-keychains -d user -s; }
  trap restore_keychains EXIT
  case "$KEPT" in *"$KC"*) ;; *) { printf '%s\n' "$KC"; printf '%s\n' "$KEPT"; } | tr '\n' '\0' | xargs -0 security list-keychains -d user -s ;; esac
fi
# A planned change of signer (a Developer ID, say): the requirement this build also accepts updates from.
NEXT_SIGNER="${WAFFLES_NEXT_SIGNER:-}"
# A typo here would make every installed app refuse the next signer's updates: stop on one now.
[ -z "$NEXT_SIGNER" ] || csreq -r "=$NEXT_SIGNER" -t >/dev/null

eval "set -- $(sh "$HERE/signing.sh")"
REAL_ID=""; case "${WAFFLES_SIGN_ID:-}" in ""|-) ;; *) REAL_ID=1 ;; esac
for arch in arm64 x64 universal; do
  APP="$OUT/$arch/Waffles.app"
  mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/ui"
  # XML first (" becomes &quot;), then every & made literal for the sed below.
  NS=$(printf '%s' "$NEXT_SIGNER" | sed 's/"/\&quot;/g; s/&/\\&/g')
  sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$BUILD/" -e "s|__NEXT_SIGNER__|$NS|" "$HERE/Info.plist" > "$APP/Contents/Info.plist"
  plutil -lint "$APP/Contents/Info.plist" >/dev/null
  if [ "$(/usr/libexec/PlistBuddy -c 'Print :WafflesNextSigner' "$APP/Contents/Info.plist")" != "$NEXT_SIGNER" ]; then
    echo "Info.plist doesn't name the next signer as given: $NEXT_SIGNER" >&2; exit 1
  fi
  cp "$OUT/obj/app" "$APP/Contents/MacOS/$APP_EXE"
  if [ "$arch" = universal ]; then cp "$OUT/obj/node-universal" "$APP/Contents/MacOS/waffles"; else cp "dist/waffles-darwin-$arch" "$APP/Contents/MacOS/waffles"; fi
  chmod 755 "$APP"/Contents/MacOS/*
  cp dist/mac-icon/AppIcon.icns dist/mac-icon/MenuIcon.png dist/mac-icon/MenuIcon@2x.png "$APP/Contents/Resources/"
  cp "$HERE/brand/Wordmark.png" "$APP/Contents/Resources/Wordmark.png"
  printf '{ "notes": %s }\n' "$NOTES_JSON" > "$APP/Contents/Resources/notes.json"
  cp ../ui/dist/sidebar.html "$APP/Contents/Resources/ui/sidebar.html"
  # Inside out: the node first, then the bundle that seals it.
  if [ -n "$REAL_ID" ]; then
    codesign --force "$@" --identifier "$BUNDLE_ID.waffles" --entitlements mcpb/entitlements.plist "$APP/Contents/MacOS/waffles"
  else
    codesign --force "$@" --identifier "$BUNDLE_ID.waffles" "$APP/Contents/MacOS/waffles"
  fi
  codesign --force "$@" --identifier "$BUNDLE_ID" "$APP"
  codesign --verify --strict --deep "$APP"
done

# Apple checks the three at the same time: one answer can take minutes.
NOTARIZED=""
if [ -n "$REAL_ID" ] && [ -n "${WAFFLES_NOTARY_PROFILE:-}" ]; then
  notarize() {
    ditto -c -k --keepParent "$OUT/$1/Waffles.app" "$OUT/notarize-$1.zip"
    xcrun notarytool submit "$OUT/notarize-$1.zip" --keychain-profile "$WAFFLES_NOTARY_PROFILE" --wait
    xcrun stapler staple "$OUT/$1/Waffles.app"
    rm -f "$OUT/notarize-$1.zip"
  }
  # Each in its own shell with its own set -e; `wait <pid>` gives its result.
  (set -e; notarize arm64) & A=$!
  (set -e; notarize x64) & X=$!
  (set -e; notarize universal) & U=$!
  BAD=""
  wait "$A" || BAD="$BAD arm64"
  wait "$X" || BAD="$BAD x64"
  wait "$U" || BAD="$BAD universal"
  [ -z "$BAD" ] || { echo "not notarized:$BAD" >&2; exit 1; }
  NOTARIZED=', "notarized": true'
fi

for arch in arm64 x64 universal; do
  APP="$OUT/$arch/Waffles.app"
  if [ "$arch" = universal ]; then
    rm -f dist/Waffles-mac.zip
    ditto -c -k --keepParent "$APP" dist/Waffles-mac.zip
    continue
  fi
  rm -f "dist/Waffles-darwin-$arch.zip"
  ditto -c -k --keepParent "$APP" "dist/Waffles-darwin-$arch.zip"
done
rm -rf "$OUT/obj"

entry() { printf '{ "file": "%s-darwin-%s.zip", "sha256": "%s", "size": %s%s }' "$1" "$2" "$(shasum -a 256 "dist/$1-darwin-$2.zip" | cut -d' ' -f1)" "$(stat -f %z "dist/$1-darwin-$2.zip")" "$NOTARIZED"; }
for n in Waffles; do
  m=$(echo "$n" | tr A-Z a-z)
  printf '{\n  "version": "%s",\n  "build": %s,\n  "minOS": "%s",\n  "name": "Waffles",\n  "notes": %s,\n  "arm64": %s,\n  "x64": %s,\n  "universal": { "file": "Waffles-mac.zip", "sha256": "%s", "size": %s%s }\n}\n' \
    "$VERSION" "$BUILD" "$MIN" "$NOTES_JSON" "$(entry $n arm64)" "$(entry $n x64)" "$(shasum -a 256 dist/Waffles-mac.zip | cut -d' ' -f1)" "$(stat -f %z dist/Waffles-mac.zip)" "$NOTARIZED" > "dist/$m-macos.json"
done

echo
codesign -d -r- "$OUT/$HOST/Waffles.app" 2>&1 | sed -n 's/^designated => /signed as: /p'
ls -lh dist/Waffles-darwin-*.zip dist/Waffles-mac.zip dist/waffles-macos.json
echo "Waffles $VERSION (build $BUILD). Publish: copy the zips, then waffles-macos.json, to the server's \$WAFFLES_DATA/dl/ (never over waffles-mac.json: that stays frozen for apps from before the rename)."
