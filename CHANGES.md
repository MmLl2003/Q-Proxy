# Q-Proxy-improved Changelog

All modifications below were applied strictly inside `C:\Users\ML\Documents\GitHub\Q-Proxy-improved\` (leaving `C:\Users\ML\Documents\GitHub\Q-Proxy\` untouched).

---

## Changed Files

1. `server.js` — Phases 1 & 2 (runtime, SSE streaming, routing, security, persistence)
2. `models.json` — Phase 3 (catalog & limits alignment)
3. `public/admin.html` — Phase 4.1 (Admin & `/dashboard` UI fixes)
4. `package.json` — Phase 4.2 (`test` and `test:check` scripts)
5. `test/run-tests.js` — Phase 4.2 (`os.tmpdir()` isolation + regression tests)
6. `test/run-keepalive-tests.js` — Phase 4.2 (`os.tmpdir()` isolation + `<think>` keep-alive test)

---

## 1. `server.js`

### Phase 1 — Runtime, Streaming, Security & Routing
- **Null-prototype `MODEL_MAPPING` & safe CRUD (`loadModelsFromDisk`, `safeModelEntry`, `resolveModelChain`, `POST /admin/api/models`, `DELETE /admin/api/models/:id`, `POST /admin/api/sync/:provider/add`):**
  - Switched `MODEL_MAPPING` and scratch/bundle lookup maps to `Object.create(null)` and added `isReservedKey()` (`__proto__`, `constructor`, `prototype`) checks.
  - Hardened `validateHopShape()` to require non-empty string `model`/`provider` and guard against cycles (`> 50` hops or repeated object references).
  - Added in-memory rollback on `saveModels()` disk-write failure in `POST /admin/api/models` and `DELETE /admin/api/models/:id`.
- **SSE `<think>` keep-alive, CRLF framing & whitespace preservation (`/v1/chat/completions`):**
  - Separated `clearWaitOnly()` (stops queue-wait notices once upstream starts emitting `data:` lines) from `clearKeepAliveOnly()` (stops `: keep-alive` pings only once actual payload bytes are written to `res` via `writeChunk()`, `emitTail()`, or malformed-line passthrough). Long `<think>` phases no longer starve client keep-alive pings.
  - Split SSE chunks on `/\r?\n/` instead of `'\n'`.
  - Removed `.trim()` on `afterThink` (`thinkBuffer.slice(end + 8)`) so leading spaces/newlines after `</think>` are preserved.
  - Built synthetic `reasoningChunk` from `chunkMeta()` cleanly without spreading arbitrary upstream fields.
- **Non-streaming `choices[0]` guard & `INFLIGHT` cleanup:**
  - Guarded `choice0` and `message0.role || 'assistant'` consistently.
  - Ensured `INFLIGHT.delete(rid)` runs on non-streaming completion and early `clientGone` exit.
- **Per-hop `maxTokens` floor isolation (`resolveHopMaxTokens`, `hopHasRoomNow`, `makeAPICall`):**
  - Kept `clientRequestedTokens` separate from per-hop `maxTokens` floors so Hop 0's `maxTokens` (e.g. `262144`) no longer bleeds into subsequent fallback hops' `tpmLimit` checks or upstream payloads.
- **Error classification & fallback (`classifyError`, `hardClientError`):**
  - Mapped unpatterned `402` → `QUOTA`, unpatterned `410` → `NOT_FOUND`, and Literouter/cooldown `403` (when `AUTH_BODY_PATTERNS` does not match) → `RATE_LIMIT`, exempting `RATE_LIMIT` from `hardClientError` so fallback chains continue instead of aborting.
- **Quota accounting, Google normalization & multi-key rotation:**
  - Normalized Google model IDs via `normalizeGoogleModelId` in `googleWindowState`, `noteGoogleUse`, `reconcileGoogleTokens`, `pickGoogleKey`, `googleUsageSnapshot`, and `hydrateUsageStateFromDisk` (migrating legacy `models/...` keys).
  - Added `refund()` on `pickLiterouterKey` so client disconnects during Literouter's pre-send cooldown do not burn daily quota.
  - Keyed OpenRouter state by `envName` (`openrouterKeyStateByEnv`) while keeping `openrouterKeyState` array references intact for `/health` and `/admin/api/usage`.
  - Enabled multi-key attempt rotation (`configuredKeysForProvider`) on multi-key `openrouter` and `literouter` hops when `!unlimited` (keeping Google single-key per `handof.md`).
- **Security, event-loop, endpoint parity & detector fixes:**
  - Added boot warning when `MY_KEY` is unset.
  - Bounded `pruneFailMap()` (`FAIL_MAP_MAX = 2000`, pruning stale entries starting at `250`).
  - Merged `USER_BUNDLES.bundles[who]` into `/opencode.json` (matching `/v1/models`).
  - Converted `sendJsonGz()` from `zlib.gzipSync` to async `zlib.gzip`.
  - Added `.replace(/\./g, '-')` in `AUTO_DETECT_PAGE_URL.nvidia` and `maxRedirects: 0` on `/admin/api/detect/:provider`.

### Phase 2 — Persistence, GitHub Sync & State Hygiene
- **Generation-checked dirty tracking & atomic writes (`writeFileAtomic`, `usageSaveChain`):**
  - Replaced premature boolean resets (`usageStateDirty = false` / `usageCountsDirty = false`) with monotonic sequence counters (`usageStateSeq`/`usageStateSavedSeq`, `usageCountsSeq`/`usageCountsSavedSeq`) serialized via `usageSaveChain`, advancing saved sequences only after local atomic write + GitHub sync succeed (or sync is skipped).
  - Replaced direct `fs.writeFileSync` calls on config/state JSON files with `writeFileAtomic()` (`<file>.<pid>.tmp` + `fs.renameSync`).
- **Optional `GITHUB_USAGE_BRANCH`:**
  - Added `GITHUB_USAGE_BRANCH` (defaults to `GITHUB_BRANCH`) for both boot pull (`syncConfigFromGitHubOnBoot`) and state commits (`saveUsageState`), surfaced in `/admin/api/github-status` as `usageBranch`.
- **Limit table sync, `LIT_ID_RE`, dynamic `getLiterouterKnownModels()`, & `pruneHopWarnings()`:**
  - Updated `applyLimitTable()` to delete `h.dailyCap` when `freeDailyCap` is `null`.
  - Widened `LIT_ID_RE` to accept uppercase characters.
  - Replaced stale boot-time `LITEROUTER_KNOWN_MODELS` reads with `getLiterouterKnownModels()`.
  - Updated `pruneHopWarnings()` to prune warnings on non-active (`deprecated`) hops and run on boot hydration.

---

## 2. `models.json` (Phase 3)

- Stripped `models/` prefix on 3 active Google hops: `gemini-3.8-flash-g`, `gemini-3.7-flash-g`, `gemini-3.6-flash-g`.
- Synced 11 active Literouter `dailyCap` mismatches against `provider-limits.json`:
  - Set `dailyCap: 100` on `deepseek-flash-free-lr`, `deepseek-v3.2-free-lr`, `deepseek-v4-flash-cheap-free-lr`, `deepseek-v4-flash-free-lr`, `qwen3.6-27b-free-lr`, `magistral-small-free-lr`, `kimi-k2.7-code-cheap-free-lr`, `kimi-k2.6-cheap-free-lr`, `qwen3.8-27b-free-lr`.
  - Removed stale `dailyCap` on `deepseek-v4.1-flash-cheap-free-lr`, `deepseek-v4.1-flash-free-lr`.
- Deprecated 3 non-chat active entries: `google-lyria-3-pro-preview-or`, `meta-llama-llama-prompt-guard-2-86m-gq`, `meta-llama-llama-prompt-guard-2-22m-gq`.

---

## 3. `public/admin.html` (Phase 4.1)

- Isolated `PREFS_KEY` by mode (`USER_MODE ? 'qproxy-user-ui' : 'qproxy-ui'`).
- Cleared `#provider-reset-timer` on empty filter results and added `data-provider="__custom__"` + `applyCardCaps()` in the `__custom__` tab path.
- Added `refreshUsageAndWarnings()` to `startLogAutoRefresh()` on the 60s cadence.
- Added append-only incremental DOM updates in `renderLogs()` for tail-appended `asc` ungrouped logs.
- Synced `thinking[_-]?budget` into `DETECT_EFFORT_KEY_RE` and added Windows `cmd.exe` escaped-quote fallback in `extractRequestFromText()`.
- Removed unnecessary `renderHopList()` rebuilds on `tpmLimit` and `maxTokens` `change` events to preserve focus.
- Escaped `key` with `CSS.escape(key)` in `recomputeOptionList()`.
- Updated `mineSettingsHtml()` to hide disabled fields (`reasoningFieldEnabled[k] === false`), skip non-primitive/object values, and render `<select>` controls when `reasoningFieldOptions[k]` is present.
- Called `stripKeyFromUrl()` immediately on page load before `tryUnlock()`.
- Replaced `setInterval(..., 4000)` DOM polling in `#section-guide` with a debounced `MutationObserver`.

