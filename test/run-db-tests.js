'use strict';
// Standalone test suite for db.js (Node 22.13+ / 24 LTS / 25+ built-in node:sqlite).
// Runs entirely in an isolated os.tmpdir() directory and leaves repo files untouched.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { openDatabase, isSqliteAvailable, DEFAULT_DATA_FILES } = require('../db.js');

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name} — ${err.message}`);
  }
}

assert.strictEqual(isSqliteAvailable(), true, 'node:sqlite must be available');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qproxy-db-test-'));
const seedDir = path.join(tmp, 'seed');
const exportDir = path.join(tmp, 'export');
const backupFile = path.join(tmp, 'backup', 'qproxy-backup.db');
fs.mkdirSync(seedDir, { recursive: true });

// Seed sample JSON files mimicking Q-Proxy's DATA_FILES.
fs.writeFileSync(path.join(seedDir, 'models.json'), JSON.stringify({ demo: { hops: [] } }, null, 2));
fs.writeFileSync(path.join(seedDir, 'usage-state.json'), JSON.stringify({ savedAt: 1 }, null, 2));

let handle = openDatabase({
  dataDir: path.join(tmp, 'data'),
  payloadUsers: ['rp'],
  eventLogMaxRows: 120,
  payloadMaxDays: 7,
  maxMb: 10,
  flushIntervalMs: 5000,
  flushBatchSize: 500,
});

try {
  check('WAL mode and DB file created', () => {
    assert.ok(fs.existsSync(handle.dbPath));
    const st = handle.stats();
    assert.strictEqual(st.schemaVersion, 1);
    assert.strictEqual(st.secureDelete, true);
    assert.deepStrictEqual(st.payloadUsers, ['rp']);
  });

  check('seedStateDocsFromDir seeds once and never overwrites', () => {
    const first = handle.seedStateDocsFromDir(seedDir, DEFAULT_DATA_FILES);
    assert.deepStrictEqual(first.sort(), ['models.json', 'usage-state.json']);
    assert.deepStrictEqual(handle.getStateDoc('models.json'), { demo: { hops: [] } });

    // Edit in DB, then re-seed from disk — DB must win.
    handle.setStateDoc('models.json', { edited: true });
    const second = handle.seedStateDocsFromDir(seedDir, DEFAULT_DATA_FILES);
    assert.deepStrictEqual(second, []);
    assert.deepStrictEqual(handle.getStateDoc('models.json'), { edited: true });
    assert.strictEqual(handle.getStateDocRaw('models.json').version, 2);
  });

  check('exportStateDocsToDir writes valid JSON snapshots', () => {
    const exported = handle.exportStateDocsToDir(exportDir);
    assert.deepStrictEqual(exported.sort(), ['models.json', 'usage-state.json']);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(exportDir, 'models.json'), 'utf8')), { edited: true });
  });

  check('setStateDoc rejects invalid JSON strings', () => {
    assert.throws(() => handle.setStateDoc('broken.json', '{not json'));
    assert.strictEqual(handle.getStateDoc('broken.json'), null);
  });

  check('event logs batch, flush, and support Hide-RP exclusion', () => {
    handle.enqueueEventLog({ level: 'INFO', rid: 'c001', user: 'coding', msg: 'coding request ok' });
    handle.enqueueEventLog({ level: 'INFO', rid: 'r001', user: 'rp', msg: 'SECRET_RP_EVENT_LINE' });
    handle.enqueueEventLog({ level: 'WARN', rid: null, user: null, msg: 'system boot warning' });
    const flushed = handle.flush();
    assert.strictEqual(flushed.events, 3);

    const all = handle.queryEventLogs({ limit: 10 });
    assert.strictEqual(all.length, 3);

    const hidden = handle.queryEventLogs({ excludeUsers: ['rp'], limit: 10 });
    assert.strictEqual(hidden.length, 2);
    assert.ok(hidden.every(r => r.user !== 'rp'));
    assert.ok(hidden.some(r => r.user === null)); // system lines stay visible

    const rpOnly = handle.queryEventLogs({ user: 'rp', levels: ['INFO'], limit: 10 });
    assert.strictEqual(rpOnly.length, 1);
    assert.strictEqual(rpOnly[0].rid, 'r001');
  });

  check('request_logs and daily_usage rollups update atomically', () => {
    const ts = Date.parse('2026-12-27T00:00:00.000Z');
    handle.enqueueRequestLog({
      rid: 'c001', ts, user: 'coding', model: 'fast', provider: 'openrouter',
      status_code: 200, outcome: 'ok', prompt_tokens: 100, completion_tokens: 50,
      reasoning_tokens: 20, latency_ms: 800, is_stream: true,
    });
    handle.enqueueRequestLog({
      rid: 'r001', ts, user: 'rp', model: 'story', provider: 'openrouter',
      status_code: 200, outcome: 'ok', prompt_tokens: 400, completion_tokens: 300,
      reasoning_tokens: 0, latency_ms: 2100, is_stream: true,
    });
    handle.enqueueRequestLog({
      rid: 'r002', ts, user: 'rp', model: 'story', provider: 'openrouter',
      status_code: 429, outcome: 'rate_limit', prompt_tokens: 400, completion_tokens: 0,
      reasoning_tokens: 0, latency_ms: 500, is_stream: false, fallback_count: 2, error_kind: 'RATE_LIMIT',
    });
    handle.flush();

    const visibleReqs = handle.queryRequestLogs({ excludeUsers: ['rp'] });
    assert.strictEqual(visibleReqs.length, 1);
    assert.strictEqual(visibleReqs[0].rid, 'c001');
    assert.strictEqual(visibleReqs[0].total_tokens, 170);

    const rpDaily = handle.queryDailyUsage({ user: 'rp', sinceDay: '2026-12-27' });
    assert.strictEqual(rpDaily.length, 1);
    assert.strictEqual(rpDaily[0].requests, 2);
    assert.strictEqual(rpDaily[0].errors, 1);
    assert.strictEqual(rpDaily[0].prompt_tokens, 800);
    assert.strictEqual(rpDaily[0].completion_tokens, 300);

    const hiddenStats = handle.stats({ excludeUsers: ['rp'] });
    assert.strictEqual(hiddenStats.counts.requestLogs, 1);
    assert.strictEqual(hiddenStats.counts.dailyUsage, 1);
  });

  check('request_payloads stores ONLY opted-in users (rp), never coding', () => {
    const storedCoding = handle.enqueuePayload({ rid: 'c001', user: 'coding', kind: 'prompt', content: 'PRIVATE_CODING_SKIP' });
    const storedRp = handle.enqueuePayload({ rid: 'r001', user: 'rp', kind: 'reply', label: 'REPLY', content: 'UNIQUE_RP_CANARY_999' });
    assert.strictEqual(storedCoding, false);
    assert.strictEqual(storedRp, true);
    handle.flush();

    const allPayloads = handle.queryPayloads({});
    assert.strictEqual(allPayloads.length, 1);
    assert.strictEqual(allPayloads[0].user, 'rp');
    assert.ok(allPayloads[0].content.includes('UNIQUE_RP_CANARY_999'));
    assert.strictEqual(handle.queryPayloads({ excludeUsers: ['rp'] }).length, 0);
  });

  check('online backupTo creates a readable standalone SQLite snapshot', () => {
    const dest = handle.backupTo(backupFile);
    assert.ok(fs.existsSync(dest));
    const bk = openDatabase({ dbPath: dest });
    try {
      assert.deepStrictEqual(bk.getStateDoc('models.json'), { edited: true });
      assert.strictEqual(bk.queryRequestLogs({}).length, 3);
    } finally {
      bk.close();
    }
  });

  check('enforceRetention trims event_logs to cap and old payloads', () => {
    const oldTs = Date.now() - 10 * 86400 * 1000;
    handle.enqueuePayload({ rid: 'old1', user: 'rp', ts: oldTs, kind: 'reply', content: 'OLD_RP_PAYLOAD' });
    for (let i = 0; i < 160; i++) {
      handle.enqueueEventLog({ level: 'INFO', user: 'coding', msg: `line-${i}` });
    }
    const r = handle.enforceRetention();
    assert.strictEqual(r.deletedPayloadsByAge, 1);
    assert.ok(r.deletedEventsByCount > 0);
    assert.ok(handle.stats().counts.eventLogs <= 120);
  });

  check('eraseUser removes all RP data AND scrubs canary bytes from DB/WAL files', () => {
    // Re-add a fresh RP event so retention trimming above didn't already drop it.
    handle.enqueueEventLog({ level: 'INFO', rid: 'r003', user: 'rp', msg: 'SECRET_RP_EVENT_LINE' });
    handle.flush();
    const deleted = handle.eraseUser('rp', { vacuum: true });
    assert.strictEqual(deleted.payloads, 1);
    assert.strictEqual(deleted.events, 1);
    assert.strictEqual(deleted.requests, 2);
    assert.strictEqual(deleted.daily, 1);

    // Coding & system records remain untouched.
    assert.strictEqual(handle.queryRequestLogs({}).length, 1);
    assert.strictEqual(handle.queryPayloads({}).length, 0);
    assert.strictEqual(handle.queryDailyUsage({ user: 'rp' }).length, 0);

    // Raw bytes on disk must NOT contain the erased canary strings.
    const dbBuf = fs.readFileSync(handle.dbPath);
    const walPath = `${handle.dbPath}-wal`;
    const walBuf = fs.existsSync(walPath) ? fs.readFileSync(walPath) : Buffer.alloc(0);
    assert.strictEqual(dbBuf.includes('UNIQUE_RP_CANARY_999'), false, 'DB file still contains erased canary');
    assert.strictEqual(dbBuf.includes('SECRET_RP_EVENT_LINE'), false, 'DB file still contains erased event text');
    assert.strictEqual(walBuf.includes('UNIQUE_RP_CANARY_999'), false, 'WAL file still contains erased canary');
  });

  check('close + reopen preserves remaining state (simulated redeploy)', () => {
    handle.close();
    handle = openDatabase({ dataDir: path.join(tmp, 'data'), payloadUsers: ['rp'] });
    assert.deepStrictEqual(handle.getStateDoc('models.json'), { edited: true });
    assert.strictEqual(handle.queryRequestLogs({}).length, 1);
    assert.strictEqual(handle.queryRequestLogs({ user: 'rp' }).length, 0);
  });

  check('queryEventLogDays and queryEventLogWindow page 10 requests/day & hide RP-only days', () => {
    const db2 = openDatabase({ dataDir: path.join(tmp, 'paged') });
    try {
      const day1 = Date.parse('2026-12-25T12:00:00.000Z'); // RP-only day
      const day2 = Date.parse('2026-12-26T12:00:00.000Z'); // mixed day with 13 Q requests
      db2.enqueueEventLog({ ts: day1, level: 'INFO', rid: 'rp01', user: 'rp', msg: '[rp] REQUEST' });
      db2.enqueueEventLog({ ts: day1 + 1000, level: 'INFO', rid: 'rp01', user: null, msg: 'untagged same rid' });
      for (let i = 1; i <= 13; i++) {
        const rid = `q${String(i).padStart(3, '0')}`;
        db2.enqueueEventLog({ ts: day2 + i * 1000, level: 'INFO', rid, user: 'Q', msg: `[Q] req ${i}` });
        db2.enqueueEventLog({ ts: day2 + i * 1000 + 10, level: 'REPLY', rid, user: 'Q', msg: `[Q] rep ${i}` });
      }
      db2.flush();

      const allDays = db2.queryEventLogDays({ tzOffsetMin: 0 });
      assert.strictEqual(allDays.length, 2);
      assert.strictEqual(allDays[0].day, '2026-12-26');
      assert.strictEqual(allDays[1].day, '2026-12-25');

      const hiddenDays = db2.queryEventLogDays({ tzOffsetMin: 0, excludeUsers: ['rp'] });
      assert.strictEqual(hiddenDays.length, 1);
      assert.strictEqual(hiddenDays[0].day, '2026-12-26');

      const start2 = Date.parse('2026-12-26T00:00:00.000Z');
      const end2 = Date.parse('2026-12-27T00:00:00.000Z');
      const page1 = db2.queryEventLogWindow({ startMs: start2, endMs: end2, maxRequests: 10 });
      assert.strictEqual(page1.requestCount, 10);
      assert.strictEqual(page1.hasMore, true);
      assert.strictEqual(page1.logs[page1.logs.length - 1].rid, 'q013');

      const page2 = db2.queryEventLogWindow({ startMs: start2, endMs: end2, beforeId: page1.oldestId, maxRequests: 10 });
      assert.strictEqual(page2.requestCount, 3);
      assert.strictEqual(page2.hasMore, false);
      assert.strictEqual(page2.logs[0].rid, 'q001');
    } finally {
      db2.close();
    }
  });
} finally {
  try { handle.close(); } catch (_) {}
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
