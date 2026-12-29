#!/bin/sh
# Builds the FFmpeg of the Docker image. Run by the Dockerfile, which names the version and its checksum:
#
#   FFMPEG_VERSION=... FFMPEG_SHA256=... sh build-image-ffmpeg.sh <directory>
#
# Unlike the desktop builds this one has x264, so it is GPL. It is linked with Ubuntu's libraries:
# x264, VAAPI and the rest keep getting security fixes from Ubuntu.
set -eu

out="$1"
curl -sSfL --retry 3 -o ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz"
echo "$FFMPEG_SHA256  ffmpeg.tar.xz" | sha256sum -c -
tar xf ffmpeg.tar.xz
cd "ffmpeg-$FFMPEG_VERSION"

# Nothing is picked up by chance, so both architectures have the same parts. libdav1d decodes AV1,
# which FFmpeg itself only does on a GPU; libzvbi reads teletext subtitles of recorded broadcasts.
# NVENC needs only headers here, its driver comes from the host. lavfi stays: the server tries
# its encoders on a generated picture.
set -- --prefix=/usr --toolchain=hardened --disable-autodetect --enable-gpl \
  --enable-libx264 --enable-libdav1d --enable-vaapi --enable-libdrm --enable-ffnvcodec --enable-nvenc --enable-gnutls --enable-libxml2 --enable-libzvbi \
  --enable-zlib --enable-iconv --enable-pthreads \
  --disable-devices --enable-indev=lavfi --disable-doc --disable-ffplay --disable-debug
./configure "$@" || { tail -n 60 ffbuild/config.log >&2; exit 1; }
for part in H264_VAAPI_ENCODER H264_NVENC_ENCODER LIBX264_ENCODER AAC_ENCODER LIBDAV1D_DECODER LIBZVBI_TELETEXT_DECODER SCALE_VAAPI_FILTER DASH_DEMUXER HTTPS_PROTOCOL; do
  grep -qx "#define CONFIG_$part 1" config_components.h || { echo "build-image-ffmpeg: $part is missing" >&2; exit 1; }
done
make -j"$(nproc)" >/dev/null

# A seek in HLS made of fMP4 pieces, with the sound in a playlist of its own: older versions wrote
# nothing. The picture has to start with the piece the seek lands in, beside its sound.
mkdir /tmp/seek
(
  PATH="$PWD:$PATH"
  cd /tmp/seek
  ffmpeg -v error -f lavfi -i testsrc2=s=160x90:r=25:d=24 -f lavfi -i sine=d=24 -map 0:v -map 1:a \
    -c:v libx264 -preset ultrafast -g 50 -c:a aac -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_type fmp4 \
    -hls_fmp4_init_filename init-%v.mp4 -var_stream_map "v:0,agroup:a a:0,agroup:a" -master_pl_name master.m3u8 \
    -hls_segment_filename piece-%v-%03d.m4s list-%v.m3u8
  ffmpeg -v fatal -noaccurate_seek -ss 13 -i master.m3u8 -map 0:v -map 0:a -avoid_negative_ts make_zero -c copy sought.mp4
  ffprobe -v error -show_entries stream=codec_type,start_time,duration -of csv=p=0 sought.mp4 | tee found.txt
  awk -F, '$2 < 0.5 && $3 > 11 && $3 < 13 { good[$1] } END { exit !("video" in good && "audio" in good) }' found.txt \
    || { echo "build-image-ffmpeg: a seek in HLS does not work" >&2; exit 1; }
)

doc="$out/share/doc/ffmpeg"
mkdir -p "$out/bin" "$doc"
install -s -m 755 ffmpeg ffprobe "$out/bin/"
cp COPYING.GPLv2 LICENSE.md "$doc/"
# The same notices as in the desktop builds: BSD-licensed files ask for theirs, LICENSE.md for the IJG's.
{
  echo "Notices for parts of FFmpeg $FFMPEG_VERSION under other licences than the GPL and LGPL."
  echo
  echo "This software is based in part on the work of the Independent JPEG Group."
  grep -rlE "Redistributions in binary form" libavcodec libavfilter libavformat libavutil libswresample libswscale fftools \
    --include='*.[chS]' --include='*.asm' | sort | while read -r file; do
    echo
    echo "== $file =="
    awk '/\/\*/{inside=1} inside{print} /\*\//{if(inside) exit}' "$file"
  done
} > "$doc/THIRD-PARTY-NOTICES.txt"
{
  echo "FFmpeg $FFMPEG_VERSION, licensed GPL-2.0-or-later as built here, linked with Ubuntu's own libraries."
  echo "Source: https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz (sha256 $FFMPEG_SHA256),"
  echo "unchanged; the same archive is attached to every release of Stremio Offline."
  echo "Built by scripts/build-image-ffmpeg.sh in https://github.com/NickRabit/stremio-offline"
  echo "FFmpeg: ./configure $*"
} > "$doc/BUILDINFO.txt"
