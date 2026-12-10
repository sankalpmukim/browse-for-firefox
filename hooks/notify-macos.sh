#!/bin/sh
# browse-firefox hook: a macOS notification and a sound when an agent hands a tab to you.
#
# Wired up in ~/.config/browse-firefox/hooks.json for handoff.start and handoff.end. Tune it with variables in
# the hook's command, e.g. "BROWSE_HOOK_SOUND=Ping BROWSE_HOOK_SAY=1 ~/.config/browse-firefox/hooks/notify-macos.sh":
#   BROWSE_HOOK_SOUND   a name from /System/Library/Sounds (Glass, Ping, Hero, ...), a path to a sound file, or "none"
#   BROWSE_HOOK_SAY=1   also say it out loud
#
# The hand-off message is written by the agent: it is only ever passed as an argument, never spliced into code.
# With terminal-notifier installed (brew install terminal-notifier), clicking the notification opens the tab.

case "$BROWSE_EVENT" in
handoff.start) ;;
handoff.end)
  if command -v terminal-notifier >/dev/null 2>&1; then
    terminal-notifier -remove "browse-firefox-$BROWSE_TAB_ID" >/dev/null 2>&1
  fi
  exit 0
  ;;
*) exit 0 ;;
esac

title="An agent needs you in Firefox"
message="${BROWSE_HANDOFF_MESSAGE:-An agent is waiting for you. Finish the step, then click Continue.}"
subtitle="${BROWSE_ORIGIN:-}"

sound="${BROWSE_HOOK_SOUND:-Glass}"
case "$sound" in
none | off | "") sound_file="" ;;
*/*) sound_file="$sound" ;;
*) sound_file="/System/Library/Sounds/$sound.aiff" ;;
esac

tab_id="$BROWSE_TAB_ID"
case "$tab_id" in '' | *[!0-9]*) tab_id="" ;; esac

if command -v terminal-notifier >/dev/null 2>&1 && [ -n "$tab_id" ] && [ "$tab_id" != 0 ] && [ -n "$BROWSE_FIREFOX_BIN" ]; then
  # -execute runs through a shell, so it only ever gets the binary path (ours) and a number.
  terminal-notifier -title "$title" -subtitle "$subtitle" -message "$message" \
    -group "browse-firefox-$tab_id" -execute "'$BROWSE_FIREFOX_BIN' show $tab_id" >/dev/null 2>&1 &
else
  osascript - "$title" "$subtitle" "$message" >/dev/null 2>&1 <<'APPLESCRIPT' &
on run argv
  display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)
end run
APPLESCRIPT
fi

if [ -n "$sound_file" ] && [ -f "$sound_file" ]; then
  afplay "$sound_file" >/dev/null 2>&1
fi
if [ "$BROWSE_HOOK_SAY" = 1 ]; then
  say "An agent needs you in Firefox" >/dev/null 2>&1
fi
wait
exit 0
