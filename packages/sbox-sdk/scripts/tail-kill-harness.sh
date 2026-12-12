#!/bin/sh
# Runs one tail-streaming kill scenario against the scripts that
# buildTailLaunch/buildTailKill generated for a run dir. Used by
# tail-exec.test.ts on the host /bin/sh and, when Docker is available, inside
# alpine:3 (busybox ash) and debian:bookworm-slim (dash) containers.
#
# Usage: tail-kill-harness.sh <launch.sh> <kill.sh|none> <dir> [delay] [load]
#   <delay>  seconds to wait between launch and kill (default 0.5)
#   <load>   number of CPU burners to run while the scenario plays (default 0)
#
# Prints markers for the caller to assert on, then the out/err files:
#   RC:<n|gone>   recorded exit status ("gone" = wrapper died without one)
#   SIG:<name|>   signal the kill script recorded
#   ESC:<0|1>     the kill script escalated to SIGKILL after its grace period
#   W:<ticks>     100 ms grace ticks the kill script waited (from the script)
#   OUT<< ... >>OUT   everything the command wrote to stdout
set -u

launch=$1
kill=$2
d=$3
delay=${4:-0.5}
load=${5:-0}

burners=""
i=0
while [ "$i" -lt "$load" ]; do
  sh -c 'while :; do :; done' &
  burners="$burners $!"
  i=$((i + 1))
done

sh "$launch" || {
  echo LAUNCH_FAIL
  exit 2
}
sleep "$delay"
if [ "$kill" != "none" ]; then
  sh "$kill"
fi

# Wait for the wrapper to record an exit status, or to die without one
# (up to ~20s). A dead wrapper with no rc is the streamer's "gone" state;
# it then reports 128+<the signal in sig> as the outcome.
i=0
while [ ! -f "$d/rc" ] && [ "$i" -lt 200 ]; do
  p=$(cat "$d/pid" 2>/dev/null)
  case "$p" in
    "" | 0) ;;
    *) kill -0 "$p" 2>/dev/null || break ;;
  esac
  sleep 0.1
  i=$((i + 1))
done

for b in $burners; do
  kill -9 "$b" 2>/dev/null
done

if [ -f "$d/rc" ]; then
  echo "RC:$(cat "$d/rc")"
else
  echo "RC:gone"
fi
echo "SIG:$(cat "$d/sig" 2>/dev/null)"
if [ -f "$d/esc" ]; then
  echo "ESC:1"
else
  echo "ESC:0"
fi
echo "OUT<<"
cat "$d/out" 2>/dev/null
echo ">>OUT"