---

## 4. `package.json`, `test/run-tests.js`, `test/run-keepalive-tests.js` (Phase 4.2)

- Added `"test"` and `"test:check"` scripts to `package.json`.
- Isolated `test/run-tests.js` and `test/run-keepalive-tests.js` to run `server.js` inside an `os.tmpdir()` working copy instead of mutating live repository files.
- Added regression checks for null-prototype `MODEL_MAPPING["constructor"]`, reserved ID refusal, `</think>` trailing whitespace preservation, `402`/`410` fallback, `maxTokens` isolation across fallbacks, and `<think>` keep-alive streaming.

---

## Verification

- **Original repository (`C:\Users\ML\Documents\GitHub\Q-Proxy`):** Untouched (`git status -s` clean).
- **Syntax & JSON checks:** `node --check` passed on `server.js`, `test/run-tests.js`, and `test/run-keepalive-tests.js`; `JSON.parse` passed on `models.json` and `package.json`; inline `<script>` syntax check passed on `public/admin.html`.
- **Isolated HTTP & Keep-Alive Suites (`%TEMP%\qproxy-verify`):**
  - `node test/run-tests.js` — `ALL PASS` (exit `0`).
  - `node test/run-keepalive-tests.js` — `all keep-alive tests passed` (exit `0`).
  - `test/ui/run-ui-tests.js` (requires `jsdom` in `test/ui`) was not executed.

