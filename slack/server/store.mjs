// What the server remembers: bots, what each listens to, who owns which thread, and events waiting to be picked up.
import { DatabaseSync } from "node:sqlite"

export const open = (file) => {
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS personas (key TEXT PRIMARY KEY, name TEXT NOT NULL, session TEXT NOT NULL, seen INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS listens (persona TEXT NOT NULL, channel TEXT NOT NULL, thread TEXT NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (persona, channel, thread));
    CREATE TABLE IF NOT EXISTS threads (channel TEXT NOT NULL, thread TEXT NOT NULL, persona TEXT NOT NULL, PRIMARY KEY (channel, thread));
    CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, persona TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS channels (name TEXT PRIMARY KEY, id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS seen (channel TEXT NOT NULL, ts TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (channel, ts));
    CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, channel TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS working (channel TEXT NOT NULL, thread TEXT NOT NULL, persona TEXT NOT NULL, name TEXT NOT NULL, session TEXT NOT NULL, text TEXT NOT NULL, set_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (channel, thread, persona));
  `)
  const now = () => Math.floor(Date.now() / 1000)
  const key = (name) => name.toLowerCase()
  const get = (sql, ...values) => db.prepare(sql).get(...values)
  const all = (sql, ...values) => db.prepare(sql).all(...values)
  const run = (sql, ...values) => db.prepare(sql).run(...values)
  return {
    // A name belongs to the session that claimed it while that session keeps polling.
    claim: (name, session, lease) => {
      const held = get("SELECT session, seen FROM personas WHERE key = ?", key(name))
      if (held && held.session !== session && now() - held.seen < lease * 10)
        throw new Error(`The name ${name} is in use by another running session. Pick another name.`)
      run("INSERT INTO personas (key, name, session, seen) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET name = excluded.name, session = excluded.session, seen = excluded.seen", key(name), name, session, now())
    },
    release: (name) => {
      run("DELETE FROM listens WHERE persona = ?", key(name))
      run("DELETE FROM events WHERE persona = ?", key(name))
      run("DELETE FROM personas WHERE key = ?", key(name))
    },
    listen: (name, channel, thread) => run("INSERT OR IGNORE INTO listens (persona, channel, thread, since) VALUES (?, ?, ?, ?)", key(name), channel, thread, now()),
    unlisten: (name, channel, thread) => run("DELETE FROM listens WHERE persona = ? AND channel = ? AND thread = ?", key(name), channel, thread),
    listening: (name) => all("SELECT channel, thread FROM listens WHERE persona = ? ORDER BY since", key(name)),
    listeners: (channel, thread, lease) =>
      all(
        "SELECT p.name AS name, l.thread AS thread, l.since AS since, p.seen AS seen FROM listens l JOIN personas p ON p.key = l.persona WHERE l.channel = ? AND (l.thread = '' OR l.thread = ?)",
        channel,
        thread,
      ).map((row) => ({ name: row.name, thread: row.thread, since: row.since, live: now() - row.seen < lease })),
    personas: (lease) => all("SELECT name, seen FROM personas ORDER BY name").map((row) => ({ name: row.name, live: now() - row.seen < lease })),
    own: (channel, thread, name) => run("INSERT OR IGNORE INTO threads (channel, thread, persona) VALUES (?, ?, ?)", channel, thread, name),
    owner: (channel, thread) => get("SELECT persona FROM threads WHERE channel = ? AND thread = ?", channel, thread)?.persona,
    // False when this message was already handled: Slack redelivers events that were not acknowledged in time.
    first: (channel, ts) => run("INSERT OR IGNORE INTO seen (channel, ts, at) VALUES (?, ?, ?)", channel, ts, now()).changes === 1,
    queue: (name, payload) => run("INSERT INTO events (persona, payload, at) VALUES (?, ?, ?)", key(name), JSON.stringify(payload), now()),
    events: (name, cursor) =>
      all("SELECT id, payload FROM events WHERE persona = ? AND id > ? ORDER BY id LIMIT 50", key(name), cursor).map((row) => ({ id: row.id, payload: JSON.parse(row.payload) })),
    cursor: () => get("SELECT COALESCE(MAX(id), 0) AS id FROM events").id,
    // Whether any bot listens to a whole channel ("im" for direct messages), not just to a thread in it.
    heard: (channel) => Boolean(get("SELECT 1 AS yes FROM listens WHERE channel = ? AND thread = '' LIMIT 1", channel)),
    // Files posted in messages that some bot heard.
    file: (id, channel) => run("INSERT INTO files (id, channel, at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at", id, channel, now()),
    fileSeen: (id) => Boolean(get("SELECT 1 AS yes FROM files WHERE id = ?", id)),
    // Working statuses bots show in threads, newest first, each with the session that holds its persona now.
    work: (channel, thread, name, session, text, seconds) =>
      run("INSERT OR REPLACE INTO working (channel, thread, persona, name, session, text, set_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", channel, thread, key(name), name, session, text, now(), now() + seconds),
    unwork: (channel, thread, name) => run("DELETE FROM working WHERE channel = ? AND thread = ? AND persona = ?", channel, thread, key(name)).changes > 0,
    working: (where = {}) =>
      all(
        `SELECT w.channel, w.thread, w.name, w.session, w.text, w.set_at, w.expires_at, p.session AS holder, p.seen AS seen FROM working w LEFT JOIN personas p ON p.key = w.persona
         WHERE (? IS NULL OR (w.channel = ? AND w.thread = ?)) AND (? IS NULL OR w.persona = ?) ORDER BY w.set_at DESC, w.rowid DESC`,
        where.channel ?? null, where.channel ?? null, where.thread ?? null, where.persona === undefined ? null : key(where.persona), where.persona === undefined ? null : key(where.persona),
      ),
    remember: (name, id) => run("INSERT INTO channels (name, id) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET id = excluded.id", name, id),
    channel: (name) => get("SELECT id FROM channels WHERE name = ?", name)?.id,
    prune: () => {
      run("DELETE FROM events WHERE at < ?", now() - 7 * 86400)
      run("DELETE FROM seen WHERE at < ?", now() - 86400)
      run("DELETE FROM files WHERE at < ?", now() - 30 * 86400)
    },
  }
}
