// test/run-private-tests.js — the second ("roleplay") client key, Hide RP, quiet console, transcripts and Erase.
// Boots its own server (own port, mocked axios) from a temp copy of the code with a temp DATA_DIR, sends real requests with both keys
// and checks what the Admin API shows, what reaches stdout, what lands on the "disk", and what Erase removes.
//
//   node test/run-private-tests.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CODE = fs.mkdtempSync(path.join(os.tmpdir(), 'qproxy-pv-code-'));
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qproxy-pv-data-'));
const SCEN = path.join(CODE, 'scenario-private.json');
const PORT = 3118;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { 'X-Admin-Key': 'adminkey', 'Content-Type': 'application/json' };
const HIDE = { ...ADMIN, 'X-QP-Hide': '1' };
const MODEL = 'glm-5.3-flash-nv';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('PASS ' + name);
  else { failures++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const j = async (urlPath, opts) => { const r = await fetch(BASE + urlPath, opts); const t = await r.text(); let b = null; try { b = JSON.parse(t); } catch (_) {} return { status: r.status, body: b, text: t, headers: r.headers }; };
const exists = f => fs.existsSync(f);

function boot(extraEnv) {
  const child = spawn(process.execPath, ['-r', path.join(ROOT, 'test', 'mock-axios.js'), 'server.js'], {
    cwd: CODE,
    env: { ...process.env, NODE_PATH: path.join(ROOT, 'node_modules'), MY_KEY: 'testkey', ADMIN_KEY: 'adminkey', NIM_API_KEY: 'nv', QP_NO_CATALOG_WATCH: '1',
      PORT: String(PORT), MOCK_FILE: SCEN, GITHUB_TOKEN: '', GITHUB_REPO: '', DATA_DIR: DATA, RP_KEY: 'rpkey', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const h = { child, log: '' };
  child.stdout.on('data', d => { h.log += d; });
  child.stderr.on('data', d => { h.log += d; });
  h.exited = new Promise(resolve => child.on('exit', resolve));
  h.up = (async () => { for (let i = 0; i < 60; i++) { try { const r = await fetch(BASE + '/health'); await r.text(); if (r.ok) return true; } catch (_) {} await sleep(200); } return false; })();
  return h;
}
async function stop(h) { h.child.kill('SIGTERM'); await Promise.race([h.exited, sleep(5000)]); if (h.child.exitCode === null) h.child.kill('SIGKILL'); await sleep(200); }

const scenario = reply => fs.writeFileSync(SCEN, JSON.stringify({ mode: 'stream', endMode: 'end', firstChunkDelayMs: 10, chunks: [
  { id: 'k', choices: [{ delta: { role: 'assistant', content: reply }, finish_reason: null }] }, { id: 'k', choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]'] }));
async function chat(key, prompt, reply) {
  scenario(reply);
  const r = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'system', content: 'be nice' }, { role: 'user', content: prompt }], stream: true }) });
  const t = await r.text(); return { status: r.status, text: t };
}
const logs = async (headers) => (await j('/admin/api/logs', { headers: headers || ADMIN })).body.logs;
const lineText = l => String(l.msg || '');

async function main() {
  for (const f of ['server.js', 'limit-schema.js', 'limit-schema.json', 'model-page-parser.js', 'models.json', 'provider-limits.json', 'reasoning-schemas.json', 'reasoning-vocab.json', 'defaults.json']) {
    if (exists(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(CODE, f));
  }
  fs.mkdirSync(path.join(CODE, 'public'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'public', 'admin.html'), path.join(CODE, 'public', 'admin.html'));

  let h;
  try {
    // ── 1. two keys, both unlimited, each tagged with its own name ─────────────────────────────────
    h = boot({});
    check('boot with RP_KEY', await h.up);
    const q = await chat('testkey', 'codingprompt-111 refactor this', 'CODEREPLY-111');
    const rp = await chat('rpkey', 'rpprompt-222 she smiles', 'RPREPLY-222');
    check('the main key works', q.status === 200 && q.text.includes('CODEREPLY-111'), q.text.slice(0, 120));
    check('the roleplay key works', rp.status === 200 && rp.text.includes('RPREPLY-222'), rp.text.slice(0, 120));
    check('a wrong key is still refused', (await chat('nope', 'x', 'y')).status === 401);
    await sleep(400);
    let all = await logs();
    const rpLines = all.filter(l => l.user === 'rp'), qLines = all.filter(l => l.user === 'Q');
    check('default view shows everything: rp lines and Q lines', rpLines.length > 0 && qLines.length > 0, `rp=${rpLines.length} q=${qLines.length}`);
    check('rp\'s reply and prompt are in the Admin log', rpLines.some(l => l.level === 'REPLY' && /RPREPLY-222/.test(lineText(l))) && rpLines.some(l => l.level === 'PROMPT' && /rpprompt-222/.test(lineText(l))));
    // a user sees their own prompt (and only theirs) in the log views
    const mineRp = await j('/dashboard/api/logs', { headers: { Authorization: 'Bearer rpkey' } });
    const mineQ = await j('/dashboard/api/logs', { headers: { Authorization: 'Bearer testkey' } });
    check('rp\'s own dashboard shows its own prompt and reply', mineRp.status === 200 && mineRp.body.logs.some(l => l.level === 'PROMPT' && /rpprompt-222/.test(lineText(l))) && mineRp.body.logs.some(l => /RPREPLY-222/.test(lineText(l))), mineRp.text.slice(0, 160));
    check('rp\'s dashboard has nothing of the coding user\'s, and Q\'s has nothing of rp\'s', !mineRp.text.includes('codingprompt-111') && !mineRp.text.includes('CODEREPLY-111') && !mineQ.text.includes('rpprompt-222') && !mineQ.text.includes('RPREPLY-222'));
    check('the "View as rp" in the Admin shows the same prompt', (await j('/admin/api/logs?as=rp', { headers: ADMIN })).body.logs.some(l => l.level === 'PROMPT'));
    check('every Admin log entry has its own sequence number (same-millisecond lines stay distinguishable)', all.length > 5 && all.every(l => Number.isInteger(l.seq)) && new Set(all.map(l => l.seq)).size === all.length, `n=${all.length}`);
    let u = await j('/admin/api/users', { headers: ADMIN });
    check('users: both names, privateUsers = [rp], not hiding', u.body.users.includes('rp') && u.body.users.includes('Q') && u.body.privateUsers.join() === 'rp' && u.body.hiding === false, u.text);

    // ── 2. stdout: the RP user's text stays out of it, the coding user's is unchanged ─────────────────
    check('stdout still has the coding user\'s reply and prompt preview', h.log.includes('CODEREPLY-111') && h.log.includes('codingprompt-111'));
    check('stdout has NONE of the roleplay text (prompt, reply, chunks)', !h.log.includes('RPREPLY-222') && !h.log.includes('rpprompt-222'), 'leaked');
    check('stdout still shows that an rp request happened (no text)', /\[rp\] REQUEST/.test(h.log));

    // ── 3. transcripts: only rp, on the disk, readable and downloadable ─────────────────────────────
    let t = await j('/admin/api/transcripts', { headers: ADMIN });
    const rpT = t.body.users.find(x => x.user === 'rp');
    check('transcripts: rp has one day file, the coding user has none', t.body.users.length === 1 && rpT && rpT.files.length === 1 && rpT.files[0].bytes > 0 && t.body.persistent === true, t.text);
    check('transcript files are on the data disk', exists(path.join(DATA, 'transcripts', 'rp')) && !exists(path.join(DATA, 'transcripts', 'Q')) && !exists(path.join(CODE, 'transcripts')));
    const fileName = rpT && rpT.files[0].name;
    const txt = await j(`/admin/api/transcripts/rp/${fileName}?format=txt`, { headers: ADMIN });
    check('readable transcript has the prompt, the reply and YOU / REPLY labels', txt.status === 200 && /rpprompt-222/.test(txt.text) && /RPREPLY-222/.test(txt.text) && /YOU/.test(txt.text) && /REPLY/.test(txt.text) && !/CODEREPLY-111/.test(txt.text), txt.text.slice(0, 200));
    const raw = await j(`/admin/api/transcripts/rp/${fileName}`, { headers: ADMIN });
    const recs = raw.text.trim().split('\n').map(x => JSON.parse(x));
    check('the raw .jsonl has a prompt record and a reply record linked by request id', recs.some(r => r.kind === 'prompt') && recs.some(r => r.kind === 'reply') && new Set(recs.map(r => r.rid)).size === 1, raw.text.slice(0, 200));
    check('the prompt record keeps only the newest user message, not the system prompt', recs.find(r => r.kind === 'prompt').text.includes('rpprompt-222') && !raw.text.includes('be nice'));
    check('transcript download needs the admin key', (await j(`/admin/api/transcripts/rp/${fileName}`)).status === 401);
    check('path tricks and unknown users are refused', (await j('/admin/api/transcripts/rp/..%2F..%2Fserver.js', { headers: ADMIN })).status === 404
      && (await j('/admin/api/transcripts/Q/2026-01-01.jsonl', { headers: ADMIN })).status === 404 && (await j('/admin/api/transcripts/..%2F/x.jsonl', { headers: ADMIN })).status === 404);

    // ── 4. a model and a bundle that belong to rp ────────────────────────────────────────────────
    let r = await j('/admin/api/models', { method: 'POST', headers: ADMIN, body: JSON.stringify({ id: 'rp-only-model', entry: { model: 'z-ai/glm-5.3-flash', provider: 'nvidia', private: ['rp'] } }) });
    check('a model private to rp can be created', r.status === 200, r.text);
    r = await j('/admin/api/models', { method: 'POST', headers: ADMIN, body: JSON.stringify({ id: 'shared-private-model', entry: { model: 'z-ai/glm-5.3-flash', provider: 'nvidia', private: ['rp', 'Q'] } }) });
    // a provider answering "model does not exist" to an rp-only model makes a hop warning that names it
    r = await j('/admin/api/models', { method: 'POST', headers: ADMIN, body: JSON.stringify({ id: 'rp-gone-model', entry: { model: 'definitely-not-a-real-model', provider: 'nvidia', private: ['rp'] } }) });
    fs.writeFileSync(SCEN, JSON.stringify({ mode: 'upstream-error', status: 400, body: '{"error":{"message":"The model `definitely-not-a-real-model` does not exist or you do not have access to it.","type":"invalid_request_error"}}' }));
    await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer rpkey' }, body: JSON.stringify({ model: 'rp-gone-model', messages: [{ role: 'user', content: 'x' }] }) }).then(x => x.text());
    r = await j('/dashboard/api/mybundles', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer rpkey' }, body: JSON.stringify({ id: 'rp-mix', notes: 'story', hops: [{ ref: MODEL }] }) });
    check('rp can make its own bundle', r.status === 200 && r.body && r.body.ok !== false, r.text.slice(0, 200));

    // ── 5. HIDE: nothing about rp in any Admin view, nothing deleted ────────────────────────────────
    all = await logs(HIDE);
    const rids = new Set(rpLines.map(l => l.rid).filter(Boolean));
    check('hidden: no log line of rp, and none from its requests', all.length > 0 && all.every(l => l.user !== 'rp' && !(l.rid && rids.has(l.rid))), `left=${all.length}`);
    check('hidden: the coding user\'s lines are all still there', all.some(l => l.level === 'REPLY' && /CODEREPLY-111/.test(lineText(l))));
    check('hidden: no line mentions the roleplay text anywhere', !JSON.stringify(all).includes('RPREPLY-222') && !JSON.stringify(all).includes('rpprompt-222'));
    check('shown: the admin line "saved model rp-only-model" is in the log …', (await logs()).some(l => !l.user && /rp-only-model/.test(lineText(l))));
    check('… and hidden with it: no line names a model that is private to rp alone', !all.some(l => /rp-only-model|rp-gone-model/.test(lineText(l))) && all.some(l => /shared-private-model/.test(lineText(l))), all.filter(l => /rp-only-model/.test(lineText(l))).map(lineText).join(' | ').slice(0, 200));
    u = await j('/admin/api/users', { headers: HIDE });
    check('hidden: rp is gone from the user list (chips, View as), the button state is reported', !u.body.users.includes('rp') && u.body.users.includes('Q') && u.body.hiding === true && u.body.privateUsers.join() === 'rp', u.text);
    let m = await j('/admin/api/models', { headers: HIDE }), mAll = await j('/admin/api/models', { headers: ADMIN });
    check('hidden: models private to rp alone disappear; shared / public ones stay', !m.body.models['rp-only-model'] && !!m.body.models['shared-private-model'] && !!m.body.models[MODEL], Object.keys(m.body.models).length);
    check('not hidden: that model is listed', !!mAll.body.models['rp-only-model']);
    let b = await j('/admin/api/user-bundles', { headers: HIDE }), bAll = await j('/admin/api/user-bundles', { headers: ADMIN });
    check('hidden: rp\'s bundles and bundle events disappear', !b.body.bundles.rp && !b.body.events.some(e => e.user === 'rp') && !!bAll.body.bundles.rp && bAll.body.events.some(e => e.user === 'rp'), JSON.stringify(b.body).slice(0, 160));
    let us = await j('/admin/api/usage', { headers: HIDE }), usAll = await j('/admin/api/usage', { headers: ADMIN });
    check('hidden: rp is gone from the per-key usage list', us.body.perKeyLimits && !us.body.perKeyLimits.some(k => k.name === 'rp') && usAll.body.perKeyLimits.some(k => k.name === 'rp'));
    const hb = await j('/admin/api/hop-behavior', { headers: HIDE }), hbAll = await j('/admin/api/hop-behavior', { headers: ADMIN });
    check('hidden: the rp-only model is gone from the hop-behavior list', hbAll.body.hops.some(x => x.id === 'rp-only-model') && !hb.body.hops.some(x => x.id === 'rp-only-model') && hb.body.hops.some(x => x.id === MODEL));
    const wn = await j('/admin/api/warnings', { headers: HIDE }), wnAll = await j('/admin/api/warnings', { headers: ADMIN });
    check('a warning about an rp-only model shows normally …', wnAll.body.hops.some(w => (w.entries || []).includes('rp-gone-model')), JSON.stringify(wnAll.body.hops.slice(0, 2)).slice(0, 200));
    check('… and is gone while hiding', !wn.body.hops.some(w => (w.entries || []).includes('rp-gone-model')) && !JSON.stringify(wn.body).includes('rp-gone-model'));
    t = await j('/admin/api/transcripts', { headers: HIDE });
    check('hidden: transcripts list is empty and a direct download is refused', t.body.users.length === 0 && (await j(`/admin/api/transcripts/rp/${fileName}`, { headers: HIDE })).status === 404);
    check('hidden changes nothing on disk: un-hiding brings it all back', (await logs()).some(l => l.user === 'rp') && exists(path.join(DATA, 'transcripts', 'rp', fileName)));

    // ── 6. transcripts survive a restart (the Admin log does not) ─────────────────────────────────────
    await stop(h);
    h = boot({});
    check('reboot', await h.up);
    check('after the restart the Admin log is empty of rp (memory only) …', !(await logs()).some(l => l.user === 'rp'));
    t = await j('/admin/api/transcripts', { headers: ADMIN });
    check('… but the transcript is still there', t.body.users.find(x => x.user === 'rp').files.length === 1);

    // ── 7. ERASE ──────────────────────────────────────────────────────────────────────────────────
    await chat('testkey', 'codingprompt-333', 'CODEREPLY-333'); await chat('rpkey', 'rpprompt-444', 'RPREPLY-444'); await sleep(400);
    let sum = await j('/admin/api/private/summary', { headers: ADMIN });
    check('summary counts the log lines and transcript files', sum.body.logLines > 0 && sum.body.transcriptFiles === 1 && sum.body.transcriptBytes > 0 && sum.body.users.join() === 'rp', sum.text);
    check('erase needs an explicit confirm', (await j('/admin/api/private/erase', { method: 'POST', headers: ADMIN, body: '{}' })).status === 400 && exists(path.join(DATA, 'transcripts', 'rp')));
    r = await j('/admin/api/private/erase', { method: 'POST', headers: ADMIN, body: JSON.stringify({ confirm: true }) });
    check('erase succeeds and reports what it removed', r.status === 200 && r.body.ok && r.body.erased.logLines > 0 && r.body.erased.transcriptFiles === 1, r.text);
    all = await logs();
    check('after erase: no rp log lines left, the coding user\'s are untouched', !all.some(l => l.user === 'rp') && all.some(l => /CODEREPLY-333/.test(lineText(l))) && !JSON.stringify(all).includes('RPREPLY-444') && !JSON.stringify(all).includes('rpprompt-444'));
    check('after erase: the rp transcript folder is gone from the disk', !exists(path.join(DATA, 'transcripts', 'rp')));
    check('after erase: the rp key and its model still work (config is kept)', (await chat('rpkey', 'rpprompt-555', 'RPREPLY-555')).status === 200 && !!(await j('/admin/api/models', { headers: ADMIN })).body.models['rp-only-model']);
    await sleep(300);
    t = await j('/admin/api/transcripts', { headers: ADMIN });
    check('and a new transcript starts fresh', t.body.users.find(x => x.user === 'rp').files.length === 1);
    await stop(h);

    // ── 8. LOG_CONSOLE_TEXT=false silences the coding user's text too; QUIET_CONSOLE_USERS="" lets rp through ──
    h = boot({ LOG_CONSOLE_TEXT: 'false' });
    check('boot with LOG_CONSOLE_TEXT=false', await h.up);
    await chat('testkey', 'codingprompt-666', 'CODEREPLY-666'); await sleep(300);
    check('global switch: even the coding user\'s text stays out of stdout', !h.log.includes('CODEREPLY-666') && !h.log.includes('codingprompt-666') && /\[Q\] REQUEST/.test(h.log));
    check('… while the Admin log still has it', (await logs()).some(l => l.level === 'REPLY' && /CODEREPLY-666/.test(lineText(l))));
    await stop(h);
    h = boot({ QUIET_CONSOLE_USERS: '' });
    check('boot with QUIET_CONSOLE_USERS empty', await h.up);
    await chat('rpkey', 'rpprompt-777', 'RPREPLY-777'); await sleep(300);
    check('empty QUIET_CONSOLE_USERS: rp text is printed like everyone else\'s', h.log.includes('RPREPLY-777'));
    await stop(h);

    // ── 8b. USER_SHOW_PROMPT=false brings the old behaviour back: the raw prompt is Admin-only ──────────
    h = boot({ USER_SHOW_PROMPT: 'false' });
    check('boot with USER_SHOW_PROMPT=false', await h.up);
    await chat('rpkey', 'rpprompt-999', 'RPREPLY-999'); await sleep(300);
    const off = await j('/dashboard/api/logs', { headers: { Authorization: 'Bearer rpkey' } });
    check('USER_SHOW_PROMPT=false: the user sees their request lines but not their raw prompt', off.status === 200 && off.body.logs.length > 0 && !off.body.logs.some(l => l.level === 'PROMPT') && !off.text.includes('rpprompt-999'), off.text.slice(0, 160));
    check('… while the Admin still sees it', (await logs()).some(l => l.level === 'PROMPT' && /rpprompt-999/.test(lineText(l))));
    await stop(h);

    // ── 9. no RP_KEY: nothing changes, the button flag is inert ─────────────────────────────────────
    h = boot({ RP_KEY: '' });
    check('boot without RP_KEY', await h.up);
    await chat('testkey', 'codingprompt-888', 'CODEREPLY-888'); await sleep(300);
    u = await j('/admin/api/users', { headers: HIDE });
    check('no private user is configured', u.body.privateUsers.length === 0 && u.body.hiding === false && u.body.users.join() === 'Q', u.text);
    check('the hide header changes nothing', (await logs(HIDE)).some(l => /CODEREPLY-888/.test(lineText(l))));
    check('erase refuses when there is no private user', (await j('/admin/api/private/erase', { method: 'POST', headers: ADMIN, body: JSON.stringify({ confirm: true }) })).status === 400);
    check('the old rp key no longer works', (await chat('rpkey', 'x', 'y')).status === 401);
    check('no transcripts are written for the coding user', !exists(path.join(DATA, 'transcripts', 'Q')));
    await stop(h);
    h = boot({ RP_KEY: 'testkey' });
    check('RP_KEY equal to MY_KEY is ignored with a warning', (await h.up) && /RP_KEY ignored/.test(h.log));
  } catch (e) {
    failures++; console.log('FAIL test run threw — ' + (e && e.stack || e));
  } finally {
    if (h && h.child.exitCode === null) h.child.kill('SIGKILL');
    for (const d of [CODE, DATA]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
  }
  console.log(failures ? `\n${failures} FAILED` : '\nall private-user tests passed');
  process.exit(failures ? 1 : 0);
}
main();
