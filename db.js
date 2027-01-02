'use strict';
// db.js — Embedded SQLite storage layer for Q-Proxy (zero extra npm deps, zero extra service).
//
// Uses Node's built-in `node:sqlite` (unflagged in Node 22.13+, 24 LTS, and 25+).
// Designed to run on a single-instance Railway Free persistent volume (/data/qproxy.db)
// with zero GitHub pushes.
//
// Patterns borrowed from self-hosted LLM gateways:
//   - LiteLLM:      hot `request_logs` metrics table (LiteLLM_SpendLogs) + pre-aggregated
//                   `daily_usage` rollups (LiteLLM_DailyUserSpend) + startup migrations.
//   - New API /
//     One-API:      SQLite default on single host + cold `request_payloads` decoupled from
//                   hot metrics so text logs can be pruned/erased independently.
//   - Best prac.:   WAL mode, single-writer batched async flush queue, retention + storage
//                   cap for 0.5 GB volumes, online backup via `VACUUM INTO`, and
//                   `PRAGMA secure_delete = ON` + WAL truncate + VACUUM on `eraseUser()`.

const fs = require('fs');
const path = require('path');

const DEFAULT_DATA_FILES = [
  'provider-limits.json',
  'models.json',
  'reasoning-schemas.json',
  'defaults.json',
  'model-presets.json',
  'model-cards.json',
  'user-names.json',
  'user-bundles.json',
  'usage-state.json',
];

const SCHEMA_VERSION = 1;

function loadNodeSqlite() {
  try {
    return require('node:sqlite');
  } catch (err) {
    throw new Error(
      `node:sqlite is unavailable on Node ${process.version}. ` +
      `Upgrade to Node 22.13+ or 24 LTS (Railway: set engines.node to "22.x" or "24.x" / nixpacks NODE_VERSION). ` +
      `Original error: ${err.message}`
    );
  }
}

function isSqliteAvailable() {
  try {
    const mod = require('node:sqlite');
    return typeof mod.DatabaseSync === 'function';
  } catch (_) {
    return false;
  }
}

