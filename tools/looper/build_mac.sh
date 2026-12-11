#!/usr/bin/env bash
# Build tools/looper/dist/Projection5000-Looper-mac-arm64.dmg or -intel.dmg, after the CPU this runs on (the
# macOS twin of build.ps1): the app packaged with @electron/packager, ad hoc signed, smoke-tested, then the DMG.
# Usage (from any directory):  bash tools/looper/build_mac.sh        the build for this CPU
#                              bash tools/looper/build_mac.sh old    on an Intel Mac: -mac-intel-old.dmg
# Apple Silicon gets Electron 45.6.1. Intel gets 26.6.10, for the old Macs (macOS 10.13) that no newer Electron
# runs on. "old" is the same app once more with Electron 19.1.9, the last that runs on macOS 10.11 and 10.12.
# The packager downloads that Electron itself and checks it against Electron's published sha256.
# The app is not notarized: the downloads page (/looper) gives the first-open steps.
set -euo pipefail
cd "$(dirname "$0")"

name="Projection5000 Looper"
case "${1:-}:$(uname -m)" in
    :arm64) arch=arm64; cpu=arm64; electron=45.6.1 ;;
    old:arm64) echo "the old build is for Intel Macs: run it on one" >&2; exit 1 ;;
    old:*) arch=intel-old; cpu=x64; electron=19.1.9 ;;
    :*) arch=intel; cpu=x64; electron=26.6.10 ;;
    *) echo "usage: build_mac.sh [old]" >&2; exit 1 ;;
esac
app="dist/$name-darwin-$cpu/$name.app"
dmg="dist/Projection5000-Looper-mac-$arch.dmg"

[ -d node_modules ] || npm ci
npm test
rm -rf dist  # an earlier build's app must not end up in this disk image

# The panel's fonts are the console's: copied in for the build, never committed twice. Their licence (SIL OFL
# 1.1) lets them ship only with its text and their copyright notice, which the two OFL files hold.
mkdir -p fonts
for file in Silkscreen-Regular.woff2 Silkscreen-Bold.woff2 SpaceGrotesk-Variable.woff2 OFL-Silkscreen.txt OFL-SpaceGrotesk.txt; do
    cp "../../cloud/public/fonts/$file" fonts/
done

# The app icon: icon.png (the flasher's 256 px render) resized by sips into an iconset, then iconutil.
iconset=dist/icon.iconset
mkdir -p "$iconset"
for size in 16 32 64 128 256; do
    sips -z $size $size icon.png --out "$iconset/icon_${size}x${size}.png" >/dev/null
done
cp "$iconset/icon_32x32.png" "$iconset/icon_16x16@2x.png"
cp "$iconset/icon_64x64.png" "$iconset/icon_32x32@2x.png"
cp "$iconset/icon_256x256.png" "$iconset/icon_128x128@2x.png"
rm "$iconset/icon_64x64.png"  # not an iconset size on its own
iconutil -c icns "$iconset" -o dist/icon.icns

npm run pack -- --platform=darwin "--arch=$cpu" "--electron-version=$electron" --icon=dist/icon.icns \
    --app-bundle-id=com.mattbrown.projection5000.looper
[ -d "$app" ] || { echo "packaging produced no .app" >&2; exit 1; }
# Electron's licence and Chromium's notices come out next to the .app, and the disk image holds the .app alone:
# they go inside it, before the signature seals it.
cp "dist/$name-darwin-$cpu/LICENSE" "dist/$name-darwin-$cpu/LICENSES.chromium.html" "$app/Contents/Resources/"

# Ad hoc signature over the finished bundle (Apple Silicon refuses unsigned code, and Electron for Intel
# comes unsigned).
codesign --force --deep --sign - "$app"
codesign --verify --deep --strict "$app"
# OS X 10.11.0 to 10.11.3 read only the first code directory and the SHA-1 hashes of the resources; 10.11.4 is
# the first to read a second directory. For code built for 10.11.0, codesign puts a SHA-1 directory first and
# the SHA-256 one beside it (Apple TN3126). A codesign that stops doing so must fail this build, not the old
# Macs.
if [ "$arch" = intel-old ]; then
    shown="$(codesign -dvvv "$app" 2>&1)" || true
    case "$shown" in
        *"Hash choices=sha1,sha256"*) ;;
        *) printf '%s\n' "$shown" 'codesign shows no "Hash choices=sha1,sha256": no SHA-1 code directory' >&2; exit 1 ;;
    esac
fi

# Smoke test before anything is released: the built app plays its bundled clip twice, its kiosk window reports
# simple full screen, and it exits 0.
"$app/Contents/MacOS/$name" --smoke || { echo "app --smoke failed" >&2; exit 1; }
echo "OK: $app --smoke exited 0"

# The DMG: the .app plus an Applications link, compressed. HFS+ by name: the Intel images must open on macOS
# 10.13 and 10.11, and a new macOS left to choose may make an APFS image, which an old Mac may refuse.
dmgroot=dist/dmg
mkdir -p "$dmgroot"
cp -R "$app" "$dmgroot/"
ln -s /Applications "$dmgroot/Applications"
for attempt in 1 2 3; do  # "Resource busy" happens now and then on busy machines (CI runners): try again
    if hdiutil create -volname "$name" -srcfolder "$dmgroot" -ov -fs HFS+ -format UDZO "$dmg" >/dev/null; then break; fi
    [ "$attempt" -lt 3 ] || { echo "hdiutil create failed three times" >&2; exit 1; }
    echo "hdiutil create failed (attempt $attempt), retrying ..." >&2
    sleep 10
done
echo "OK: $dmg ($(du -h "$dmg" | cut -f1)), sha256 $(shasum -a 256 "$dmg" | cut -d' ' -f1)"
