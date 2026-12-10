// Events the extension reports to the local relay (the native-messaging host), which runs the user's hooks
// (~/.config/browse-firefox/hooks.json) for them. Nothing leaves the machine.

let sink = null;

export function setEventSink(fn) {
  sink = fn;
}

export function emit(event, data = {}) {
  try {
    sink?.({ type: "event", event, data: { ...data, at: new Date().toISOString() } });
  } catch {}
}
