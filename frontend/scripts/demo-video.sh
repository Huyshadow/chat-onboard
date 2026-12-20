#!/usr/bin/env bash
# pnpm demo:video: records the product demo video (tests/e2e/reaction/live-demo-video.spec.ts) on the live stack, the desktop app and the
# browser side by side, to ~/Downloads/Product_Demo_PC_Web.mov (DEMO_VIDEO=<path> elsewhere, DEMO_VIDEO=0 records nothing), then makes a
# 1080p .mp4 next to it with avconvert. The terminal needs the Screen Recording permission (System Settings → Privacy & Security).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app=$(cd "$here/.." && pwd)
cd "$app" || exit 1
export DEMO_VIDEO=${DEMO_VIDEO:-$HOME/Downloads/Product_Demo_PC_Web.mov}
rm -f "$DEMO_VIDEO"
pnpm assets:lottie && bash scripts/test-live.sh up && bash scripts/test-live.sh ui tests/e2e/reaction/live-demo-video.spec.ts
rc=$?
if [[ $DEMO_VIDEO != 0 && -s $DEMO_VIDEO ]]; then
  mp4=${DEMO_VIDEO%.*}.mp4
  rm -f "$mp4"
  avconvert --source "$DEMO_VIDEO" --preset Preset1920x1080 --output "$mp4" --replace >/dev/null && echo "demo:video: $DEMO_VIDEO and $mp4"
fi
exit "$rc"
