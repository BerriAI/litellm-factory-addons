// Decides which bots hear a message. Who is listening is a fact the server knows; whether the message is a request
// and what to do about it is left to the bot that hears it.
//
//   listeners: [{name, thread, live, since}] for the message's channel, and for its thread if it is in one
//   owner: the bot that first posted in the message's thread, if any
const named = (text, name) => new RegExp(`(^|[^\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "iu").test(text)

export const route = ({ text, listeners, owner }) => {
  const names = [...new Set(listeners.map((listener) => listener.name))]
  if (names.length === 0) return { to: [], reason: "", others: [] }
  const running = [...new Set(listeners.filter((listener) => listener.live).map((listener) => listener.name))]
  // Bots that are not running still get their messages when they come back, but do not count as present.
  const present = running.length > 0 ? running : names
  const result = (to, reason) => ({ to, reason, others: present })
  const called = names.filter((name) => named(text, name))
  if (called.length > 0) return result(called, "named")
  if (owner && names.includes(owner)) return result([owner], "thread")
  const pinned = [...new Set(listeners.filter((listener) => listener.thread).map((listener) => listener.name))]
  if (pinned.length > 0) return result(pinned, "thread")
  if (present.length === 1) return result(present, "only")
  // Several bots and nobody named: the one that has listened longest is asked to offer the choice, once.
  const first = listeners.filter((listener) => present.includes(listener.name)).sort((a, b) => a.since - b.since)[0]
  return result([first.name], "hint")
}
