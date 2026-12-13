#!/usr/bin/env bash
# Build the macOS DMG window background (`just dmg-background`).
#
# Layers, bottom to top:
#   1. src-tauri/dmg/scene.png   painted dusk ranch scene (Z-Image Turbo via
#                                ComfyUI; prompt in scene.prompt.txt,
#                                seed 22: `COMFY=http://<host>:8188 python3
#                                scripts/comfy-generate.py OUT
#                                22:src-tauri/dmg/scene.prompt.txt`)
#   2. src-tauri/dmg/overlay.svg ground shade, lasso arrow, caption
#   3. Buck (src/assets/buck/buck-pointing.png), bottom-left
#
# The scene is zoomed and cropped so its corral lands under the Applications
# drop spot. Layout matches bundle.macOS.dmg in tauri.conf.json: 660x400
# window, app icon at (180,170), Applications at (480,170).
#
# Writes background.png (660x400), background@2x.png (1320x800) and a
# combined HiDPI background.tiff (the one Tauri uses).
#
# Requires rsvg-convert (librsvg) and ImageMagick 7 (`magick`); tiffutil is
# macOS-only, so the .tiff can only be built there. Because tauri.conf.json
# ships that .tiff, a stale one on a non-macOS host is an error rather than a
# silently-successful run. Bash-3.2-safe.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

for tool in rsvg-convert magick; do
  command -v "$tool" >/dev/null || { echo "error: $tool is required" >&2; exit 1; }
done

out=src-tauri/dmg
buck=src/assets/buck/buck-pointing.png
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Scene crop at 2x: zoom the 1536x928 render 115%, then take the 1320x800
# window whose corral sits under (480,170)*2 and whose bottom edge is the
# render's bottom edge.
# -modulate mutes the painting (brightness 95%, saturation 60%) so the app
# icon, not the sunset, is what the eye lands on.
magick "$out/scene.png" -resize 115% -gravity southwest -crop 1320x800+256+0 +repage \
  -modulate 95,60 "$tmp/scene.png"

rsvg-convert -w 1320 -h 800 "$out/overlay.svg" -o "$tmp/overlay.png"

magick "$tmp/scene.png" "$tmp/overlay.png" -gravity northwest -compose over -composite \
  \( "$buck" -trim +repage -resize x224 \
     \( +clone -background black -shadow 60x6+0+4 \) +swap \
     -background none -layers merge +repage \) \
  -geometry +36+444 -compose over -composite \
  -alpha off -depth 8 -colorspace sRGB -strip \
  -define png:exclude-chunks=date,time "$out/background@2x.png"

magick "$out/background@2x.png" -resize 660x400 -strip \
  -define png:exclude-chunks=date,time "$out/background.png"

if command -v tiffutil >/dev/null; then
  tiffutil -cathidpicheck "$out/background.png" "$out/background@2x.png" \
    -out "$out/background.tiff" >/dev/null 2>&1
  echo "wrote $out/background{.png,@2x.png,.tiff}"
else
  # tauri.conf.json points the DMG at background.tiff, so a stale one here is
  # the file that actually ships. Fail rather than report success.
  echo "note: background.tiff not rebuilt (tiffutil is macOS-only)" >&2
  if [ -f "$out/background.tiff" ]; then
    echo "error: $out/background.tiff is stale and can't be rebuilt here;" >&2
    echo "       re-run this script on macOS." >&2
    exit 1
  fi
  echo "wrote $out/background{.png,@2x.png}"
fi
