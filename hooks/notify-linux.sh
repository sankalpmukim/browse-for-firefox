#!/bin/sh
# browse-firefox hook: a desktop notification and a sound when an agent hands a tab to you (Linux).
#   BROWSE_HOOK_SOUND   path to a sound file, or "none" (default: the freedesktop "complete" sound if present)
# The hand-off message is written by the agent: it is only ever passed as an argument, never spliced into code.

[ "$BROWSE_EVENT" = handoff.start ] || exit 0

message="${BROWSE_HANDOFF_MESSAGE:-An agent is waiting for you. Finish the step, then click Continue.}"
if command -v notify-send >/dev/null 2>&1; then
  notify-send --app-name=browse-firefox --urgency=critical -- "An agent needs you in Firefox" "$message ${BROWSE_ORIGIN:+($BROWSE_ORIGIN)}"
fi

sound="${BROWSE_HOOK_SOUND:-/usr/share/sounds/freedesktop/stereo/complete.oga}"
if [ "$sound" != none ] && [ -f "$sound" ]; then
  if command -v paplay >/dev/null 2>&1; then paplay "$sound"
  elif command -v aplay >/dev/null 2>&1; then aplay -q "$sound"
  fi
fi
exit 0