function toDayString(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function normalizeStringList(input) {
  if (!input) return [];
  const arr = Array.isArray(input) ? input : String(input).split(',');
  return [...new Set(arr.map(s => String(s).trim()).filter(Boolean))];
}

function sqlStringLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function safeFileSize(filePath) {
  try { return fs.statSync(filePath).size; } catch (_) { return 0; }
}

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    INTEGER PRIMARY KEY,
        applied_at INTEGER NOT NULL
      );

      -- 9 JSON state docs (models, usage-state, limits, presets, cards, etc.)
      -- Atomic ACID writes instead of 9 loose JSON files.
      CREATE TABLE IF NOT EXISTS state_docs (
        name       TEXT PRIMARY KEY,
        json       TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        version    INTEGER NOT NULL DEFAULT 1
      );

      -- Hot metrics table (borrowed from LiteLLM_SpendLogs).
      -- Contains NO prompt or reply text, only stats/cost/routing metadata.
      CREATE TABLE IF NOT EXISTS request_logs (
        rid               TEXT PRIMARY KEY,
        ts                INTEGER NOT NULL,
        user_id           TEXT,
        model_id          TEXT,
        provider          TEXT,
        hop_model         TEXT,
        status_code       INTEGER,
        outcome           TEXT,
        prompt_tokens     INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens  INTEGER NOT NULL DEFAULT 0,
        total_tokens      INTEGER NOT NULL DEFAULT 0,
        latency_ms        INTEGER,
        ttft_ms           INTEGER,
        is_stream         INTEGER NOT NULL DEFAULT 0,
        fallback_count    INTEGER NOT NULL DEFAULT 0,
        error_kind        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_req_ts ON request_logs(ts DESC);
      CREATE INDEX IF NOT EXISTS idx_req_user_ts ON request_logs(user_id, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_req_model_ts ON request_logs(model_id, ts DESC);

      -- Pre-aggregated daily rollups (borrowed from LiteLLM_DailyUserSpend).
      -- Survives raw log pruning; keeps dashboard queries fast.
      CREATE TABLE IF NOT EXISTS daily_usage (
        day               TEXT NOT NULL,
        user_id           TEXT NOT NULL DEFAULT '',
        provider          TEXT NOT NULL DEFAULT '',
        model_id          TEXT NOT NULL DEFAULT '',
        requests          INTEGER NOT NULL DEFAULT 0,
        errors            INTEGER NOT NULL DEFAULT 0,
        prompt_tokens     INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens  INTEGER NOT NULL DEFAULT 0,
        total_latency_ms  INTEGER NOT NULL DEFAULT 0,
        updated_at        INTEGER NOT NULL,
        PRIMARY KEY (day, user_id, provider, model_id)
      );
      CREATE INDEX IF NOT EXISTS idx_daily_user_day ON daily_usage(user_id, day DESC);

      -- Persistent Admin event log (replaces RAM-only 1,000-entry ring buffer).
      CREATE TABLE IF NOT EXISTS event_logs (
        id      INTEGER PRIMARY KEY AUTOINCREMENT,
        ts      INTEGER NOT NULL,
        level   TEXT NOT NULL,
        rid     TEXT,
        user_id TEXT,
        msg     TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evt_ts ON event_logs(id DESC);
      CREATE INDEX IF NOT EXISTS idx_evt_time ON event_logs(ts DESC);
      CREATE INDEX IF NOT EXISTS idx_evt_user_id ON event_logs(user_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_evt_rid ON event_logs(rid);
      CREATE INDEX IF NOT EXISTS idx_evt_level ON event_logs(level, id DESC);

      -- Cold text payloads table (decoupled from hot metrics, New API-style).
      -- Only written for users listed in payloadUsers (so coding can stay off disk).
      CREATE TABLE IF NOT EXISTS request_payloads (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        rid        TEXT,
        user_id    TEXT,
        ts         INTEGER NOT NULL,
        kind       TEXT NOT NULL,
        label      TEXT,
        content    TEXT NOT NULL,
        size_bytes INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pay_user_ts ON request_payloads(user_id, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pay_ts ON request_payloads(ts);
      CREATE INDEX IF NOT EXISTS idx_pay_rid ON request_payloads(rid);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE INDEX IF NOT EXISTS idx_evt_time ON event_logs(ts DESC);
      CREATE INDEX IF NOT EXISTS idx_pay_ts ON request_payloads(ts);
    `,
  },
];

function openDatabase(opts = {}) {
  const { DatabaseSync } = loadNodeSqlite();

  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : process.cwd();
  const dbPath = opts.dbPath
    ? path.resolve(opts.dbPath)
    : path.join(dataDir, opts.fileName || 'qproxy.db');

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const maxMb = Number(opts.maxMb ?? process.env.DB_MAX_MB ?? 200);
  const maxBytes = Math.max(10, Number.isFinite(maxMb) ? maxMb : 200) * 1024 * 1024;
  const eventLogMaxRows = Math.max(100, Number(opts.eventLogMaxRows ?? process.env.DB_EVENT_LOG_MAX_ROWS ?? 50000));
  const payloadMaxDays = Math.max(1, Number(opts.payloadMaxDays ?? process.env.DB_PAYLOAD_MAX_DAYS ?? 30));
  const payloadMaxChars = Math.max(1000, Number(opts.payloadMaxChars ?? process.env.ADMIN_STREAM_LOG_MAX_CHARS ?? 150000));
  const payloadUsers = new Set(normalizeStringList(opts.payloadUsers ?? process.env.DB_PAYLOAD_USERS));
  const flushIntervalMs = Math.max(50, Number(opts.flushIntervalMs ?? 1000));
  const flushBatchSize = Math.max(1, Number(opts.flushBatchSize ?? 50));
  const secureDelete = opts.secureDelete !== false;
  const logger = typeof opts.logger === 'function' ? opts.logger : () => {};

  const isNewFile = !fs.existsSync(dbPath) || safeFileSize(dbPath) === 0;
  const db = new DatabaseSync(dbPath);

  // auto_vacuum must be configured before any tables exist.
  if (isNewFile) {
    db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA secure_delete = ${secureDelete ? 'ON' : 'OFF'};
  `);

  // Run pending versioned migrations inside transactions.
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);');
  const getApplied = db.prepare('SELECT MAX(version) AS v FROM schema_migrations');
  const currentVersion = Number(getApplied.get()?.v || 0);
  const insertMig = db.prepare('INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)');
  for (const mig of MIGRATIONS) {
    if (mig.version <= currentVersion) continue;
    db.exec('BEGIN');
    try {
      db.exec(mig.sql);
      insertMig.run(mig.version, Date.now());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Prepared statements (cached for hot-path speed).
  const stmts = {
    getDoc: db.prepare('SELECT name, json, updated_at, version FROM state_docs WHERE name = ?'),
    upsertDoc: db.prepare(`
      INSERT INTO state_docs (name, json, updated_at, version)
      VALUES (?, ?, ?, 1)
      ON CONFLICT(name) DO UPDATE SET
        json = excluded.json,
        updated_at = excluded.updated_at,
        version = state_docs.version + 1
    `),
    listDocs: db.prepare('SELECT name, updated_at, version, length(json) AS size_bytes FROM state_docs ORDER BY name'),
    insertEvt: db.prepare('INSERT INTO event_logs (ts, level, rid, user_id, msg) VALUES (?, ?, ?, ?, ?)'),
    upsertReq: db.prepare(`
      INSERT INTO request_logs (
        rid, ts, user_id, model_id, provider, hop_model, status_code, outcome,
        prompt_tokens, completion_tokens, reasoning_tokens, total_tokens,
        latency_ms, ttft_ms, is_stream, fallback_count, error_kind
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rid) DO UPDATE SET
        ts = excluded.ts,
        user_id = COALESCE(excluded.user_id, request_logs.user_id),
        model_id = COALESCE(excluded.model_id, request_logs.model_id),
        provider = COALESCE(excluded.provider, request_logs.provider),
        hop_model = COALESCE(excluded.hop_model, request_logs.hop_model),
        status_code = COALESCE(excluded.status_code, request_logs.status_code),
        outcome = COALESCE(excluded.outcome, request_logs.outcome),
        prompt_tokens = excluded.prompt_tokens,
        completion_tokens = excluded.completion_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        total_tokens = excluded.total_tokens,
        latency_ms = COALESCE(excluded.latency_ms, request_logs.latency_ms),
        ttft_ms = COALESCE(excluded.ttft_ms, request_logs.ttft_ms),
        is_stream = excluded.is_stream,
        fallback_count = excluded.fallback_count,
        error_kind = excluded.error_kind
    `),
    upsertDaily: db.prepare(`
      INSERT INTO daily_usage (
        day, user_id, provider, model_id, requests, errors,
        prompt_tokens, completion_tokens, reasoning_tokens, total_latency_ms, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day, user_id, provider, model_id) DO UPDATE SET
        requests = daily_usage.requests + 1,
        errors = daily_usage.errors + excluded.errors,
        prompt_tokens = daily_usage.prompt_tokens + excluded.prompt_tokens,
        completion_tokens = daily_usage.completion_tokens + excluded.completion_tokens,
        reasoning_tokens = daily_usage.reasoning_tokens + excluded.reasoning_tokens,
        total_latency_ms = daily_usage.total_latency_ms + excluded.total_latency_ms,
        updated_at = excluded.updated_at
    `),
    insertPayload: db.prepare(
      'INSERT INTO request_payloads (rid, user_id, ts, kind, label, content, size_bytes) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ),
  };

  // Async batching queue (single-writer safe, never blocks SSE streaming).
  const eventQueue = [];
  const reqQueue = [];
  const payloadQueue = [];
  let closed = false;
  let flushTimer = null;

  function pendingCount() {
    return eventQueue.length + reqQueue.length + payloadQueue.length;
  }

  function scheduleFlush() {
    if (closed) return;
    if (pendingCount() >= flushBatchSize) {
      flush();
      return;
    }
    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        try { flush(); } catch (err) { logger('ERROR', `[db] scheduled flush failed: ${err.message}`); }
      }, flushIntervalMs);
      if (typeof flushTimer.unref === 'function') flushTimer.unref();
    }
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (closed || pendingCount() === 0) return { events: 0, requests: 0, payloads: 0 };

    const events = eventQueue.splice(0, eventQueue.length);
    const reqs = reqQueue.splice(0, reqQueue.length);
    const payloads = payloadQueue.splice(0, payloadQueue.length);

    db.exec('BEGIN');
    try {
      for (const e of events) {
        stmts.insertEvt.run(e.ts, e.level, e.rid, e.user_id, e.msg);
      }
      for (const r of reqs) {
        stmts.upsertReq.run(
          r.rid, r.ts, r.user_id, r.model_id, r.provider, r.hop_model, r.status_code, r.outcome,
          r.prompt_tokens, r.completion_tokens, r.reasoning_tokens, r.total_tokens,
          r.latency_ms, r.ttft_ms, r.is_stream ? 1 : 0, r.fallback_count, r.error_kind
        );
        if (r.countInDaily !== false) {
          const isErr = r.outcome && r.outcome !== 'ok' && r.outcome !== 'success' && r.outcome !== 'completed' ? 1 : (r.status_code >= 400 ? 1 : 0);
          stmts.upsertDaily.run(
            toDayString(r.ts),
            r.user_id || '',
            r.provider || '',
            r.model_id || '',
            isErr,
            r.prompt_tokens,
            r.completion_tokens,
            r.reasoning_tokens,
            r.latency_ms || 0,
            Date.now()
          );
        }
      }
      for (const p of payloads) {
        stmts.insertPayload.run(p.rid, p.user_id, p.ts, p.kind, p.label, p.content, p.size_bytes);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      // Bound-requeue so a transient lock/busy error doesn't drop rows forever (cap avoids OOM).
      if (eventQueue.length + events.length <= 20000) eventQueue.unshift(...events);
      if (reqQueue.length + reqs.length <= 10000) reqQueue.unshift(...reqs);
      if (payloadQueue.length + payloads.length <= 1000) payloadQueue.unshift(...payloads);
      logger('ERROR', `[db] batch flush failed: ${err.message}`);
      throw err;
    }

    return { events: events.length, requests: reqs.length, payloads: payloads.length };
  }

  function enqueueEventLog(entry = {}) {
    if (closed) return;
    eventQueue.push({
      ts: typeof entry.ts === 'number' ? entry.ts : (entry.ts ? Date.parse(entry.ts) || Date.now() : Date.now()),
      level: String(entry.level || 'INFO'),
      rid: entry.rid ? String(entry.rid) : null,
      user_id: entry.user ? String(entry.user) : (entry.user_id ? String(entry.user_id) : null),
      msg: String(entry.msg ?? ''),
    });
    scheduleFlush();
  }

  function enqueueRequestLog(entry = {}) {
    if (closed) return;
    if (!entry.rid) throw new Error('enqueueRequestLog requires rid');
    const prompt = Math.max(0, Number(entry.prompt_tokens ?? entry.promptTokens ?? 0) || 0);
    const completion = Math.max(0, Number(entry.completion_tokens ?? entry.completionTokens ?? 0) || 0);
    const reasoning = Math.max(0, Number(entry.reasoning_tokens ?? entry.reasoningTokens ?? 0) || 0);
    const total = Math.max(0, Number(entry.total_tokens ?? entry.totalTokens ?? (prompt + completion + reasoning)) || 0);
    reqQueue.push({
      rid: String(entry.rid),
      ts: typeof entry.ts === 'number' ? entry.ts : (entry.ts ? Date.parse(entry.ts) || Date.now() : Date.now()),
      user_id: entry.user ? String(entry.user) : (entry.user_id ? String(entry.user_id) : null),
      model_id: entry.model ? String(entry.model) : (entry.model_id ? String(entry.model_id) : null),
      provider: entry.provider ? String(entry.provider) : null,
      hop_model: entry.hop_model ?? entry.hopModel ?? null,
      status_code: entry.status_code ?? entry.statusCode ?? null,
      outcome: entry.outcome ? String(entry.outcome) : null,
      prompt_tokens: prompt,
      completion_tokens: completion,
      reasoning_tokens: reasoning,
      total_tokens: total,
      latency_ms: entry.latency_ms ?? entry.latencyMs ?? null,
      ttft_ms: entry.ttft_ms ?? entry.ttftMs ?? null,
      is_stream: Boolean(entry.is_stream ?? entry.isStream),
      fallback_count: Math.max(0, Number(entry.fallback_count ?? entry.fallbackCount ?? 0) || 0),
      error_kind: entry.error_kind ?? entry.errorKind ?? null,
      countInDaily: entry.countInDaily !== false,
    });
    scheduleFlush();
  }

  function shouldStorePayloadForUser(userId) {
    if (!userId) return payloadUsers.has('*');
    return payloadUsers.has('*') || payloadUsers.has(String(userId));
  }

  function enqueuePayload(entry = {}) {
    if (closed) return false;
    const userId = entry.user ? String(entry.user) : (entry.user_id ? String(entry.user_id) : null);
    if (!entry.force && !shouldStorePayloadForUser(userId)) return false;
    let content = String(entry.content ?? '');
    if (content.length > payloadMaxChars) {
      content = content.slice(0, payloadMaxChars) + '\n… [truncated by DB_PAYLOAD_MAX_CHARS]';
    }
    payloadQueue.push({
      rid: entry.rid ? String(entry.rid) : null,
      user_id: userId,
      ts: typeof entry.ts === 'number' ? entry.ts : (entry.ts ? Date.parse(entry.ts) || Date.now() : Date.now()),
      kind: String(entry.kind || 'reply'),
      label: entry.label ? String(entry.label) : null,
      content,
      size_bytes: Buffer.byteLength(content, 'utf8'),
    });
    scheduleFlush();
    return true;
  }

  // ── State JSON documents (drop-in replacement for the 9 JSON files) ───────
  function getStateDoc(name) {
    const row = stmts.getDoc.get(String(name));
    if (!row) return null;
    return JSON.parse(row.json);
  }

  function getStateDocRaw(name) {
    return stmts.getDoc.get(String(name)) || null;
  }

  function setStateDoc(name, value) {
    const json = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    // Validate JSON string so corrupt state can never enter the DB.
    if (typeof value === 'string') JSON.parse(json);
    stmts.upsertDoc.run(String(name), json, Date.now());
  }

  function listStateDocs() {
    return stmts.listDocs.all();
  }

  function seedStateDocsFromDir(srcDir, fileNames = DEFAULT_DATA_FILES) {
    const seeded = [];
    for (const name of fileNames) {
      if (stmts.getDoc.get(name)) continue;
      const src = path.join(srcDir, name);
      if (!fs.existsSync(src)) continue;
      const raw = fs.readFileSync(src, 'utf8');
      JSON.parse(raw); // validate before seeding
      stmts.upsertDoc.run(name, raw, Date.now());
      seeded.push(name);
    }
    return seeded;
  }

  function exportStateDocsToDir(destDir) {
    fs.mkdirSync(destDir, { recursive: true });
    const rows = db.prepare('SELECT name, json FROM state_docs ORDER BY name').all();
    for (const row of rows) {
      const target = path.join(destDir, row.name);
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, row.json, 'utf8');
      fs.renameSync(tmp, target);
    }
    return rows.map(r => r.name);
  }

  // ── Query helpers (with native Hide-RP `excludeUsers` support) ────────────
  function buildExcludeClause(column, excludeUsers, params) {
    const list = normalizeStringList(excludeUsers);
    if (!list.length) return '';
    const marks = list.map(() => '?').join(', ');
    params.push(...list);
    return `(${column} IS NULL OR ${column} NOT IN (${marks}))`;
  }

  function queryEventLogs(q = {}) {
    flush();
    const where = [];
    const params = [];
    const levels = normalizeStringList(q.levels);
    if (levels.length) {
      where.push(`level IN (${levels.map(() => '?').join(', ')})`);
      params.push(...levels);
    }
    if (q.rid) {
      where.push('rid = ?');
      params.push(String(q.rid));
    }
    if (q.user) {
      where.push('user_id = ?');
      params.push(String(q.user));
    } else if (q.systemOnly) {
      where.push('user_id IS NULL');
    }
    const excl = buildExcludeClause('user_id', q.excludeUsers, params);
    if (excl) where.push(excl);
    if (q.beforeId != null) {
      where.push('id < ?');
      params.push(Number(q.beforeId));
    }
    const limit = Math.min(2000, Math.max(1, Number(q.limit || 200)));
    params.push(limit);
    const sql = `SELECT id, ts, level, rid, user_id AS user, msg FROM event_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
    return db.prepare(sql).all(...params);
  }

  function queryRequestLogs(q = {}) {
    flush();
    const where = [];
    const params = [];
    if (q.user) {
      where.push('user_id = ?');
      params.push(String(q.user));
    }
    const excl = buildExcludeClause('user_id', q.excludeUsers, params);
    if (excl) where.push(excl);
    if (q.model) {
      where.push('model_id = ?');
      params.push(String(q.model));
    }
    if (q.provider) {
      where.push('provider = ?');
      params.push(String(q.provider));
    }
    if (q.sinceMs != null) {
      where.push('ts >= ?');
      params.push(Number(q.sinceMs));
    }
    if (q.untilMs != null) {
      where.push('ts <= ?');
      params.push(Number(q.untilMs));
    }
    const limit = Math.min(1000, Math.max(1, Number(q.limit || 100)));
    params.push(limit);
    const sql = `SELECT * FROM request_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC LIMIT ?`;
    return db.prepare(sql).all(...params);
  }

  function queryDailyUsage(q = {}) {
    flush();
    const where = [];
    const params = [];
    if (q.user) {
      where.push('user_id = ?');
      params.push(String(q.user));
    }
    const excl = buildExcludeClause('user_id', q.excludeUsers, params);
    if (excl) where.push(excl);
    if (q.sinceDay) {
      where.push('day >= ?');
      params.push(String(q.sinceDay));
    }
    if (q.untilDay) {
      where.push('day <= ?');
      params.push(String(q.untilDay));
    }
    const sql = `SELECT * FROM daily_usage ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY day DESC, requests DESC`;
    return db.prepare(sql).all(...params);
  }

  function queryPayloads(q = {}) {
    flush();
    const where = [];
    const params = [];
    if (q.user) {
      where.push('user_id = ?');
      params.push(String(q.user));
    }
    const excl = buildExcludeClause('user_id', q.excludeUsers, params);
    if (excl) where.push(excl);
    if (q.rid) {
      where.push('rid = ?');
      params.push(String(q.rid));
    }
    if (q.kind) {
      where.push('kind = ?');
      params.push(String(q.kind));
    }
    const limit = Math.min(500, Math.max(1, Number(q.limit || 100)));
    params.push(limit);
    const sql = `SELECT id, rid, user_id AS user, ts, kind, label, content, size_bytes FROM request_payloads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
    return db.prepare(sql).all(...params);
  }

  // ── Erase & retention (privacy-safe scrubbing for RP) ─────────────────────
  function eraseUser(userId, opts = {}) {
    const uid = String(userId || '').trim();
    if (!uid) throw new Error('eraseUser requires a non-empty userId');
    flush();
    const deleted = {};
    db.exec('BEGIN');
    try {
      deleted.payloads = Number(db.prepare('DELETE FROM request_payloads WHERE user_id = ?').run(uid).changes || 0);
      deleted.events = Number(db.prepare('DELETE FROM event_logs WHERE user_id = ?').run(uid).changes || 0);
      deleted.requests = Number(db.prepare('DELETE FROM request_logs WHERE user_id = ?').run(uid).changes || 0);
      deleted.daily = Number(db.prepare('DELETE FROM daily_usage WHERE user_id = ?').run(uid).changes || 0);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    // Scrub freed pages and truncate WAL so erased text doesn't linger on disk.
    if (opts.vacuum !== false) {
      db.exec('VACUUM;');
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    return deleted;
  }

  function totalDiskBytes() {
    return safeFileSize(dbPath) + safeFileSize(`${dbPath}-wal`) + safeFileSize(`${dbPath}-shm`);
  }

  function enforceRetention() {
    flush();
    const cutoffMs = Date.now() - payloadMaxDays * 86400 * 1000;
    const result = {
      deletedPayloadsByAge: 0,
      deletedEventsByCount: 0,
      deletedPayloadsBySize: 0,
      deletedEventsBySize: 0,
    };

    result.deletedPayloadsByAge = Number(
      db.prepare('DELETE FROM request_payloads WHERE ts < ?').run(cutoffMs).changes || 0
    );

    const evtCount = Number(db.prepare('SELECT COUNT(*) AS c FROM event_logs').get()?.c || 0);
    if (evtCount > eventLogMaxRows) {
      const drop = evtCount - eventLogMaxRows;
      result.deletedEventsByCount = Number(
        db.prepare('DELETE FROM event_logs WHERE id IN (SELECT id FROM event_logs ORDER BY id ASC LIMIT ?)').run(drop).changes || 0
      );
    }

    // Reclaim freed pages if anything was dropped.
    if (result.deletedPayloadsByAge || result.deletedEventsByCount) {
      db.exec('PRAGMA incremental_vacuum(200);');
    }

    // Hard disk-budget guard for Railway Free's 0.5 GB volume.
    let guard = 0;
    while (totalDiskBytes() > maxBytes && guard < 20) {
      guard++;
      const dp = Number(
        db.prepare('DELETE FROM request_payloads WHERE id IN (SELECT id FROM request_payloads ORDER BY id ASC LIMIT 200)').run().changes || 0
      );
      result.deletedPayloadsBySize += dp;
      if (!dp) {
        const de = Number(
          db.prepare('DELETE FROM event_logs WHERE id IN (SELECT id FROM event_logs ORDER BY id ASC LIMIT 500)').run().changes || 0
        );
        result.deletedEventsBySize += de;
        if (!de) break;
      }
      db.exec('PRAGMA incremental_vacuum(400);');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    }
    return result;
  }

  function stats(opts = {}) {
    flush();
    const exclude = normalizeStringList(opts.excludeUsers);
    const params = [];
    const excl = buildExcludeClause('user_id', exclude, params);
    const where = excl ? `WHERE ${excl}` : '';
    const count = (tbl, useWhere = true) =>
      Number(db.prepare(`SELECT COUNT(*) AS c FROM ${tbl} ${useWhere ? where : ''}`).get(...(useWhere ? params : []))?.c || 0);

    return {
      dbPath,
      schemaVersion: SCHEMA_VERSION,
      dbBytes: safeFileSize(dbPath),
      walBytes: safeFileSize(`${dbPath}-wal`),
      totalBytes: totalDiskBytes(),
      maxBytes,
      payloadUsers: [...payloadUsers],
      secureDelete,
      counts: {
        stateDocs: count('state_docs', false),
        eventLogs: count('event_logs'),
        requestLogs: count('request_logs'),
        dailyUsage: count('daily_usage'),
        requestPayloads: count('request_payloads'),
      },
    };
  }

  function findPrivateRids(excludeUsers) {
    flush();
    const list = normalizeStringList(excludeUsers);
    if (!list.length) return new Set();
    const marks = list.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT DISTINCT rid FROM event_logs WHERE rid IS NOT NULL AND user_id IN (${marks})`).all(...list);
    return new Set(rows.map(r => r.rid));
  }

  function countEventLogsForUsers(users) {
    flush();
    const list = normalizeStringList(users);
    if (!list.length) return 0;
    const marks = list.map(() => '?').join(', ');
    return Number(db.prepare(
      `SELECT COUNT(*) AS c FROM event_logs WHERE user_id IN (${marks}) OR (rid IS NOT NULL AND rid IN (SELECT DISTINCT rid FROM event_logs WHERE rid IS NOT NULL AND user_id IN (${marks})))`
    ).get(...list, ...list)?.c || 0);
  }

  function buildPrivateFilter(q, where, params) {
    const exclUsers = normalizeStringList(q.excludeUsers);
    if (!exclUsers.length) return { privateRids: null };
    const uMarks = exclUsers.map(() => '?').join(', ');
    params.push(...exclUsers);
    where.push(`(user_id IS NULL OR user_id NOT IN (${uMarks}))`);
    params.push(...exclUsers);
    where.push(`(rid IS NULL OR rid NOT IN (SELECT DISTINCT rid FROM event_logs WHERE rid IS NOT NULL AND user_id IN (${uMarks})))`);
    return { privateRids: null };
  }

  function matchesHiddenText(row, q) {
    if (!row || row.user_id) return false;
    const m = String(row.msg || '');
    if (q.privateTagRe && q.privateTagRe.test(m)) return true;
    if (q.hideModelRe && q.hideModelRe.test(m)) return true;
    return false;
  }

  function queryEventLogDays(q = {}) {
    flush();
    const tzOffsetMin = Number.isFinite(Number(q.tzOffsetMin)) ? Math.max(-840, Math.min(840, Number(q.tzOffsetMin))) : 0;
    const shiftMs = -tzOffsetMin * 60000;
    const where = [];
    const params = [];
    if (q.user) {
      where.push('user_id = ?');
      params.push(String(q.user));
    }
    buildPrivateFilter(q, where, params);
    const hideText = Boolean(q.privateTagRe || q.hideModelRe);
    if (!hideText) {
      const sql = `SELECT date((ts + ?) / 1000, 'unixepoch') AS day, COUNT(*) AS count FROM event_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} GROUP BY day ORDER BY day DESC`;
      return db.prepare(sql).all(shiftMs, ...params);
    }
    // When hiding untagged lines that mention RP tags/models, check them in JS so an RP-only day vanishes cleanly.
    const sql = `SELECT ts, user_id, msg FROM event_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC`;
    const rows = db.prepare(sql).all(...params);
    const counts = new Map();
    for (const row of rows) {
      if (matchesHiddenText(row, q)) continue;
      const d = new Date(row.ts + shiftMs).toISOString().slice(0, 10);
      counts.set(d, (counts.get(d) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([day, count]) => ({ day, count }));
  }

  function queryEventLogWindow(q = {}) {
    flush();
    const where = [];
    const params = [];
    if (q.startMs != null && Number.isFinite(Number(q.startMs))) {
      where.push('ts >= ?');
      params.push(Number(q.startMs));
    }
    if (q.endMs != null && Number.isFinite(Number(q.endMs))) {
      where.push('ts < ?');
      params.push(Number(q.endMs));
    }
    const levels = normalizeStringList(q.levels);
    if (levels.length) {
      where.push(`level IN (${levels.map(() => '?').join(', ')})`);
      params.push(...levels);
    }
    if (q.rid) {
      where.push('rid = ?');
      params.push(String(q.rid));
    }
    if (q.user) {
      where.push('user_id = ?');
      params.push(String(q.user));
    } else if (q.systemOnly) {
      where.push('user_id IS NULL');
    }
    buildPrivateFilter(q, where, params);

    const dayWhere = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const totalInDay = Number(db.prepare(`SELECT COUNT(*) AS c FROM event_logs ${dayWhere}`).get(...params)?.c || 0);

    const winWhere = [...where];
    const winParams = [...params];
    if (q.beforeId != null && Number.isFinite(Number(q.beforeId))) {
      winWhere.push('id < ?');
      winParams.push(Number(q.beforeId));
    }
    const winClause = winWhere.length ? 'WHERE ' + winWhere.join(' AND ') : '';
    const maxRequests = Math.min(100, Math.max(1, Number(q.maxRequests || 10)));
    const maxRows = Math.min(2000, Math.max(50, Number(q.maxRows || 600)));

    // Walk backwards from newest to oldest, stopping once we have collected `maxRequests` distinct request IDs
    // (or `maxRows` rows), so the client only receives ~10 requests at a time without loading the whole day.
    const scanLimit = Math.min(2500, maxRows + 200);
    const rowsDesc = db.prepare(
      `SELECT id, ts, level, rid, user_id, msg FROM event_logs ${winClause} ORDER BY id DESC LIMIT ?`
    ).all(...winParams, scanLimit);

    const picked = [];
    const seenRids = new Set();
    let hitCap = false;
    let lastCheckedIdx = -1;
    const hideText = Boolean(q.privateTagRe || q.hideModelRe);

    for (let i = 0; i < rowsDesc.length; i++) {
      const r = rowsDesc[i];
      if (hideText && matchesHiddenText(r, q)) continue;
      if (q.rowFilter && !q.rowFilter(r)) continue;
      if (r.rid) {
        if (!seenRids.has(r.rid)) {
          if (seenRids.size >= maxRequests) { hitCap = true; break; }
          seenRids.add(r.rid);
        }
      }
      if (picked.length >= maxRows) { hitCap = true; break; }
      picked.push(r);
      lastCheckedIdx = i;
    }

    let hasMore = hitCap;
    if (!hasMore && rowsDesc.length === scanLimit && picked.length > 0) {
      const oldestPickedId = picked[picked.length - 1].id;
      const moreParams = [...params, oldestPickedId];
      const moreWhere = where.length ? `WHERE ${where.join(' AND ')} AND id < ?` : 'WHERE id < ?';
      const olderExists = db.prepare(`SELECT 1 FROM event_logs ${moreWhere} LIMIT 1`).get(...moreParams);
      hasMore = Boolean(olderExists);
    }

    const oldestId = picked.length ? picked[picked.length - 1].id : null;
    const newestId = picked.length ? picked[0].id : null;
    // Flip to oldest-first to match existing /admin/api/logs contract.
    const logs = picked.reverse().map(r => {
      const o = {
        id: r.id,
        seq: r.id,
        ts: new Date(r.ts).toISOString(),
        level: r.level,
        msg: r.msg,
      };
      if (r.rid) o.rid = r.rid;
      if (r.user_id) o.user = r.user_id;
      return o;
    });
    return { logs, hasMore, oldestId, newestId, totalInDay, requestCount: seenRids.size };
  }

  function backupTo(destPath) {
    flush();
    const resolved = path.resolve(destPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
    db.exec(`VACUUM INTO ${sqlStringLiteral(resolved)};`);
    return resolved;
  }

  function close() {
    if (closed) return;
    try { flush(); } catch (_) {}
    closed = true;
    try { db.exec('PRAGMA optimize;'); } catch (_) {}
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_) {}
    try { db.close(); } catch (_) {}
  }

  return {
    dbPath,
    close,
    flush,
    backupTo,
    stats,
    enforceRetention,
    eraseUser,
    enqueueEventLog,
    enqueueRequestLog,
    enqueuePayload,
    shouldStorePayloadForUser,
    getStateDoc,
    getStateDocRaw,
    setStateDoc,
    listStateDocs,
    seedStateDocsFromDir,
    exportStateDocsToDir,
    queryEventLogs,
    queryEventLogDays,
    queryEventLogWindow,
    findPrivateRids,
    countEventLogsForUsers,
    queryRequestLogs,
    queryDailyUsage,
    queryPayloads,
  };
}

module.exports = {
  DEFAULT_DATA_FILES,
  SCHEMA_VERSION,
  isSqliteAvailable,
  openDatabase,
};
