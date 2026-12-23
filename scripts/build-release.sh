#!/bin/bash
# Build both installers into $1, then open each one and check that the app INSIDE
# is this version and the right chip. Any failure stops with no installers left.
#   bash scripts/build-release.sh /path/to/empty-or-new-folder
set -euo pipefail
cd "$(dirname "$0")/.."
out="$1"; ver=$(node -p "require('./package.json').version")
mkdir -p "$out"; rm -f "$out"/HopeBillingAssistant-*.dmg
work=$(mktemp -d "$out/build.XXXXXX")
# The two apps can be built together; the .dmg step can't (both mount a volume of
# the same name, and one then fails or picks up the other's files).
npx electron-builder --mac dir --arm64 --publish never -c.directories.output="$work/arm" > "$work/arm.log" 2>&1 & a=$!
npx electron-builder --mac dir --x64 --publish never -c.directories.output="$work/x64" > "$work/x64.log" 2>&1 & b=$!
wait $a || { tail -5 "$work/arm.log"; exit 1; }
wait $b || { tail -5 "$work/x64.log"; exit 1; }
pack() { # app folder, chip flag, expected arch, file name
  npx electron-builder --mac dmg "$2" --publish never --prepackaged "$1/Hope Billing Assistant.app" -c.directories.output="$work/dmg$2" > "$work/dmg$2.log" 2>&1 || { tail -5 "$work/dmg$2.log"; exit 1; }
  local file="$work/dmg$2/HopeBillingAssistant-Installer.dmg" mnt; mnt=$(mktemp -d "$work/mnt.XXXXXX")
  hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mnt" "$file"
  local app="$mnt/Hope Billing Assistant.app" got arch ok=1
  got=$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist"); arch=$(lipo -archs "$app/Contents/MacOS/Hope Billing Assistant")
  codesign --verify --deep "$app" || ok=0
  hdiutil detach -quiet "$mnt"
  [ "$got" = "$ver" ] && [ "$arch" = "$3" ] && [ $ok = 1 ] || { echo "WRONG INSTALLER $4: version $got ($arch), wanted $ver ($3)"; exit 1; }
  mv "$file" "$out/$4"; echo "$4: $got $arch, signature ok"
}
pack "$work/arm/mac-arm64" --arm64 arm64 HopeBillingAssistant-Installer.dmg
pack "$work/x64/mac" --x64 x86_64 HopeBillingAssistant-Intel-Installer.dmg
