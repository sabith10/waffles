#!/bin/sh
# Build the Windows pieces into node/dist/. Needs the .NET SDK (any OS:
# EnableWindowsTargeting), not Windows.
#   dist/win-app/            WafflesApp.exe (the tray app), its WebView2 assemblies and
#                            runtimes/win-x64/native/WebView2Loader.dll: what goes beside waffles.exe
#   dist/Waffles-setup.exe   the installer people download: the above plus waffles.exe inside
#                            (only when dist/waffles-windows-x64.exe has been built: sh build.sh windows)
set -eu
cd "$(dirname "$0")"
# WAFFLES_VERSION: set by node/build.sh when only this folder was copied to a build host.
VERSION="${WAFFLES_VERSION:-$(sed -n "s/^export const VERSION = '\(.*\)'.*/\1/p" ../src/node.ts)}"
[ -n "$VERSION" ] || { echo "no version: ../src/node.ts is not here and WAFFLES_VERSION is not set" >&2; exit 1; }
rm -rf ../dist/win-app
dotnet build Waffles.csproj -c Release -nologo -v quiet -o ../dist/win-app -p:Version="$VERSION" -p:InformationalVersion="${WAFFLES_BUILD:-0}"
rm -f ../dist/win-app/*.pdb
if [ -f ../dist/waffles-windows-x64.exe ]; then
  # The setup's payload: exactly what install.ps1 puts in %USERPROFILE%\.waffles\bin.
  python3 - <<'PY'
import os, zipfile
z = zipfile.ZipFile('setup/payload.zip', 'w', zipfile.ZIP_DEFLATED)
z.write('../dist/waffles-windows-x64.exe', 'waffles.exe')
for root, _, files in os.walk('../dist/win-app'):
    for f in files:
        p = os.path.join(root, f)
        z.write(p, os.path.relpath(p, '../dist/win-app').replace(os.sep, '/'))
z.close()
PY
  rm -rf setup/bin setup/obj
  dotnet build setup/WafflesSetup.csproj -c Release -nologo -v quiet -o setup/out -p:Version="$VERSION" -p:InformationalVersion="${WAFFLES_BUILD:-0}"
  cp setup/out/Waffles-setup.exe ../dist/Waffles-setup.exe
  rm -rf setup/out setup/bin setup/obj setup/payload.zip
fi
ls -la ../dist/win-app ../dist/Waffles-setup.exe 2>/dev/null || true