---

## 5. Persistent data folder (`DATA_DIR`) — for hosts with a volume (e.g. Railway)

- `server.js`: new `DATA_DIR` env var. When set and writable, the nine state files (`models.json`, `usage-state.json`, `provider-limits.json`, `defaults.json`, `reasoning-schemas.json`, `model-presets.json`, `model-cards.json`, `user-names.json`, `user-bundles.json`) live there instead of next to `server.js`. Missing files are seeded once from the code copy and never overwritten. An unusable `DATA_DIR` logs an `ERROR` and falls back to the old behaviour. `reasoning-vocab.json` and `public/` still come from the code folder.
- `server.js`: save results from a disabled GitHub sync now carry `persistent: true` when on a data folder; `/admin/api/github-status` reports `persistentDisk` and `dataDir`; the boot warning and startup log line no longer claim edits are lost when a volume is in use.
- `public/admin.html`: the "edits will be LOST" banner and the three "GitHub sync is off" messages show "saved to the persistent disk" when `persistentDisk` is true.
- `test/run-datadir-tests.js` (new, wired into `npm test`): seeding, saves landing in `DATA_DIR`, shutdown flush of `usage-state.json`, survival across a "redeploy", no overwrite of existing files, unset behaviour unchanged, and the unusable-path fallback (24 checks).
- `README.md`: new `DATA_DIR` subsection under Persistence. `DEPLOY-RAILWAY.md` (new): step-by-step runbook for deploying to Railway.
- Verified: `node test/run-tests.js` (461 PASS, 0 FAIL), `node test/run-keepalive-tests.js`, `node test/run-datadir-tests.js` all pass; `node --check` and inline-`<script>` syntax check on `admin.html` pass.

---

## 6. Admin log viewer: fold INFO, fold by the level word, per-block markdown

