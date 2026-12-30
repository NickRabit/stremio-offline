#!/bin/sh
# The timing series: every route five starts and twenty moves, the order turned round in the second half.
# series.sh OUT.jsonl ; ATV_SERVER and ATV_COOKIES as for bench.
set -u
bin=$(dirname "$0")/../.build/release/bench; out=$1; : > "$out"
one() { BENCH_OUT=$out perl -e 'alarm shift; exec @ARGV' "${5:-70}" "$bin" "$1" "$2" "$3" "$4" "${6:-0}" 2>&1 | grep -v '^\[' | tail -3; }
one usual Clocked/hd-aac.mp4 3 4; one usual Clocked/hd-aac.mkv 3 4; one candidate Clocked/hd-aac.mkv 3 4
one usual Clocked/uhd-eac3.mkv 3 4; one candidate Clocked/uhd-eac3.mkv 3 4
one usual Clocked/uhd-dts.mkv 3 4; one candidate Clocked/uhd-dts.mkv 3 4
one candidate Clocked/uhd-dts.mkv 2 4; one usual Clocked/uhd-dts.mkv 2 4
one candidate Clocked/uhd-eac3.mkv 2 4; one usual Clocked/uhd-eac3.mkv 2 4
one candidate Clocked/hd-aac.mkv 2 4; one usual Clocked/hd-aac.mkv 2 4; one usual Clocked/hd-aac.mp4 2 4
# One minute of watching each, for the load of the server and lost frames.
one usual Clocked/hd-aac.mkv 1 0 100 60; one candidate Clocked/hd-aac.mkv 1 0 100 60
one candidate Clocked/uhd-dts.mkv 1 0 100 60; one usual Clocked/uhd-dts.mkv 1 0 100 60
one usual Clocked/uhd-eac3.mkv 1 0 100 60; one candidate Clocked/uhd-eac3.mkv 1 0 100 60
echo done
