export interface Migration {
  version: number;
  statements: string[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    statements: [
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT",
    ],
  },
  {
    version: 2,
    statements: [
      "CREATE TABLE image_sources (id TEXT PRIMARY KEY, url TEXT NOT NULL, width INTEGER, ext TEXT, bytes INTEGER, at INTEGER NOT NULL) STRICT",
    ],
  },
  {
    version: 3,
    statements: [
      "CREATE TABLE hourly_counts (domain TEXT NOT NULL, hour TEXT NOT NULL, key TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (domain, hour, key)) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 4,
    statements: [
      "CREATE TABLE activity (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, filename TEXT, user_id TEXT, username TEXT, bytes INTEGER, partial INTEGER) STRICT",
      "CREATE TABLE traffic_events (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, source TEXT NOT NULL, provider TEXT NOT NULL, addon_key TEXT, addon_name TEXT, title TEXT NOT NULL, kind TEXT NOT NULL, bytes INTEGER NOT NULL, items INTEGER NOT NULL) STRICT",
      "CREATE INDEX traffic_events_at ON traffic_events (at)",
    ],
  },
  {
    version: 5,
    statements: [
      "CREATE TABLE file_facts (key TEXT PRIMARY KEY, size INTEGER NOT NULL, modified TEXT NOT NULL, info TEXT, at INTEGER NOT NULL) STRICT",
      "CREATE TABLE tmdb_ids (direction TEXT NOT NULL, key TEXT NOT NULL, value TEXT, at INTEGER NOT NULL, PRIMARY KEY (direction, key)) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 6,
    statements: [
      "CREATE TABLE download_jobs (id TEXT PRIMARY KEY, position INTEGER NOT NULL, data TEXT NOT NULL) STRICT",
    ],
  },
  {
    version: 7,
    statements: [
      "CREATE TABLE follows (id TEXT PRIMARY KEY, position INTEGER NOT NULL, data TEXT NOT NULL) STRICT",
    ],
  },
  {
    version: 8,
    statements: [
      "CREATE TABLE library_meta (library_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (library_id, kind, key)) STRICT, WITHOUT ROWID",
      "CREATE TABLE library_episodes (key TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 9,
    statements: [
      "CREATE TABLE personal_rows (user_id TEXT NOT NULL, domain TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (user_id, domain, key)) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 10,
    statements: [
      "CREATE TABLE artwork_entries (key TEXT PRIMARY KEY, bytes INTEGER NOT NULL, at REAL NOT NULL) STRICT, WITHOUT ROWID",
      "CREATE TABLE library_seen (library_id TEXT NOT NULL, path TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (library_id, path)) STRICT, WITHOUT ROWID",
      "CREATE TABLE library_seen_libraries (library_id TEXT PRIMARY KEY, baseline_at TEXT NOT NULL) STRICT, WITHOUT ROWID",
      "CREATE TABLE external_ids (imdb TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 11,
    statements: [
      "CREATE TABLE file_fingerprints (library_id TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL, hash TEXT, PRIMARY KEY (library_id, path)) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 12,
    statements: [
      "CREATE TABLE meta_stale (key TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 13,
    statements: [
      "CREATE TABLE notification_prefs (owner TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT, WITHOUT ROWID",
      "CREATE TABLE notification_destinations (id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, topic TEXT, endpoint TEXT UNIQUE, data TEXT, disabled_reason TEXT, created_at TEXT NOT NULL) STRICT",
      "CREATE INDEX notification_destinations_owner ON notification_destinations(owner)",
      "CREATE TABLE notification_events (id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, dedupe_key TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (owner, dedupe_key)) STRICT",
      "CREATE INDEX notification_events_created ON notification_events(created_at)",
      "CREATE TABLE notification_deliveries (id TEXT PRIMARY KEY, destination TEXT NOT NULL REFERENCES notification_destinations(id) ON DELETE CASCADE, kind TEXT NOT NULL, created_at TEXT NOT NULL, due_at TEXT NOT NULL, dispatched_at TEXT, attempt_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT",
      "CREATE INDEX notification_deliveries_due ON notification_deliveries(state, due_at)",
      "CREATE UNIQUE INDEX notification_deliveries_open ON notification_deliveries(destination, kind) WHERE state = 'waiting' AND attempts = 0",
      "CREATE TABLE notification_delivery_events (delivery_id TEXT NOT NULL REFERENCES notification_deliveries(id) ON DELETE CASCADE, event_id TEXT NOT NULL REFERENCES notification_events(id) ON DELETE CASCADE, PRIMARY KEY (delivery_id, event_id)) STRICT, WITHOUT ROWID",
      "CREATE INDEX notification_delivery_events_event ON notification_delivery_events(event_id)",
      "CREATE TABLE notification_halt (id INTEGER PRIMARY KEY CHECK (id = 1), started_at TEXT NOT NULL) STRICT",
    ],
  },
  {
    version: 14,
    statements: [
      "CREATE TABLE notification_channels (kind TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 15,
    statements: [
      "CREATE TABLE security_intents (id TEXT PRIMARY KEY, change TEXT NOT NULL, account TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at TEXT NOT NULL) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 16,
    statements: [
      "CREATE TABLE sign_in_attempts (id TEXT PRIMARY KEY, at INTEGER NOT NULL, outcome TEXT NOT NULL, source TEXT NOT NULL, source_group TEXT NOT NULL, typed_name TEXT, user_id TEXT, device TEXT NOT NULL, new_address INTEGER NOT NULL DEFAULT 0, new_device INTEGER NOT NULL DEFAULT 0) STRICT",
      "CREATE INDEX sign_in_attempts_at ON sign_in_attempts(at)",
      "CREATE INDEX sign_in_attempts_source_at ON sign_in_attempts(source, at)",
      "CREATE INDEX sign_in_attempts_group_at ON sign_in_attempts(source_group, at)",
      "CREATE TABLE sign_in_hourly (hour INTEGER NOT NULL, outcome TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (hour, outcome)) STRICT, WITHOUT ROWID",
      "CREATE TABLE sign_in_seen (user_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY (user_id, kind, value)) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 17,
    statements: [
      "CREATE TABLE sign_in_source_failures (id INTEGER PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL) STRICT",
      "CREATE INDEX sign_in_source_failures_source_at ON sign_in_source_failures(source, at)",
      "CREATE INDEX sign_in_source_failures_at ON sign_in_source_failures(at)",
      "CREATE TABLE sign_in_lock_failures (id INTEGER PRIMARY KEY, lock_key TEXT NOT NULL, lock_source TEXT, at INTEGER NOT NULL) STRICT",
      "CREATE INDEX sign_in_lock_failures_key_at ON sign_in_lock_failures(lock_key, at)",
      "CREATE INDEX sign_in_lock_failures_at ON sign_in_lock_failures(at)",
      "CREATE TABLE sign_in_bursts (id TEXT PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL) STRICT",
      "CREATE INDEX sign_in_bursts_source_at ON sign_in_bursts(source, at)",
      "CREATE TABLE sign_in_locks (lock_key TEXT PRIMARY KEY, started_at INTEGER NOT NULL, until INTEGER NOT NULL) STRICT, WITHOUT ROWID",
      "CREATE TABLE sign_in_bans (id TEXT PRIMARY KEY, kind TEXT NOT NULL, family INTEGER NOT NULL, network TEXT NOT NULL, prefix INTEGER NOT NULL, started_at INTEGER NOT NULL, expires_at INTEGER, actor TEXT, reason TEXT, removed_at INTEGER, removed_by TEXT) STRICT",
      "CREATE INDEX sign_in_bans_host ON sign_in_bans(kind, network, started_at)",
      "CREATE INDEX sign_in_bans_active ON sign_in_bans(removed_at, expires_at)",
      "CREATE TABLE sign_in_allow (id TEXT PRIMARY KEY, family INTEGER NOT NULL, network TEXT NOT NULL, prefix INTEGER NOT NULL, created_at INTEGER NOT NULL, actor TEXT) STRICT",
      "CREATE TABLE sign_in_policy_actions (id TEXT PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT) STRICT",
      "CREATE INDEX sign_in_policy_actions_at ON sign_in_policy_actions(at)",
      "CREATE TABLE sign_in_policy_cleanups (id TEXT PRIMARY KEY, scope TEXT NOT NULL, at INTEGER NOT NULL) STRICT, WITHOUT ROWID",
      "CREATE TABLE sign_in_issuances (id TEXT PRIMARY KEY, completed_at INTEGER NOT NULL) STRICT, WITHOUT ROWID",
      "INSERT INTO sign_in_allow (id, family, network, prefix, created_at, actor) VALUES ('seed-v4-loopback', 4, '127.0.0.0', 8, 0, NULL)",
      "INSERT INTO sign_in_allow (id, family, network, prefix, created_at, actor) VALUES ('seed-v4-10', 4, '10.0.0.0', 8, 0, NULL)",
      "INSERT INTO sign_in_allow (id, family, network, prefix, created_at, actor) VALUES ('seed-v4-172', 4, '172.16.0.0', 12, 0, NULL)",
      "INSERT INTO sign_in_allow (id, family, network, prefix, created_at, actor) VALUES ('seed-v4-192', 4, '192.168.0.0', 16, 0, NULL)",
      "INSERT INTO sign_in_allow (id, family, network, prefix, created_at, actor) VALUES ('seed-v6-loopback', 6, '::1', 128, 0, NULL)",
      "INSERT INTO sign_in_allow (id, family, network, prefix, created_at, actor) VALUES ('seed-v6-ula', 6, 'fc00::', 7, 0, NULL)",
    ],
  },
  {
    version: 18,
    statements: [
      "CREATE TABLE sign_in_burst_failures (id INTEGER PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL) STRICT",
      "CREATE INDEX sign_in_burst_failures_source_at ON sign_in_burst_failures(source, at)",
      "CREATE INDEX sign_in_burst_failures_at ON sign_in_burst_failures(at)",
      "INSERT INTO sign_in_burst_failures (id, source, at) SELECT id, source, at FROM sign_in_source_failures",
    ],
  },
  {
    version: 19,
    statements: [
      "CREATE TABLE film_series_members (tmdb_movie_id INTEGER PRIMARY KEY, series_id INTEGER, checked_at INTEGER NOT NULL) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 20,
    statements: [
      "CREATE TABLE lists (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, sort TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT",
      "CREATE INDEX lists_owner ON lists(owner_user_id)",
      "CREATE TABLE list_items (list_id TEXT NOT NULL, type TEXT NOT NULL, title_id TEXT NOT NULL, name TEXT NOT NULL, year TEXT, poster TEXT, origins TEXT NOT NULL, position INTEGER NOT NULL, added_at TEXT NOT NULL, PRIMARY KEY (list_id, type, title_id)) STRICT, WITHOUT ROWID",
      "CREATE TABLE list_shares (list_id TEXT NOT NULL, user_id TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (list_id, user_id)) STRICT, WITHOUT ROWID",
      "CREATE INDEX list_shares_user ON list_shares(user_id)",
    ],
  },
  {
    version: 21,
    statements: [
      "CREATE TABLE title_facts (kind TEXT NOT NULL, tmdb_id INTEGER NOT NULL, genres TEXT NOT NULL, runtime INTEGER, checked_at INTEGER NOT NULL, PRIMARY KEY (kind, tmdb_id)) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 22,
    statements: [
      "ALTER TABLE lists ADD COLUMN source TEXT",
    ],
  },
  {
    version: 23,
    statements: [
      "CREATE TABLE watched_items (user_id TEXT NOT NULL, kind TEXT NOT NULL, title_id TEXT NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL, played INTEGER NOT NULL, plays INTEGER NOT NULL, last_played TEXT, origin TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (user_id, kind, title_id, season, episode)) STRICT, WITHOUT ROWID",
      "CREATE TABLE watched_floors (user_id TEXT NOT NULL, title_id TEXT NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY (user_id, title_id)) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 24,
    statements: [
      "ALTER TABLE sign_in_attempts ADD COLUMN device_name TEXT",
    ],
  },
  {
    version: 25,
    statements: [
      "CREATE TABLE tracker_links (user_id TEXT NOT NULL, provider TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (user_id, provider)) STRICT, WITHOUT ROWID",
      "CREATE TABLE tracker_outbox (user_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (user_id, id)) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 26,
    statements: [
      "CREATE TABLE devices (id TEXT PRIMARY KEY, device_key TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, sid TEXT NOT NULL, secret_tag TEXT NOT NULL, description TEXT NOT NULL, reported_name TEXT, custom_name TEXT, address TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires_at INTEGER NOT NULL, max_expires_at INTEGER NOT NULL, push_endpoint TEXT) STRICT",
    ],
  },
  {
    version: 27,
    statements: ["ALTER TABLE devices ADD COLUMN tv_update TEXT"],
  },
  {
    version: 28,
    statements: [
      "CREATE TABLE addon_use (user_id TEXT PRIMARY KEY, sid TEXT NOT NULL, address TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL) STRICT, WITHOUT ROWID",
    ],
  },
  {
    version: 29,
    statements: [
      "CREATE TABLE subtitle_sync (user_id TEXT NOT NULL, algorithm INTEGER NOT NULL, subtitle_hash TEXT NOT NULL, source_key TEXT NOT NULL, audio_stream INTEGER NOT NULL, outcome TEXT NOT NULL, shift_ms INTEGER, stretch REAL, measured_at INTEGER NOT NULL, PRIMARY KEY (user_id, algorithm, subtitle_hash, source_key, audio_stream)) STRICT",
    ],
  },
  {
    version: 30,
    statements: ["ALTER TABLE devices ADD COLUMN tv_update_request TEXT"],
  },
  {
    version: 31,
    statements: [
      "CREATE TABLE understood_sound (user_id TEXT NOT NULL, source_key TEXT NOT NULL, audio_stream INTEGER NOT NULL, language TEXT NOT NULL, PRIMARY KEY (user_id, source_key, audio_stream)) STRICT",
    ],
  },
];
