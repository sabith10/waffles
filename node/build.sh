#!/bin/sh
# Compile the node into one binary per platform, in node/dist/.
#   sh build.sh            → dist/waffles-darwin-{arm64,x64}, dist/waffles-linux-{x64,arm64},
#                            dist/waffles-windows-x64.exe
#   sh build.sh darwin     → only the Mac binaries
#   sh build.sh linux      → only the Linux binaries, the Linux app (waffles-app.py) and
#                            dist/waffles-linux.json
#   sh build.sh windows    → only the Windows binary, the tray app and Waffles-setup.exe
#                            (with the .NET SDK, or WAFFLES_WIN_BUILD_HOST=<ssh host with it>), and
#                            dist/waffles-windows.json: versions and
#                            SHA-256s, which install.ps1 checks
# Windows on Arm runs the x64 build. The console-less copy the node runs as
# at login (wafflesd.exe) is made from waffles.exe on the machine (src/service.ts).
# Bun cross-compiles every target from any machine. Publish them by copying
# to the server's $WAFFLES_DATA/dl/ (served at /dl/<name>, which install.sh fetches).
# The Mac app (Waffles.app, what install.sh puts on a Mac) is its own step: sh mac-app/build.sh.
set -eu
cd "$(dirname "$0")"
ONLY="${1:-all}"
. ./telegram-app.sh
bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null
mkdir -p dist
for target in darwin-arm64 darwin-x64 linux-x64 linux-arm64; do
  case "$ONLY" in all | "${target%-*}") ;; *) continue ;; esac
  echo "building dist/waffles-$target"
  # shellcheck disable=SC2046
  bun build src/cli.ts --compile --minify --target="bun-$target" --outfile="dist/waffles-$target" $(telegram_defines)
  # A Linux distro's own bun (Arch and its derivatives) links that distro's ICU, and --compile for this
  # machine's own target reuses it: the binary then fails on Ubuntu ("libicui18n.so.78").
  if ldd "dist/waffles-$target" 2>/dev/null | grep -q libicu; then
    echo "dist/waffles-$target needs this machine's ICU, so it won't run elsewhere. Build with the official bun (https://bun.sh/install)." >&2
    exit 1
  fi
done
# Linux: the window and tray app beside the binaries, and dist/waffles-linux.json (each
# file's SHA-256), which the app checks to update itself and the node.
case "$ONLY" in all | linux)
  cp linux-app/waffles-app.py dist/waffles-app.py
  sha() { s="$(shasum -a 256 "$1" 2>/dev/null || sha256sum "$1")"; printf '%s' "${s%% *}"; }
  LNOTES=$(grep -v '^#' linux-app/release-notes.txt 2>/dev/null | sed '/^[[:space:]]*$/d' | head -3 | python3 -c 'import sys,json; print(json.dumps([l.strip() for l in sys.stdin]))')
  printf '{"version":"%s","notes":%s,"x64":{"file":"waffles-linux-x64","sha256":"%s"},"arm64":{"file":"waffles-linux-arm64","sha256":"%s"},"app":{"file":"waffles-app.py","sha256":"%s"}}\n' \
    "$(sed -n "s/^export const VERSION = '\(.*\)'.*/\1/p" src/node.ts)" "${LNOTES:-[]}" "$(sha dist/waffles-linux-x64)" "$(sha dist/waffles-linux-arm64)" "$(sha dist/waffles-app.py)" > dist/waffles-linux.json
  ;;
