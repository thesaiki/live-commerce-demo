#!/usr/bin/env bash
# Push a synthetic portrait 720x1280 30fps test stream (testsrc2 + 1 kHz tone) to OME over SRT or RTMP,
# with a burned-in wall clock (drawtext).
# Usage: push-test-stream.sh <host> [srt|rtmp] [portrait|landscape]
# Third arg 'landscape' pushes 1280x720 instead (regression check for OBS/SRT sources).
#
# Some ffmpeg builds (e.g. Homebrew's default) lack drawtext and/or SRT. When the local
# ffmpeg cannot do what is needed, the script falls back to a containerised ffmpeg
# (override the image with FFMPEG_IMAGE). Set FFMPEG_DOCKER=1 to force the container.
set -euo pipefail

HOST="${1:?usage: push-test-stream.sh <host> [srt|rtmp] [portrait|landscape]}"
PROTO="${2:-srt}"
ORIENT="${3:-portrait}"
case "$ORIENT" in
  portrait)  SIZE=720x1280; FS=72 ;;
  landscape) SIZE=1280x720; FS=64 ;;
  *) echo "unknown orientation: $ORIENT" >&2; exit 2 ;;
esac
FFMPEG_IMAGE="${FFMPEG_IMAGE:-lscr.io/linuxserver/ffmpeg:9.0.2-cli-ls89}"

case "$PROTO" in
  srt)  MUX=mpegts; NEED_PROTO=srt ;;
  rtmp) MUX=flv;    NEED_PROTO=rtmp ;;
  *) echo "unknown protocol: $PROTO" >&2; exit 2 ;;
esac

local_ok() {
  command -v ffmpeg >/dev/null 2>&1 || return 1
  ffmpeg -hide_banner -filters 2>/dev/null | grep -q ' drawtext ' || return 1
  ffmpeg -hide_banner -protocols 2>&1 | grep -qx "  $NEED_PROTO" || return 1
}

if [ "${FFMPEG_DOCKER:-0}" != "1" ] && local_ok; then
  RUN=(ffmpeg)
  for f in "/System/Library/Fonts/Supplemental/Courier New Bold.ttf" \
           /usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf; do
    [ -f "$f" ] && FONT="$f" && break
  done
else
  echo "note: local ffmpeg lacks drawtext/$NEED_PROTO; using container $FFMPEG_IMAGE" >&2
  RUN=(docker run --rm -i --entrypoint ffmpeg "$FFMPEG_IMAGE")
  FONT=/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf
  # Inside Docker Desktop, the host's localhost is host.docker.internal.
  case "$HOST" in localhost|127.0.0.1) HOST=host.docker.internal ;; esac
fi

VF="testsrc2=size=${SIZE}:rate=30,drawtext=fontfile=${FONT}:text='%{localtime\\:%T}':x=40:y=40:fontsize=${FS}:fontcolor=white:box=1:boxcolor=black@0.6"

case "$PROTO" in
  srt)  URL="srt://${HOST}:9999?streamid=default%2Fapp%2Fstream&latency=200000" ;;
  rtmp) URL="rtmp://${HOST}:1935/app/stream" ;;
esac

exec "${RUN[@]}" -hide_banner -loglevel warning -re \
  -f lavfi -i "$VF" \
  -f lavfi -i "sine=frequency=1000:sample_rate=48000" \
  -c:v libx264 -preset veryfast -tune zerolatency -g 30 -keyint_min 30 -sc_threshold 0 \
  -b:v 3M -pix_fmt yuv420p -c:a aac -b:a 128k -ar 48000 \
  -f "$MUX" "$URL"