- `public/admin.html`: **INFO lines can be folded** (arrow and word), so the "⏳ still waiting for … to start answering" lines no longer have to stay open. They fold to one line, are not part of the jump-arrow sections, and are included in **Collapse all** (**Expand all** opens everything).
- `public/admin.html`: **clicking the level word** (INFO / THINK / REPLY / PROMPT) folds and unfolds the block, not only the small arrow.
- `public/admin.html`: **per-block `MD` button** on PROMPT, THINK and REPLY blocks (not INFO / WARN / ERROR). Off by default; each block remembers its own state across refreshes; the button hides while a block is folded. When on: `*italic*`, `**bold**`, `***both***`, `~~strike~~`, `` `code` ``, `"speech"` / `“speech”` (highlighted), `# headings`, `- lists`, `> quotes`, fenced code blocks and `---`. Text is HTML-escaped before formatting, so nothing in a prompt or reply can inject markup; a line whose formatting would mis-nest is shown plain. Colours: `--md-act` (actions) and `--md-say` (speech) at the top of the new CSS block.
- `test/ui/run-ui-tests.js`: 23 new checks (section 2b). Verified: renderer unit cases (21), UI suite 241 pass / 2 fail. The 2 failures ("User activity" chips and "View as") fail identically on the original repo and are unrelated.

---

## 7. Private roleplay key, Hide RP, quiet console, transcripts, Erase

- `server.js`: `RP_KEY` / `RP_NAME` add a second unlimited client key (solo mode) tagged with its own name. Ignored with a warning if it equals `MY_KEY` / `USER1_KEY` or the name is invalid. Unset = no change.
- `server.js`: **Hide** — `X-QP-Hide: 1` on an Admin request makes `/admin/api/{users,models,logs,user-bundles,usage,warnings,hop-behavior,inflight,transcripts}` leave the private user out (tagged lines, lines of its requests, untagged lines naming `[rp]` or a model private to it alone, bundles and events, usage rows, warnings, hop rows). `/admin/api/users` also reports `privateUsers` and `hiding`.
- `server.js`: **quiet console** — `QUIET_CONSOLE_USERS` (default: the RP name) / `LOG_CONSOLE_TEXT=false` skip the per-message previews, the `[CHUNK]` lines and the THINK / REPLY console copies. Admin log unchanged.
- `server.js`: **transcripts** — `TRANSCRIPT_USERS`, `TRANSCRIPT_MAX_MB`, `TRANSCRIPT_FULL_PROMPT`; JSONL per user per UTC day under `DATA_DIR/transcripts`; `GET /admin/api/transcripts`, `GET /admin/api/transcripts/:user/:file[?format=txt]` (strict name checks), size cap pruning.
- `server.js`: **erase** — `GET /admin/api/private/summary`, `POST /admin/api/private/erase {confirm:true}` (log lines + transcript folder of the private user; config kept).
- `public/admin.html`: header **Hide RP / Show RP** button (remembered, sent on every Admin call), **Logs → Roleplay data** panel (list, Read, download .txt / .jsonl, Erase with a counted confirmation).
- `test/run-private-tests.js` (new, in `npm test`): 56 checks. `test/ui/run-private-ui-tests.js` (new): 24 checks. Found and fixed while writing them: an untagged "saved model <private model>" log line leaked through Hide.
- `README.md`, `DEPLOY-RAILWAY.md`: documented.

---

## 8. Users see their own PROMPT block

- `server.js`: `logVisibleToUser` now lets a user see the PROMPT entry of their own requests (before: Admin only). Still only their own lines, still no DEBUG lines, still no provider / routing details. `USER_SHOW_PROMPT=false` restores the old behaviour.
- `test/run-tests.js`: the "view as Q" check now expects the user's own PROMPT. `test/run-private-tests.js`: rp sees its own prompt and reply in `/dashboard`, nothing of the coding user's (and the reverse); `USER_SHOW_PROMPT=false` hides it again while the Admin still sees it.
- `server.js` + `public/admin.html`: every Admin log entry now carries a sequence number (`seq`) and the Admin page includes it in a line's fold key. Before, two lines with the same request id, level and millisecond (e.g. boot-time INFO lines) shared one fold state, so folding one folded its twin. Found by the INFO-fold UI check failing intermittently.
