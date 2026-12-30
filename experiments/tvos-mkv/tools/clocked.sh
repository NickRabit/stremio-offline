#!/bin/sh
# Clips whose every frame carries its own number as white and black squares along the top edge.
# clocked.sh OUT_DIR ; FFMPEG names the binary, SECONDS_LONG the length.
set -eu
ff=${FFMPEG:-ffmpeg}; out=$1; long=${SECONDS_LONG:-180}; mkdir -p "$out"
# bits SIZE : 13 squares, the lowest bit on the left, then one that is always white and one always black.
bits() {
  k=0; f="drawbox=x=0:y=0:w=$((15 * $1)):h=$1:color=black:t=fill"
  while [ $k -lt 13 ]; do
    f="$f,drawbox=x=$((k * $1)):y=0:w=$1:h=$1:color=white:t=fill:enable='gte(mod(n\\,$((1 << (k + 1))))\\,$((1 << k)))'"
    k=$((k + 1))
  done
  echo "$f,drawbox=x=$((13 * $1)):y=0:w=$1:h=$1:color=white:t=fill"
}
q="-hide_banner -loglevel error -y"
sound="-f lavfi -i sine=440:duration=$long:sample_rate=48000"
hdr="-color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc"
$ff $q -f lavfi -i "testsrc2=s=1920x1080:r=24:d=$long" $sound -vf "noise=alls=12:allf=t,$(bits 64)" \
  -c:v h264_videotoolbox -b:v 12M -g 48 -pix_fmt yuv420p -c:a aac -ac 2 -movflags +faststart "$out/hd-aac.mp4"
$ff $q -i "$out/hd-aac.mp4" -c copy "$out/hd-aac.mkv"
$ff $q -f lavfi -i "testsrc2=s=3840x2160:r=24:d=$long" $sound -vf "noise=alls=12:allf=t,$(bits 128)" \
  -c:v hevc_videotoolbox -profile:v main10 -b:v 45M -g 48 -pix_fmt p010le -bsf:v hevc_metadata=colour_primaries=9:transfer_characteristics=16:matrix_coefficients=9 $hdr -tag:v hvc1 -c:a eac3 -b:a 640k -ac 6 -movflags +faststart "$out/uhd-eac3.mp4"
$ff $q -i "$out/uhd-eac3.mp4" -c copy "$out/uhd-eac3.mkv"
$ff $q -i "$out/uhd-eac3.mp4" -c:v copy -c:a dca -strict -2 -ac 6 "$out/uhd-dts.mkv"
$ff $q -i "$out/hd-aac.mp4" -c:v copy -c:a libopus -ac 2 "$out/hd-opus.mkv"
