// test/run-datadir-tests.js — DATA_DIR: state files live on a persistent folder (e.g. a Railway volume).
// Boots its own server (own port, mocked axios) from a temp copy of the code, with DATA_DIR pointing at a
// separate empty temp folder, and checks seeding, saving, restart survival and the safe fallback.
//
//   node test/run-datadir-tests.js
'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CODE = fs.mkdtempSync(path.join(os.tmpdir(), 'qproxy-dd-code-'));   // stands in for the deployed code folder (read-only in spirit)
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qproxy-dd-data-'));   // stands in for the volume
const SCEN = path.join(CODE, 'scenario-datadir.json');
const PORT = 3117;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { 'X-Admin-Key': 'adminkey', 'Content-Type': 'application/json' };
const MODEL = 'glm-5.3-flash-nv';

// On Windows (or with QP_TEST_HARD_KILL=1) kill('SIGTERM') terminates Node without running its SIGTERM handler, so the shutdown flush can't be
// tested there; the same file is then produced by the server's 30 s periodic save, which the test waits for instead.
const HARD_KILL = process.platform === 'win32' || process.env.QP_TEST_HARD_KILL === '1';
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('PASS ' + name);
  else { failures++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const exists = f => fs.existsSync(f);
const j = async (urlPath, opts) => { const r = await fetch(BASE + urlPath, opts); const t = await r.text(); let b = null; try { b = JSON.parse(t); } catch (_) {} return { status: r.status, body: b, text: t }; };

function boot(extraEnv) {
  const child = spawn(process.execPath, ['-r', path.join(ROOT, 'test', 'mock-axios.js'), 'server.js'], {
    cwd: CODE,
    env: { ...process.env, NODE_PATH: path.join(ROOT, 'node_modules'), MY_KEY: 'testkey', ADMIN_KEY: 'adminkey', NIM_API_KEY: 'nv',
      QP_NO_CATALOG_WATCH: '1', PORT: String(PORT), MOCK_FILE: SCEN, GITHUB_TOKEN: '', GITHUB_REPO: '', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const h = { child, log: '' };
  child.stdout.on('data', d => { h.log += d; });
  child.stderr.on('data', d => { h.log += d; });
  h.exited = new Promise(resolve => child.on('exit', resolve));
  h.up = (async () => {
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(BASE + '/health'); await r.text(); if (r.ok) return true; } catch (_) {}
      await sleep(200);
    }
    return false;
  })();
  return h;
}
async function stop(h) { h.child.kill('SIGTERM'); await Promise.race([h.exited, sleep(5000)]); if (h.child.exitCode === null) h.child.kill('SIGKILL'); await sleep(200); }

async function main() {
  for (const f of ['server.js', 'limit-schema.js', 'limit-schema.json', 'model-page-parser.js', 'models.json', 'provider-limits.json',
                   'reasoning-schemas.json', 'reasoning-vocab.json', 'defaults.json']) {
    if (exists(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(CODE, f));
  }
  fs.mkdirSync(path.join(CODE, 'public'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'public', 'admin.html'), path.join(CODE, 'public', 'admin.html'));
  fs.writeFileSync(SCEN, JSON.stringify({ mode: 'stream', endMode: 'end', firstChunkDelayMs: 10, chunks: [
    { id: 'k', choices: [{ delta: { role: 'assistant', content: 'hello there' }, finish_reason: null }] },
    { id: 'k', choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]'] }));

  let h;
  try {
    // ── 1. first boot: the empty DATA folder is seeded from the code folder ─────────────────────────
    h = boot({ DATA_DIR: DATA });
    check('boot with DATA_DIR', await h.up);
    for (const f of ['models.json', 'provider-limits.json', 'reasoning-schemas.json'])
      check(`seeded ${f} into DATA_DIR`, exists(path.join(DATA, f)) && sha(path.join(DATA, f)) === sha(path.join(CODE, f)));
    check('boot log says where state is saved', h.log.includes('DATA_DIR=' + DATA) && /first boot, copied in/.test(h.log), h.log.slice(0, 300));
    check('no scary "will NOT survive" warning', !/will NOT survive/.test(h.log));

    let r = await j('/admin/api/github-status', { headers: ADMIN });
    check('github-status reports the persistent disk', r.body && r.body.persistentDisk === true && r.body.dataDir === DATA && r.body.enabled === false, r.text);

    // ── 2. an admin edit lands in DATA_DIR, not in the code folder ──────────────────────────────────
    r = await j('/admin/api/presets', { method: 'POST', headers: ADMIN, body: JSON.stringify({ provider: 'nvidia', model: 'test/model-x', config: { reasoning_effort: 'high' } }) });
    check('preset save succeeds', r.status === 200 && r.body && r.body.ok, r.text);
    check('save result says "persistent" (UI shows the right message)', r.body && r.body.githubSync && r.body.githubSync.skipped === true && r.body.githubSync.persistent === true, r.text);
    check('model-presets.json written in DATA_DIR', exists(path.join(DATA, 'model-presets.json')) && /test\/model-x/.test(fs.readFileSync(path.join(DATA, 'model-presets.json'), 'utf8')));
    check('nothing written next to the code', !exists(path.join(CODE, 'model-presets.json')));

    // ── 3. a real request is counted, and shutdown flushes usage-state.json into DATA_DIR ───────────
    const c = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' },
      body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true }) });
    const ct = await c.text();
    check('chat request works', c.status === 200 && ct.includes('hello there'), ct.slice(0, 200));
    if (HARD_KILL) {
      console.log('note: no SIGTERM handlers on Windows — waiting up to 45 s for the 30 s periodic save instead of the shutdown flush');
      for (let i = 0; i < 90 && !exists(path.join(DATA, 'usage-state.json')); i++) await sleep(500);
    }
    await stop(h);
    check((HARD_KILL ? 'periodic save' : 'shutdown flush') + ' wrote usage-state.json into DATA_DIR', exists(path.join(DATA, 'usage-state.json')) && fs.statSync(path.join(DATA, 'usage-state.json')).size > 2);
    check('no usage-state.json next to the code', !exists(path.join(CODE, 'usage-state.json')));

    // ── 4. "redeploy": new code files, same DATA folder — saved state survives, seeds never overwrite ─
    const modelsHash = sha(path.join(DATA, 'models.json'));
    fs.appendFileSync(path.join(CODE, 'models.json'), '\n');          // the new deploy ships a different models.json
    h = boot({ DATA_DIR: DATA });
    check('reboot with the same DATA_DIR', await h.up);
    check('existing models.json in DATA_DIR was NOT overwritten by the code copy', sha(path.join(DATA, 'models.json')) === modelsHash);
    check('second boot copies nothing', !/first boot, copied in/.test(h.log), h.log.slice(0, 300));
    r = await j('/admin/api/presets', { headers: ADMIN });
    check('the saved preset survived the restart', r.status === 200 && /test\/model-x/.test(r.text), r.text.slice(0, 200));
    await stop(h);

    // ── 5. DATA_DIR unset: behaves exactly as before (state next to the code) ───────────────────────
    h = boot({ DATA_DIR: '' });
    check('boot without DATA_DIR', await h.up);
    r = await j('/admin/api/github-status', { headers: ADMIN });
    check('github-status: no persistent disk', r.body && r.body.persistentDisk === false && r.body.dataDir === null, r.text);
    check('old warning still shown when nothing is persistent', /will NOT survive/.test(h.log));
    await stop(h);

    // ── 6. unusable DATA_DIR (path under a regular file): logs an ERROR and still runs from the code folder ─
    const blocker = path.join(DATA, 'iam-a-file'); fs.writeFileSync(blocker, 'x');
    h = boot({ DATA_DIR: path.join(blocker, 'sub') });
    check('boot with an unusable DATA_DIR still works', await h.up);
    check('an ERROR explains the fallback', /DATA_DIR .* is not usable/.test(h.log), h.log.slice(0, 300));
    r = await j('/admin/api/github-status', { headers: ADMIN });
    check('github-status: falls back to non-persistent', r.body && r.body.persistentDisk === false, r.text);
    await stop(h);
  } catch (e) {
    failures++; console.log('FAIL test run threw — ' + (e && e.stack || e));
  } finally {
    if (h && h.child.exitCode === null) h.child.kill('SIGKILL');
    for (const d of [CODE, DATA]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
  }
  console.log(failures ? `\n${failures} FAILED` : '\nall data-dir tests passed');
  process.exit(failures ? 1 : 0);
}
main();