esac
case "$ONLY" in all | windows)
  echo "building dist/waffles-windows-x64.exe"
  # shellcheck disable=SC2046
  bun build src/cli.ts --compile --minify --target=bun-windows-x64 --outfile=dist/waffles-windows-x64.exe $(telegram_defines)
  VERSION="$(sed -n "s/^export const VERSION = '\(.*\)'.*/\1/p" src/node.ts)"
  # The build number (as the Mac's: the time, YYYYMMDDHHMM), in the setup and the manifest:
  # the tray app updates only to a higher one. Notes: up to three lines of win-app/release-notes.txt.
  export WAFFLES_BUILD="${WAFFLES_BUILD:-$(date -u +%Y%m%d%H%M)}"
  WNOTES=$(grep -v '^#' win-app/release-notes.txt 2>/dev/null | sed '/^[[:space:]]*$/d' | head -3 | python3 -c 'import sys,json; print(json.dumps([l.strip() for l in sys.stdin]))')
  SHA="$(shasum -a 256 dist/waffles-windows-x64.exe 2>/dev/null || sha256sum dist/waffles-windows-x64.exe)"
  # The tray app and the setup (node/win-app, C#): dist/win-app/, dist/waffles-windows-app.zip
  # and dist/Waffles-setup.exe. Needs the .NET SDK here, or on WAFFLES_WIN_BUILD_HOST (an ssh host
  # that has it; the sources and waffles.exe are copied there and the results back).
  APP=""
  # The app's first-run screens, inside it (win-app/Waffles.csproj).
  [ -f ../ui/dist/setup.html ] || { echo "ui/dist/setup.html is missing: build the UI first (cd ui && bun build.ts)" >&2; exit 1; }
  cp ../ui/dist/setup.html win-app/setup.html
  rm -rf dist/win-app dist/waffles-windows-app.zip dist/Waffles-setup.exe
  if command -v dotnet >/dev/null 2>&1; then
    sh win-app/build.sh >/dev/null
  elif [ -n "${WAFFLES_WIN_BUILD_HOST:-}" ]; then
    R="/tmp/waffles-win-build-$$"
    ssh "$WAFFLES_WIN_BUILD_HOST" "rm -rf $R && mkdir -p $R/node/dist"
    COPYFILE_DISABLE=1 tar --no-xattrs -cf - --exclude 'setup/bin' --exclude 'setup/obj' --exclude 'bin' --exclude 'obj' win-app | ssh "$WAFFLES_WIN_BUILD_HOST" "tar -xf - -C $R/node"
    scp -q dist/waffles-windows-x64.exe "$WAFFLES_WIN_BUILD_HOST:$R/node/dist/"
    ssh "$WAFFLES_WIN_BUILD_HOST" "cd $R/node && WAFFLES_BUILD=$WAFFLES_BUILD WAFFLES_VERSION=$VERSION sh win-app/build.sh >/dev/null && tar -cf - -C dist win-app Waffles-setup.exe" | tar -xf - -C dist
    ssh "$WAFFLES_WIN_BUILD_HOST" "rm -rf $R"
  else
    echo "skipping the Windows tray app and setup: needs the .NET SDK (or WAFFLES_WIN_BUILD_HOST)"
  fi
  if [ -f dist/win-app/WafflesApp.exe ]; then
    (cd dist/win-app && zip -qr ../waffles-windows-app.zip .)
    ASHA="$(shasum -a 256 dist/waffles-windows-app.zip 2>/dev/null || sha256sum dist/waffles-windows-app.zip)"
    APP=",\"app\":{\"file\":\"waffles-windows-app.zip\",\"sha256\":\"${ASHA%% *}\"}"
  fi
  if [ -f dist/Waffles-setup.exe ]; then
    SSHA="$(shasum -a 256 dist/Waffles-setup.exe 2>/dev/null || sha256sum dist/Waffles-setup.exe)"
    APP="$APP,\"setup\":{\"file\":\"Waffles-setup.exe\",\"sha256\":\"${SSHA%% *}\"}"
  fi
  # waffles-windows.json: what install.ps1 and the tray app's updater check.
  printf '{"version":"%s","build":%s,"notes":%s,"x64":{"file":"waffles-windows-x64.exe","sha256":"%s"}%s}\n' "$VERSION" "$WAFFLES_BUILD" "${WNOTES:-[]}" "${SHA%% *}" "$APP" > dist/waffles-windows.json
  ;;
esac
# Copy the built sidebar beside the binaries, if the UI has been built.
if [ -f ../ui/dist/sidebar.html ]; then
  mkdir -p dist/ui && cp ../ui/dist/sidebar.html dist/ui/sidebar.html
fi
ls -lh dist/waffles-darwin-* dist/waffles-linux-* dist/waffles-windows-* 2>/dev/null || true
