#!/usr/bin/env bash
# Regenerate Corral's app icons from Buck's artwork (or `just icons`).
#
# The macOS app icon has to be an opaque, full-bleed square. macOS 26 "Tahoe"
# composites any icon with transparency (an unreduced silhouette, or a
# pre-Tahoe squircle with transparent corners) onto its own light glass tile,
# which is what made Buck float inside a white-ish cube. An edge-to-edge,
# opaque canvas is masked into the system squircle instead, and older macOS
# simply shows the square tile.
#
# Requires ImageMagick 7 (`magick`) and the Tauri CLI via pnpm.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

command -v magick >/dev/null || { echo "error: ImageMagick 7 (magick) is required" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Composition: warm brand-red -> near-black vertical gradient, a soft glow
# behind Buck, and the head-and-shoulders portrait centered with a little air
# above the hat. Keep the canvas fully opaque (no -background none anywhere).
magick -size 1024x1024 gradient:'#b84234'-'#1a0c08' \
  \( -size 1024x1024 radial-gradient:'rgba(255,150,120,0.30)'-'rgba(255,150,120,0)' -blur 0x40 \) \
  -compose over -composite \
  \( src/assets/buck/buck-head-threeq-front.png -resize x930 \) \
  -gravity center -compose over -composite \
  -alpha off -depth 8 -colorspace sRGB -strip \
  src-tauri/icons/icon-source.png

# Generate the desktop icon set (and the Windows tile logos, unused for now)
# in a temp dir so no android/ios trees land in the repo.
pnpm tauri icon src-tauri/icons/icon-source.png -o "$tmp"

for f in 32x32.png 64x64.png 128x128.png 128x128@2x.png icon.png icon.icns icon.ico \
  Square107x107Logo.png Square142x142Logo.png Square150x150Logo.png \
  Square284x284Logo.png Square30x30Logo.png Square310x310Logo.png \
  Square44x44Logo.png Square71x71Logo.png Square89x89Logo.png StoreLogo.png; do
  cp "$tmp/$f" "src-tauri/icons/$f"
done

echo "Regenerated src-tauri/icons"
