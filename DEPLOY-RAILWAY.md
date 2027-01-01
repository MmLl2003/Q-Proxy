# Deploy Q-Proxy to Railway (Free plan, persistent volume)

Runbook for a coding agent (or a human). Goal: Q-Proxy running on Railway with its state on a volume
(`DATA_DIR=/data`), GitHub sync **off**, Render left untouched until the owner says otherwise.

> Commands marked *(from memory)* are Railway CLI usage that was not re-checked when this file was written.
> If one fails, run `railway --help` / `railway <command> --help` and read https://docs.railway.com — the docs win.

## Rules

1. **Never print, log, echo or commit a secret** (`MY_KEY`, `ADMIN_KEY`, any `*_API_KEY`, `*_KEY_n`, tokens).
   Secrets go straight into Railway variables from a local `.env` the owner provides. Make sure `.env` is in `.gitignore`.
2. **Do not touch the Render service** (no deleting, suspending, redeploying, editing env). The owner does that after cutover.
3. Stop and ask if a step needs a login, a browser approval or a payment method. The Free plan needs **no card**.
4. Stay inside Railway's Free plan. Do not upgrade the plan or add paid services (no Postgres service, no extra replicas).

## What the owner does once (the agent cannot)

- Creates the Railway account (no card) and either runs `railway login` or gives the agent a Railway token.
- Creates a local `.env` with the values from Render's Environment tab: `MY_KEY`, `ADMIN_KEY`, and every provider key
  (`NIM_API_KEY`, `GOOGLE_API_KEY` or `GOOGLE_KEY_1…`, `OPENROUTER_KEY_1…`, `LITEROUTER_KEY_1…`, `ZAI_API_KEY`, `GROQ_API_KEY`,
  `MEGANOVA_API_KEY`, `RADEON_API_KEY`/`AMD_API_KEY`, `CROWLLM_API_KEY`, `USER1_KEY`… — whatever Render has). Copy them exactly.
- Does **not** copy `GITHUB_TOKEN` / `GITHUB_REPO` (sync stays off on Railway).
- Adds `RP_KEY` (a NEW second client key for roleplay — invent a long random one) and `DEBUG_STREAM_CHUNKS=false` to the `.env`. Optional: `RP_NAME` (default `rp`).

## Steps

1. **Get the latest state.** `git pull` in the repo. Admin edits made on Render live in GitHub commits; the files in the
   code folder (`models.json`, `usage-state.json`, `defaults.json`, …) become the one-time seed for the volume.
2. **Sanity check locally:** `npm ci` (or `npm install`), then `npm test` — expect all suites to pass.
3. **Create the project and service.** `railway init` then `railway up` *(from memory)*, or connect the GitHub repo in the dashboard
   (owner action). Node 22.x is declared in `package.json` (required for `node:sqlite`); the start command is `npm start` (`node server.js`).
4. **Add a volume** mounted at `/data` (Free plan allows one 0.5 GB volume): `railway volume add --mount-path /data` *(from memory)*
   or Dashboard → service → Volumes.
5. **Set variables** (values from `.env`, never printed): all keys from `.env`, plus `DATA_DIR=/data`.
   Do not set `PORT` (Railway sets it). Do not set `GITHUB_TOKEN`/`GITHUB_REPO`.
   e.g. `railway variables --set "DATA_DIR=/data"` *(from memory)*.
6. **Generate a public domain** for the service (`railway domain` *(from memory)* or Dashboard → Settings → Networking).
7. **Check the boot log** (`railway logs`): it must contain `DATA_DIR=/data — state is saved here; first boot, copied in: …`
   and must **not** contain `is not usable` or `will NOT survive`. If `is not usable` appears, the volume mount path is wrong.

## Verify (replace `$URL`, `$MY_KEY`, `$ADMIN_KEY`; do not paste real values into logs)

```bash
curl -s  $URL/health                                              # {"status":"ok"}
curl -s  -H "Authorization: Bearer $MY_KEY" $URL/v1/models | head -c 300
curl -sN $URL/v1/chat/completions -H "Authorization: Bearer $MY_KEY" -H "Content-Type: application/json" \
     -d '{"model":"<a model id from /v1/models>","messages":[{"role":"user","content":"say hi"}],"stream":true}'
curl -s  -H "X-Admin-Key: $ADMIN_KEY" $URL/admin/api/github-status   # expect "persistentDisk":true,"dataDir":"/data"
```

**Roleplay key check** (only if `RP_KEY` is set):
1. Send one request with `MY_KEY` and one with `RP_KEY`; both must work. In `/admin` the Logs show both users as chips, and a **Hide RP** button is in the header.
2. `railway logs` must show the `[rp] REQUEST …` line but NONE of the roleplay prompt or reply text.
3. Logs -> Roleplay data lists today's transcript; Read shows the exchange. Click Hide RP: its lines disappear everywhere; click again: back.
4. Do NOT click "Erase roleplay data" as part of testing.

**Persistence test** — this is the whole point:
1. In the Admin panel (or `POST /admin/api/presets`) make one small, harmless edit. The message should say it was saved to the persistent disk.
2. Redeploy: `railway redeploy` *(from memory)* or push a no-op commit. Confirm the edit is still there and the boot log says
   nothing was copied in (`first boot, copied in` must be absent on the second boot).
3. Leave the service idle for 10+ minutes (Free services sleep). Send a request: expect a slow first reply while it wakes, then normal speed.
   Confirm usage counters in `/admin/api/usage` were not reset.

## Cutover (owner's call)

- Owner points clients at the new Railway domain, keeps Render running until the new service has handled real traffic for a day or two.
- After that the owner suspends the Render service (this also stops its periodic `usage-state.json` snapshot commits to the repo).

## Watch the bill

Free plan = $5/month of usage credit, no card. Egress is $0.05/GB and shares that credit with CPU/RAM; when the credit runs out
Railway stops the services until the next cycle. After 48 hours, check the Railway usage page and report the dollar figure per day.
Rough estimate when this file was written: about $2–2.50/month if the service never slept; measure, don't trust it.
