// test/ui/run-private-ui-tests.js — the "Hide RP" button and the "Roleplay data" panel in public/admin.html.
//
//   cd test/ui && npm install && node run-private-ui-tests.js
//
// Boots a COPY of the project (temp folder, mocked axios) with a second client key (RP_KEY), sends requests with both keys, then opens
// /admin in jsdom and checks what a person would see: the button, what disappears when it is on, that the choice is remembered, the
// transcript reader, and Erase (cancel, then confirm). jsdom has no layout engine: this checks behaviour and DOM state, not looks.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JSDOM, ResourceLoader } = require('jsdom');
class LocalOnly extends ResourceLoader { fetch(url, o) { return url.startsWith(BASE) ? super.fetch(url, o) : Promise.resolve(Buffer.from('')); } }

const ROOT = path.join(__dirname, '..', '..');
const PORT = 3191;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'adminkey';
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('PASS ' + name);
  else { failures++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 5000, step = 50) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch (_) {} await sleep(step); }
  return false;
}
const click = (w, el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));

async function openAdmin(storage) {
  return JSDOM.fromURL(BASE + '/admin?key=' + KEY, {
    runScripts: 'dangerously', resources: new LocalOnly(), pretendToBeVisual: true,
    beforeParse(w) {
      w.fetch = (u, o) => fetch(new URL(u, BASE), o);
      w.AbortController = AbortController;
      w.scrollTo = () => {};
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
      w.navigator.clipboard = { writeText: async () => {} };
      w.alert = m => { w.__alerts = (w.__alerts || []).concat(String(m)); };
      if (storage) for (const k of Object.keys(storage)) w.localStorage.setItem(k, storage[k]);
    }
  });
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-pui-'));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-pui-data-'));
  for (const f of ['server.js', 'limit-schema.js', 'limit-schema.json', 'model-page-parser.js', 'models.json', 'reasoning-schemas.json', 'reasoning-vocab.json', 'provider-limits.json', 'package.json'])
    if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  fs.cpSync(path.join(ROOT, 'public'), path.join(dir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'));
  fs.copyFileSync(path.join(ROOT, 'test', 'mock-axios.js'), path.join(dir, 'test', 'mock-axios.js'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  const SCEN = path.join(dir, 'test', 'scenario.json');
  const stream = reply => fs.writeFileSync(SCEN, JSON.stringify({ mode: 'stream', endMode: 'end', firstChunkDelayMs: 10, chunks: [
    { id: 'k', choices: [{ delta: { role: 'assistant', content: reply }, finish_reason: null }] }, { id: 'k', choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]'] }));
  stream('warmup');

  const child = spawn(process.execPath, ['-r', './test/mock-axios.js', 'server.js'], {
    cwd: dir,
    env: { ...process.env, MY_KEY: 'testkey', RP_KEY: 'rpkey', ADMIN_KEY: KEY, NIM_API_KEY: 'nv', QP_NO_CATALOG_WATCH: '1', PORT: String(PORT), MOCK_FILE: SCEN, DATA_DIR: data, GITHUB_TOKEN: '', GITHUB_REPO: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverOut = '';
  child.stdout.on('data', d => serverOut += d); child.stderr.on('data', d => serverOut += d);
  const doms = [];
  try {
    const A = { headers: { 'X-Admin-Key': KEY, 'Content-Type': 'application/json' } };
    const up = await until(async () => (await fetch(BASE + '/admin/api/models', A)).status === 200, 8000, 150);
    check('server booted', !!up, serverOut.slice(-300));
    if (!up) return;
    const chat = async (key, prompt, reply) => { stream(reply); const r = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify({ model: 'glm-5.3-flash-nv', messages: [{ role: 'user', content: prompt }], stream: true }) }); await r.text(); };
    await chat('testkey', 'codingprompt-1', 'CODEREPLY-1');
    await chat('rpkey', 'rpprompt-2', 'RPREPLY-2');
    await fetch(BASE + '/admin/api/models', { method: 'POST', ...A, body: JSON.stringify({ id: 'rp-only-model', entry: { model: 'z-ai/glm-5.3-flash', provider: 'nvidia', private: ['rp'] } }) });
    await sleep(300);

    // ── 1. default: everything visible, the button and the panel exist ───────────────────────────────
    let dom = await openAdmin(); doms.push(dom);
    let w = dom.window, d = w.document;
    const $ = s => d.querySelector(s);
    const btn = () => $('#hide-rp-btn');
    await until(() => btn() && !btn().hidden, 8000);
    check('the Hide RP button shows up when a roleplay key is configured', btn() && !btn().hidden && btn().textContent === 'Hide RP' && btn().getAttribute('aria-pressed') === 'false');
    check('the Roleplay data panel is there', !$('#rp-panel').hidden);
    await until(() => /RPREPLY-2/.test($('#logs-view').textContent), 6000);
    const view = () => $('#logs-view').textContent;
    check('by default the roleplay lines are in the log (you are the admin)', /RPREPLY-2/.test(view()) && /CODEREPLY-1/.test(view()));
    check('the user chips and the View-as list include rp', /rp/.test($('#log-user-chips').textContent) && [...$('#view-as').options].some(o => o.value === 'rp'));
    check('the roleplay-only model is listed', d.body.textContent.includes('rp-only-model'));

    // ── 2. Hide RP ────────────────────────────────────────────────────────────────────────────────
    click(w, btn());
    await until(() => btn().textContent === 'Show RP', 4000);
    await until(() => !/RPREPLY-2/.test(view()), 6000);
    check('the button now says Show RP and is pressed', btn().textContent === 'Show RP' && btn().getAttribute('aria-pressed') === 'true' && btn().classList.contains('on'));
    check('hidden: no roleplay text in the log, the coding lines stay', !/RPREPLY-2|rpprompt-2/.test(view()) && /CODEREPLY-1/.test(view()), view().slice(0, 200));
    check('hidden: rp is gone from the user chips and the View-as list', !/\brp\b/.test($('#log-user-chips').textContent) && ![...$('#view-as').options].some(o => o.value === 'rp'));
    await until(() => !d.body.textContent.includes('rp-only-model'), 4000);
    check('hidden: the roleplay-only model is gone from the page', !d.body.textContent.includes('rp-only-model'));
    check('hidden: the Roleplay data panel is gone', $('#rp-panel').hidden === true);
    check('the choice is remembered in this browser', w.localStorage.getItem('qproxy-hide-private') === '1');

    // ── 3. a fresh page load starts hidden — nothing flashes ──────────────────────────────────────────
    const dom2 = await openAdmin({ 'qproxy-hide-private': '1' }); doms.push(dom2);
    const w2 = dom2.window, d2 = w2.document;
    await until(() => d2.querySelector('#hide-rp-btn') && !d2.querySelector('#hide-rp-btn').hidden, 8000);
    await until(() => /CODEREPLY-1/.test(d2.querySelector('#logs-view').textContent), 6000);
    check('reload: starts hidden (button says Show RP), no roleplay text anywhere on the page', d2.querySelector('#hide-rp-btn').textContent === 'Show RP' && !/RPREPLY-2|rpprompt-2|rp-only-model/.test(d2.body.textContent), d2.body.textContent.match(/RPREPLY-2|rpprompt-2|rp-only-model/));

    // ── 4. Show RP again, read a transcript ──────────────────────────────────────────────────────────
    click(w, btn());
    await until(() => btn().textContent === 'Hide RP', 4000);
    await until(() => /RPREPLY-2/.test(view()), 6000);
    check('shown again: roleplay lines are back, nothing was lost by hiding', /RPREPLY-2/.test(view()) && !$('#rp-panel').hidden && d.body.textContent.includes('rp-only-model'));
    const panel = $('#rp-panel'); panel.open = true; panel.dispatchEvent(new w.Event('toggle'));
    await until(() => $('#rp-files .rp-file'), 5000);
    check('the panel lists the roleplay transcript (and only rp)', !!$('#rp-files .rp-file') && /rp/.test($('#rp-files').textContent) && !/\bQ\b/.test($('#rp-files .rp-user').textContent), $('#rp-files').textContent.slice(0, 120));
    check('the panel shows the counts', /log line/.test($('#rp-meta').textContent) && /transcript file/.test($('#rp-meta').textContent), $('#rp-meta').textContent);
    click(w, $('[data-rp-read]'));
    await until(() => !$('#rp-read').hidden, 4000);
    check('Read opens the transcript in the page (prompt and reply)', !$('#rp-read').hidden && /rpprompt-2/.test($('#rp-read').textContent) && /RPREPLY-2/.test($('#rp-read').textContent) && !/CODEREPLY-1/.test($('#rp-read').textContent), $('#rp-read').textContent.slice(0, 160));
    click(w, $('[data-rp-read]'));
    check('clicking Read again closes it', $('#rp-read').hidden === true);

    // ── 5. Erase: cancel does nothing, confirm removes the data but keeps the rest ────────────────────────
    w.confirm = () => false;
    click(w, $('#rp-erase-btn')); await sleep(600);
    check('cancelling the confirmation erases nothing', /RPREPLY-2/.test(view()) && fs.existsSync(path.join(data, 'transcripts', 'rp')));
    let asked = '';
    w.confirm = m => { asked = m; return true; };
    click(w, $('#rp-erase-btn'));
    await until(() => !/RPREPLY-2/.test(view()), 6000);
    check('the confirmation says what will be erased and what is kept', /log line/.test(asked) && /transcript file/.test(asked) && /kept/.test(asked), asked);
    check('after erase: roleplay lines are gone from the log, the coding lines remain', !/RPREPLY-2|rpprompt-2/.test(view()) && /CODEREPLY-1/.test(view()));
    await until(() => /No transcripts yet/.test($('#rp-files').textContent), 4000);
    check('after erase: the panel is empty and the transcript folder is gone from the disk', /No transcripts yet/.test($('#rp-files').textContent) && !fs.existsSync(path.join(data, 'transcripts', 'rp')));
    check('after erase: the roleplay-only model (config) is still there', d.body.textContent.includes('rp-only-model'));
    check('no error alerts were raised along the way', !(w.__alerts || []).length && !(w2.__alerts || []).length, JSON.stringify(w.__alerts || []));
  } catch (e) {
    failures++; console.log('FAIL test run threw — ' + (e && e.stack || e));
  } finally {
    for (const dm of doms) { try { dm.window.close(); } catch (_) {} }
    child.kill('SIGKILL');
    for (const x of [dir, data]) { try { fs.rmSync(x, { recursive: true, force: true }); } catch (_) {} }
  }
  console.log(failures ? `\n${failures} FAILED` : '\nall private-user UI tests passed');
  process.exit(failures ? 1 : 0);
}
main();
