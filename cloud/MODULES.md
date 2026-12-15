# PiPlayer Cloud — module guide for package authors

Read this together with `README.md` (see "Accounts" and "Limits and design notes"); the
accounts rules every module follows are in "Accounts" below. Everything below exists and is tested
(`npm test`, `npm run e2e`). Your module plugs in by replacing its stub; do not change the
scaffold files (`index.js`, `router.js`, `util.js`, `db.js`, `auth.js`, `audit.js`,
`pages/layout.js`, `pages/login.js`, `pages/setup.js`, `pages/signup.js`, `pages/forgot.js`) without telling the scaffold owner.

## Running things

| what | command |
|---|---|
| install | `npm install` (wrangler 4, vitest 4, @cloudflare/vitest-pool-workers 0.22 — dev deps only) |
| unit/integration tests | `npm test` (vitest inside workerd; migrations applied automatically by `test/apply-migrations.js`) |
| local D1 migration | `npm run migrate:local -- --persist-to <your scratch>/state` |
| dev server | `npm run dev -- --port <your port> --persist-to <your scratch>/state` (later flags override the script's `--port 8787`; the script passes throwaway `SESSION_SECRET`/`SETUP_TOKEN` via `--var`) |
| e2e | `python e2e/run_e2e.py --port <your port> --persist-to <dir>` (starts + migrates + kills wrangler dev itself; append your checks to `CHECKS`); feature suites live beside it (`run_upload_e2e.py`, `run_operator_e2e.py`, `run_player_e2e.py`, `run_alerts_e2e.py`, `run_tunnel_e2e.py`) |
| deploy check | `npm run deploy:dry` (never plain `deploy` from a package) |

**Ports / persist-to rule:** every agent runs `wrangler dev` on its own assigned port and with
`--persist-to <its scratch subfolder>/state`, never the default `.wrangler/state`, so local
D1/R2 files never collide. Kill your dev server in a `finally` (`taskkill /PID <pid> /T /F`);
wrangler respawns workerd if you only kill the child — kill the `node` parent.

`compatibility_date` is `2026-08-22`: the newest date the workerd bundled with
vitest-pool-workers 0.22 accepts (a later date makes `npm test` fail to boot).

## Request flow (`src/index.js`)

Ahead of everything below: a GET or HEAD over plain http whose path is not under `/api/` answers
301 to the same address on https, with no cookie and no database read, unless the hostname is
local (`localhost`, `127.0.0.1`, `[::1]`, or a name ending in `.test` or `.localhost`: the dev
server and the tests) or the server was started for plain http (`PIPLAYER_INSECURE_COOKIES=1`,
which `npm run dev` and every e2e runner pass and production never does: `wrangler dev` shows the
worker the route's host, not a local one, unless it is given `--local-upstream`, and
`e2e/run_e2e.py` and `run_upload_e2e.py` start theirs without it). A browser on http does not
keep the Secure session cookie, so a sign-in there would look like a wrong password. The device
API is answered over http as before: a Pi calls it at whatever address its card holds, and a 301
would turn its POSTs into GETs (`test/https_redirect.test.js`).

1. `/static/*` → `env.ASSETS.fetch` (public/ is the assets root: `/static/style.css` = `public/style.css`).
2. `db.assertMigrated(env)` — once per isolate; `meta.schema_version` missing or below
   `db.SCHEMA_VERSION` → a plain-English 500 naming `npm run migrate:remote` on every
   request, `/api/health` included (`npm run deploy` runs `migrate:remote` first).
3. Router match. No route → 404 `{"detail":"Not Found"}`; path matches but not the method → 405
   with an `Allow` header; a `:param` with a broken percent sequence → 400 `{"detail":"malformed path"}`.
   `/openapi.json`, `/docs`, `/redoc` are therefore 404 for free — do not register them.
4. `ctx` is built (below).
5. Non-`/api/` paths: `auth.loadSession(ctx, {create})` — `create` only for the anonymous forms
   (`GET /login`, `/signup`, `/forgot`, `/reset`, and `/setup` while no user exists; `ANON_FORMS`) (an anonymous 1 h session + cookie so the form has a CSRF
   token; `createSession` prunes expired rows in the same batch); every other
   request just reads the cookie, so a cookieless `GET /dashboard` redirects without a D1
   write. Then for any method other than GET/HEAD/OPTIONS:
   no logged-in user (session expired, logged out elsewhere, user deleted) and the path is not
   one of those forms → 303 `/login?expired=1` (the login page shows "Your session expired;
   please sign in again"); a `/login`, `/signup`, `/forgot` or `/reset` POST whose cookie carried no
   live session → 303 to that path with `?expired=1` (a fresh form instead of a JSON 403); otherwise `auth.requireCsrf(ctx)` (403
   `{"detail":"CSRF token missing or invalid"}`). Then the first-run gate: while `users` is
   empty every path except `/setup` → 303 `/setup`.
   `/api/` paths: the session is only *read* (`loadSession(ctx, {create:false})`) so
   `/api/media` can accept a logged-in browser; bearer auth is the handler's job (for
   `/api/link/:token/...` the token in the path is the key: Upload links below).
6. `await handler(ctx)` → Response. Cookies queued in `ctx.cookies` are appended.
7. Errors: a thrown `Response` is returned as-is (that is how `requireUser` redirects);
   `HttpError` → `{"detail"}` with its status; a D1 constraint error nobody mapped → 409
   `"conflicts with an existing record or references one that does not exist"` (like
   main.py's IntegrityError handler); anything else → `console.error` + 500
   `{"detail":"internal server error"}`. Outside `/api/`, when the request's `Accept` includes
   `text/html`, the `HttpError` and the 409 fallback are rendered through `layout()` instead
   (message in the alert box, a Back link to the same-origin referer); the device API always
   gets the JSON. `GET /setup` with a bad token renders a "not set up yet" card at 403.
8. `withSecurityHeaders`: every response gets `X-Content-Type-Options: nosniff`,
   `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, `Content-Security-Policy:
   default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src https:; frame-ancestors 'none'` and
   `Strict-Transport-Security: max-age=31536000`; `html()` adds `Cache-Control: no-store`.
   The CSP forbids inline `<script>`, inline `style` attributes, `on*=` handlers and
   `javascript:` links: behaviour goes in `public/app.js`, styles in `public/style.css`.

`scheduled` dispatches on `event.cron`: `*/5 * * * *` (`alerts.CRON`) runs `alerts.evaluate(env)`
in a try/catch; `0 3 * * *` calls `housekeeping(env)` of every module that exports one, each in its
own try/catch. Locally: `wrangler dev --test-scheduled` then `GET /__scheduled?cron=0+3+*+*+*`
(or `cron=*/5+*+*+*+*`). The entry module may only export handlers: keep constants elsewhere.

## ctx

```js
{
  request,           // Request
  env,               // bindings: DB (D1), MEDIA (R2), ASSETS, PIPLAYER_* vars, SESSION_SECRET, SETUP_TOKEN
  exec,              // ExecutionContext (exec.waitUntil)
  url,               // new URL(request.url); url.searchParams for query strings
  params,            // {name: string} from ':name' segments (strings! use idParam())
  user,              // {id, username, role} or null
  session,           // {id, user_id, csrf, expires_at} or null
  csrf,              // the session's CSRF token (string) — null only on /api/ requests without a session
  ip,                // CF-Connecting-IP header or null
  cookies,           // Set-Cookie strings to append (auth.js fills it; you normally never touch it)
  form(),            // Promise<FormData>, memoised (the CSRF check already read it; reading again is free);
                     //   malformed body → 400. Use util.str(form, "name") for string fields.
  settings(),        // Promise<settings object>, memoised: db.loadSettings(env, user.id), the signed-in account's own; every key in db.SETTING_KEYS, see the Settings table below
}
```

## Router (`src/router.js`)

```js
export function register(router) {
  router.get("/devices", devicesPage);                       // add(method, pattern, handler)
  router.post("/devices/:device_id/assign", devicesAssign);  // ':param' segments → ctx.params.device_id
  router.put("/library/upload/:id/part/:n", uploadPart);
}
```
`router.add(method, pattern, handler)`; `get/post/put` are shorthands. Patterns are literal except
`:name` (one segment, URL-decoded). First registered match wins; order in `index.js` MODULES is
pages first then api/media/uploads. HEAD matches GET routes. `isApiPath(path)` = `/api` or `/api/...`.

## util.js

| helper | semantics |
|---|---|
| `class HttpError(status, detail, headers?)` / `fail(status, detail)` | throw → JSON `{"detail"}` response with that status |
| `esc(v)` | HTML-escape `& < > " '`; null/undefined → `''`. Every interpolation goes through it |
| `json(data, status=200, headers={})` | JSON Response |
| `redirect(location, status=303)` | redirect Response (also throwable) |
| `html(body, status=200, headers={})` | `text/html; charset=utf-8` Response (layout() uses it) |
| `str(form, name, fallback='')` | string field of a FormData (File/missing → fallback) |
| `intField(value, field)` | `''`→null, non-integer → 400 `"<field> must be an integer"` (web._form_int) |
| `floatField(value, field, msg?)` | `''`→null, non-finite/junk → 400 (`msg` or `"<field> must be a number"`) |
| `idParam(value, field='id')` | path param must be `\d+` else 400 `"<field>: value is not a valid integer"` (FastAPI int converter) |
| `normalizeHhmm(v)` | `'7:05'`/`'07:05'` → `'07:05'`, invalid → null (schedules.normalize_hhmm) |
| `isoDate(v)` | real `YYYY-MM-DD` → same string, else null |
| `isoDateField(v, field)` | `''`→null, bad → 400 `"<field> must be a date in YYYY-MM-DD form"` |
| `jsonObject(request)` | body as a JSON object or 400 `"body must be a JSON object"` |
| `nowUtc(date?)` | `'YYYY-MM-DD HH:MM:SS'` UTC (same shape as sqlite `datetime('now')`) |
| `parseDbUtc(v)` | DB timestamp string → Date (UTC) or null |
| `wallClock(tz, date?)` | `{year, month, day, hour, minute, second, weekday (0=Mon..6=Sun), zone}` in `tz` — schedules evaluate on this |
| `zoneOffsetMinutes(tz, date?)` | numeric UTC offset in minutes |
| `localTime(v, tz)` | DB timestamp → `'2026-09-14 15:03 PDT'` (Jinja `local` filter) |
| `serverTimeIso(tz, date?)` | `'2026-09-14T15:03:07-07:00'` (manifest `server_time`) |
| `zoneName(tz)` | `'PDT'` |
| `isValidTimeZone(tz)` | IANA check via Intl, then `Intl.supportedValuesOf("timeZone")` (settings page): `UTC` and `Etc/*` pass, short names like `EST` / `MST` / `PST` are rejected |
| `ipBucket(ip)` | the throttle key for an address: IPv4 as is, IPv6 collapsed to its /64 (`2001:db8:0:1::/64`), `'-'` when unknown (login failures, enrollment, device codes) |
| `ageText(seconds)` / `ageSeconds(dbValue)` | `'12 s ago'`, `'3 min ago'`, `'2 h ago'`, `'5 d ago'`, `'never'` |
| `randomToken(nbytes=32)` | `secrets.token_urlsafe` equivalent (device tokens, ids) |
| `b64url`, `fromB64url`, `hex`, `sha256Hex(string|bytes)`, `utf8Len(s)` | encoding bits |
| `envInt(env, name, fallback)`, `envFloat(...)` | parse a `PIPLAYER_*` var |

## db.js

All take `env` (not ctx) so housekeeping can use them too.

| helper | semantics |
|---|---|
| `all(env, sql, ...params)` | rows array |
| `first(env, sql, ...params)` | first row or null |
| `run(env, sql, ...params)` | `{changes, last_row_id}` |
| `batch(env, [[sql, ...params], ...])` | one D1 batch = one transaction; returns the per-statement D1 results |
| `isConstraintError(e)` | UNIQUE/FK/CHECK violation (map it to a friendly 409/404 in your route; unmapped ones become the generic 409) |
| `assertMigrated(env)` | the once-per-isolate schema guard |
| `loadSettings(env, ownerId)` / `loadSettingsFor(env, ownerIds)` (Map id -> settings, one statement) / `defaultSettings(env)` / `saveSetting(env, ownerId, key, value)` / `settingStatement(ownerId, key, value)` (for `batch`; null deletes) / `SETTING_KEYS` | an account's settings (`account_settings`, see Settings below) |
| `enrollmentKey(env)` / `generateEnrollmentKey(env, replace)` | the one site-wide setting (`settings.enrollment_key`) |
| `cameraConfigBump(ownerId, atLeast=0)` / `bumpCameraConfigVersion(env, ownerId)` | raise an account's `camera_config_version` (above `atLeast`: a projector moving accounts must not land on a version its Pi already applied) |
| `pruneAuditLog(env, days)` | used by audit.housekeeping |

Positions/orderings: keep the Python `ORDER BY position, id` style; D1 is SQLite, the schema is the
same, so the SQL from web.py/api.py ports verbatim (`?` placeholders, `datetime('now')`).

## auth.js

| helper | semantics |
|---|---|
| `hashPassword(pw)` | `pbkdf2$100000$<salt b64url>$<hash b64url>` (WebCrypto PBKDF2-SHA256); >1024 bytes → HttpError 400 |
| `verifyPassword(pw, hash)` | constant-time; false for any malformed hash |
| `passwordProblem(pw)` | `''` when OK, else the 400 message (`< 6 chars` / `> 1024 bytes`). Use it in users create/password/setup |
| `emailProblem(email)` | `''` when OK, else the message: one `@` with something either side, no whitespace or control characters, at most `MAX_EMAIL_CHARS` (254). /signup and `POST /users/:id/email` use it; `users.email` is unique case-insensitively |
| `MIN_PASSWORD_CHARS`, `MAX_PASSWORD_BYTES`, `MAX_USERNAME_CHARS` (64, the login form's cap), `PASSWORD_TOO_SHORT_MSG`, `PASSWORD_TOO_LONG_MSG`, `CSRF_ERROR`, `ROLES` | constants |
| `timingSafeEqual(a, b)` | strings or bytes |
| `burnPasswordCheck(pw)` | equalises timing when the username does not exist |
| `loadSession(ctx, {create=true})` | fills `ctx.session/user/csrf` (index.js does this; you never call it) |
| `createSession(ctx, userId)` / `rotateSession(ctx, userId)` / `destroySession(ctx)` | login rotates, logout destroys; cookie `piplayer_session=<id>.<hmac>` HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=1209600 (`ANON_SESSION_MAX_AGE` 3600 for anonymous); every insert also deletes the expired rows; `Secure` is dropped only with `PIPLAYER_INSECURE_COOKIES=1` (dev/e2e command lines) |
| `flashRedirect(ctx, location, message, kind='ok')` | Flask-style one-shot notice: a 60 s `piplayer_flash` cookie (`kind` 'ok' \| 'error' \| 'warn') that `layout()` shows once in the alert box on the next page and clears. Use it after a POST instead of `?saved=1`-style query strings |
| `currentUser(ctx)` | `ctx.user` |
| `requireUser(ctx)` | user or **throws** `redirect('/login')` |
| `requireRole(ctx, 'editor'|'admin')` | user or 303 `/login` / 403 `{"detail":"requires editor role"}`; ranks viewer < editor < admin |
| `csrfToken(ctx)` | `ctx.csrf` (the layout emits it; `csrfInput(ctx)` for forms) |
| `requireCsrf(ctx)` | header `X-CSRF-Token` or form field `csrf_token`; index.js already applies it to every non-`/api/` unsafe request, JSON and raw-body endpoints included (so fetch/PUT callers must send the header) |
| `loginLockedFor(env, ip, username, max?, seconds?)` / `recordLoginFailure` / `clearLoginFailures` | D1 `login_failures`; 5 failures for one ip+username in 30 s → seconds remaining; also `LOGIN_IP_MAX_FAILURES` (20) from one ip under any username in the same window, and `LOGIN_USER_MAX_FAILURES` (20) for one username from anywhere in `LOGIN_USER_WINDOW_SECONDS` (600). The ip is `util.ipBucket` (IPv4 as is, IPv6 as its /64); rows are kept 10 minutes. `POST /api/enroll` reuses it with username `ENROLL_KEY` and `ENROLL_MAX_FAILURES` (10) / `ENROLL_LOCK_SECONDS` (60), exempt from the per-username ceiling |
| `deviceFromHeader(ctx)` | `{id, device_id, name, playlist_id, group_id, owner_id, content_owner, ...}` for `Authorization: Bearer <token>` (`content_owner`: the account whose content it plays, accounts.contentOwnerSql); 401 `"Missing bearer token"` / `"Invalid device token"`. The path `device_id` must equal `row.device_id` else 403: your check |
| `operatorFromHeader(ctx)` | `{token_id, token_name, id, username, role}` for `Authorization: Bearer p5k_<32 urlsafe>` (api_tokens, looked up by SHA-256 hex, `timingSafeEqual` on the stored hash); 401 `"Missing bearer token"` / `"Invalid API token"`. Role is the caller's check (`GET /api/operator/enrollment` wants admin: the key it returns can enroll any device id; `api.flasherOperator` wants editor+) |
| `newApiToken()` / `apiTokenHash(token)` / `touchApiToken(env, id)` | mint `p5k_` + 32 chars; SHA-256 hex; stamp `last_used_at` at most once per `API_TOKEN_USED_AUDIT_HOURS` (returns true when it did, so the caller audits `api_token_used` then) |
| `issueApiToken(ctx, userId, name, details?)` | mint + insert an `api_tokens` row and audit `api_token_created` (`{name, ...details}`, never the token); returns `{id, token}` for the one-time display. The Settings and Users pages and the device-code sign-in all go through it |
| `requireSetupToken(ctx, token)` | 403 unless equal to `SETUP_TOKEN` |
| `hasUsers(env)` | cached once true |
| `housekeeping(env)` | expired sessions + throttle rows + `password_resets` rows older than a day |

## audit.js

`await audit.log(ctx, action, targetType=null, targetId=null, details=null, user=undefined, owner=undefined)`:
user defaults to `ctx.user`; pass `null` for `login_failed`; `owner` is the account the row is
about (`audit_log.owner_id`, migration 0016), by default the acting user's own; pass the
projector's `owner_id` for a row about a projector (so an admin's action on another account's
projector shows in that account's log) and `null` for a row about no account (only admins read
those); `details` is JSON-encoded when
non-empty by `audit.pyJson()` (Python `json.dumps` text: `{"a": 1, "b": [1, 2]}`, non-ASCII as
`\uXXXX`, so the Details column matches the CMS); `ip` = `CF-Connecting-IP`. Never throws. Action/target names are exactly web.py's:
`login`, `login_failed`, `logout`, `upload_media`, `delete_media`, `restore_media`, `empty_trash` (`{files}`), `create_playlist`,
`playlist_add_item`, `playlist_add_items` (`{added, media_ids}`), `playlist_set_duration`,
`playlist_set_picture_duration` (`{duration, items}`), `playlist_duplicate` (`{from, name}`),
`playlist_reorder`, `playlist_remove_item`, `media_rename` (`{from, to}`),
`playlist_rename`, `playlist_delete`, `register_device`, `device_assign_playlist`,
`device_set_group`, `device_regen_token`, `device_delete`, `device_send_command`,
`device_schedule_create`, `device_schedule_update`, `device_schedule_delete`, `group_create`, `group_assign_playlist`,
`group_delete`, `user_create`, `user_signup` (`{username, email, role}`), `user_set_role`, `user_set_password`, `user_set_email`, `user_delete`,
`password_reset_requested`, `password_reset_mail_failed`, `password_reset` (target the user; never the token)
(`user_delete` carries `{media_deleted, projectors_signed_out}` when either is non-zero)
(+ new: `group_rename` (`POST /groups/:id/rename`, `{name}`), `playlist_remove_items` (the
editor's Remove selected, `POST /playlists/:id/items/delete`, `{item_ids, removed}`),
`device_pause_alerts` and `device_resume_alerts` (`POST /devices/:id/alerts`, migration 0020),
`user_set_password` and `user_set_email` with the user as their own target from `/account` (every
role: current password, then a new password or email), `settings_update`, `enrollment_key_rotated`, `device_enrolled`, `device_reenrolled`
(`renamed_from` when the name changed), `device_enroll_capped` (a new device id refused by the
20-per-hour cap), `device_rename` (the Devices-page Rename form, `{name}`), `device_update_all`
(fleet button: `{command, queued}`), `device_update_reported` (user null: the player's post-update
report `{device_id, ref, ok, message}`), `device_tunnel_rotated`, `camera_access_updated`; the
feature sections below list theirs). `login_failed` carries the real account name or
`(no such user)`, never what was typed. `audit.clientIp(ctx)` is exported too.

`/audit` (`pages/audit.js`, any role) lists newest first with `?limit=` (1..1000), `?action=`
(one action name, the select above the table) and `?before=<id>` (the "older" link's cursor, so
a human row stays reachable once the machine rows outnumber the tail). It shows the rows about
the reader's own account and the reader's own actions (`audit.auditScope`: `owner_id = me OR
user_id = me`), plus for admins the rows about no account (`owner_id IS NULL`); the dashboard's
tail uses the same scope.

## pages/layout.js

```js
import { layout, csrfInput, alertBox, APP_NAME } from "./layout.js";
return layout(ctx, { title: "Devices", content, status: 200, message: "", messageKind: "error", scripts: ["/static/sortable.min.js"] });
```
`layout()` is a plain function (not middleware): it wraps `content` (already-escaped HTML) in
base.html's shell: `<meta name="csrf-token">`, the Projection5000 wordmark, the nav with active
states (`Users` for admins only, `Settings` for editors and admins; below 1000px the nine links collapse behind the
menu button, `style.css`), the user badge + logout form, the message slot
(`alertBox`), then `scripts` and `/static/app.js`. An empty `message` is filled once from the
`piplayer_flash` cookie a `flashRedirect()` left (then cleared). No nav when `ctx.user` is null
(login/setup; those go through `authPage()` in `pages/login.js`, which passes
`bodyClass: "login-body"` and wraps the card in the `.auth-stage` decoration + `.auth-wrap`; the
card starts with `authBrand()`). Titles render as `"<title> — Projection5000"`. Put `${csrfInput(ctx)}` inside **every**
`<form method="post">`. `public/style.css` is the Python CMS stylesheet verbatim plus a short
cloud-only block at the end (upload queue, settings panel); edit the block, not the copy.

`public/app.js` provides: the delegated `data-confirm` submit listener (no inline `onsubmit`);
`data-autosubmit` on a `<select>` replaces `onchange="this.form.submit()"` (goes through
`requestSubmit`, so confirm + CSRF apply); `window.piplayer.postJson(url, body)` (JSON POST with
the CSRF header, rejects on a login redirect); and the playlist reorder Sortable init for
`<tbody id="sortable-body" data-playlist-id="N">` rows with `data-item-id` + `.drag-handle`
+ `.position-cell` (include `/static/sortable.min.js` via `scripts`). `data-readonly` disables it.

## Conventions

```js
// src/pages/groups.js
import * as audit from "../audit.js";
import * as auth from "../auth.js";
import * as db from "../db.js";
import { esc, fail, idParam, intField, redirect, str } from "../util.js";
import { csrfInput, layout } from "./layout.js";

async function groupsCreate(ctx) {
  const user = auth.requireRole(ctx, "editor");            // viewer → 403, anonymous → 303 /login
  const form = await ctx.form();                            // CSRF already verified by index.js
  const name = str(form, "name").trim();
  if (!name) fail(400, "Enter a name");                     // 400 {detail}
  let id;
  try {                                                     // the account's own row; names are unique per account
    id = (await db.run(ctx.env, "INSERT INTO device_groups (owner_id, name, legacy_name) VALUES (?, ?, ?)",
      user.id, name, accounts.uniqueKey())).last_row_id;
  } catch (e) {
    if (db.isConstraintError(e)) fail(409, "A group with that name already exists");  // friendly 409, about its own group only
    throw e;
  }
  await audit.log(ctx, "group_create", "group", id, { name });
  return redirect("/groups");
}

async function groupsAssign(ctx) {
  const user = auth.requireRole(ctx, "editor");
  const groupId = idParam(ctx.params.group_id, "group_id");
  const pid = intField(str((await ctx.form()), "playlist_id"), "playlist_id");
  // another account's id answers exactly like a missing one
  if (!(await accounts.ownRow(ctx.env, "device_groups", groupId, user.id))) fail(404, "Group not found");
  if (pid !== null && !(await accounts.ownRow(ctx.env, "playlists", pid, user.id))) fail(404, "Playlist not found");
  ...
}

export function register(router) {
  router.get("/groups", groupsPage);
  router.post("/groups", groupsCreate);
  router.post("/groups/:group_id/assign", groupsAssign);
}
```

- Read-only pages: `auth.requireUser(ctx)`; writes: `auth.requireRole(ctx, "editor")`;
  Users page, enrollment key, `/authorize`: `"admin"`; `/settings` is editor+ (each account's
  own). Every query of an account's things is scoped to it (`WHERE owner_id = ?` with
  `ctx.user.id`, `accounts.ownRow`, `pages/devices.requireDevice` for projectors), admins
  included; only the Devices page lists every projector for an admin. A device token (the Token /
  install block, `New token`) is shown to the editors and admins of the projector's own account;
  viewers read.
- After a POST, answer with `auth.flashRedirect(ctx, location, message, kind)` (kind `ok` |
  `error` | `warn`), never a `?saved=1`-style query string; `layout()` shows it once.
- Validate before touching the DB; 400 for malformed, 404 for missing rows, 409 for conflicts
  with a friendly message, never sqlite text. Path ids: `idParam(ctx.params.x, "x")`.
- Every timestamp you render: `localTime(value, (await ctx.settings()).timezone)`.
- Device API (`/api/*`): `const dev = await auth.deviceFromHeader(ctx); if (dev.device_id !== ctx.params.device_id) fail(403, "...")`.
- Library modules (`manifest.js`, `schedules.js`) export functions + an empty `register`.
- Housekeeping: export `housekeeping(env)`; keep it idempotent.
- No console noise except `console.warn` for failed logins and `console.error` for real failures.

## Password reset (`pages/forgot.js`, migration 0011)

`GET/POST /forgot` and `GET/POST /reset` are anonymous forms like `/signup` (same auth card; a
signed-in user is sent to `/dashboard`). `POST /forgot` takes `who` (username exactly, or email matched case-insensitively), is throttled 5 per address per 10 minutes under `auth.FORGOT_KEY` (429) and
always answers the same 200 card ("If that account has an email address on file, a reset link is
on its way. It works for 30 minutes."). With an address on file and fewer than `RESETS_PER_HOUR`
(3) rows in the last hour it retires the account's earlier links (`expires_at = now`), inserts a
row with the sha256 of a 32-byte token and `expires_at = now + 30 minutes`, and sends
`{from: MAIL_FROM var || no-reply@photogen5000.com, to, subject, text}` (the link on
`PIPLAYER_PUBLIC_BASE_URL` or the request origin) through `env.EMAIL` (`[[send_email]] name = "EMAIL"`;
`forgot.mail.send` is the test hook, consulted first). A missing binding or a throwing send is
logged and audited as `password_reset_mail_failed`, the card is the same. `GET /reset?token=` renders
the new-password form for a live (unused, unexpired) token, else "This link has expired or was
already used." with a link to `/forgot` (400). `POST /reset` re-checks the token, applies
`passwordProblem` and the match, then in one batch sets the hash, marks the account's open rows
used and deletes every session of the user, audits `password_reset` and `flashRedirect`s to
`/login`. Plan facts: Workers Free sends only to Email Routing destination addresses verified in
the Cloudflare dashboard; any address needs Workers Paid with Email Sending and the domain
onboarded (the `wrangler.toml` comment).

## Settings (`account_settings` table, `/settings` page)

Every account has its own settings (migration 0016: `account_settings(user_id, key, value)`, a
row only for what was set; `db.loadSettings(env, ownerId)` fills the rest with the defaults). A
projector follows its content account's (its owner's; the site admin's for an ownerless one), so
its zone, intervals, update release and window, camera pattern and alert thresholds are its
account's. `/settings` is editor+ and edits the signed-in account's own rows. The old
`settings` table keeps the two site-wide keys, `enrollment_key` (its panel is shown to admins
only) and `site_admin_id` (accounts.js), plus the rows from before migration 0016, which only the
worker from before it reads (a later migration may remove them).

| key | default | used by |
|---|---|---|
| `timezone` | `UTC` (IANA name, validate with `isValidTimeZone`) | every rendered timestamp, `server_time`, schedule evaluation. A stored value that no longer validates reads as `UTC` and `loadSettings` adds `timezone_problem` (the stored string, <= 64 chars) so the Settings page can warn |
| `screenshot_interval` | `PIPLAYER_SCREENSHOT_INTERVAL` (60) | manifest `screenshot_interval_seconds`, stale badge (`> 3 ×`) |
| `camera_interval` | `PIPLAYER_CAMERA_INTERVAL` (10, min 5) | manifest `camera_interval_seconds`, camera snapshot stale badge (`> 3 ×`) |
| `default_image_duration` | `PIPLAYER_DEFAULT_IMAGE_DURATION` (10) | effective duration of images |
| `enrollment_key` (site-wide, `settings` table) | random 32-byte urlsafe token, generated on first use by `db.enrollmentKey` (never from env) | `POST /api/enroll` (the flasher fetches it live through `GET /api/operator/enrollment`, admin tokens only, and writes it to each card); the admins' `/settings` shows it and `POST /settings/enrollment/rotate` (admin) replaces it (`db.generateEnrollmentKey`) |
| `enroll_group_id` / `enroll_playlist_id` | none (int or null; a deleted row or another account's reads as none) | applied to the account's device on its first `POST /api/operator/devices` (the site admin's for `POST /api/enroll`, whose devices have no owner) only |
| `default_playlist_id` | the account's own "Default" playlist (created at sign-up, on the Users page, at `/setup` and by migration 0016: `accounts.ensureDefaultPlaylist`; int; null only once its row is gone: `loadSettings` reads a value that is not one of the account's own playlists as null) | the account's Default playlist: `uploads.uploadComplete` appends a new media row of a Library upload to it unless the upload picked another playlist or none (a link upload joins none: Upload links below; same transaction, `upload_media` audit row carries `playlist`); `manifest.pick_playlist` serves it as the last fallback for the account's projectors (source `site-default`, the manifest string kept for the players, shown as "via default playlist") after schedule → device default → group default; `projector_want` ignores it (auto mode follows schedules and assigned playlists only, or every projector would stay on); `/playlists` badges it and `POST /playlists/:id/delete` refuses it with 400; `/settings` moves it (must name one of the account's playlists; an omitted field keeps it) |
| `player_release` | `PIPLAYER_PLAYER_RELEASE` (`main`); git tag/branch/sha, `db.isGitRef` (alphanumeric first char, `[A-Za-z0-9._/-]`, no `..`, <= 100) | manifest `update.release`: what `update-player` checks out on the Pi |
| `auto_update` | `PIPLAYER_AUTO_UPDATE` (`off`); `off` or `nightly` (`db.AUTO_UPDATE_MODES`) | manifest `update.auto` |
| `auto_update_window` | `PIPLAYER_AUTO_UPDATE_WINDOW` (`03:00-05:00`); `HH:MM-HH:MM` Pi time (the Pi evaluates it on its own clock, set to the site zone at flash time), may wrap midnight (`db.UPDATE_WINDOW_RE`) | manifest `update.window` |
| `wyze_camera_pattern` | `{device_name}` (`db.isCameraPattern`: 1-100 printable chars; `{device_name}` / `{device_id}` substituted) | the Wyze camera name a device gets unless it overrides it (`pages/devices.wyzeCameraName`) |
| `camera_config_version` | 0; `db.bumpCameraConfigVersion` (+1) on any Wyze / pattern / per-device camera-source change | manifest `camera_config_version`: the player refetches `GET /api/camera-config` when it differs from the one it applied |
| `alert_offline_minutes` | 10 (`db.isAlertOfflineMinutes`: integer 1-1440; never below the Devices page's 180 s) | `alerts.conditions`: a device whose last sync is older is `offline` |
| `alert_repeat_minutes` | 240 (`db.isAlertRepeatMinutes`: integer 0-10080; 0 = never) | an alert still open this long after its last notification is sent again |
| `alert_email` | `''` (`db.parseEmails`: one or more addresses, comma-separated; the row is deleted when empty) | email channel destinations (`ALERT_MAIL` binding, sender `alerts.EMAIL_FROM`) |
| `alert_webhook_url` | `''` (`db.isWebhookUrl`: absolute https, no credentials, <= 2048) | webhook channel |
| `projector_lead_minutes` / `projector_idle_minutes` | 3 / 10 (`db.isProjectorMinutes`: integer 0-1440; a junk row reads as the default) | manifest `projector.want` (`manifest.projector_want`): on from `lead` minutes before the next schedule rule starts, off once nothing has been active for `idle` minutes. Stored (and audited) only when the form posts them |

**Remote updates (feature C).** `pages/devices.COMMANDS` gains `update-player`, `update-os`,
`update-all` (per-device buttons under Actions, each with a `data-confirm`); `POST /devices/update-all`
(editor+, form field `command` in `FLEET_COMMANDS`, default `update-player`) queues that command
for every device that is not already waiting for the same one (one `INSERT ... SELECT ... WHERE NOT
EXISTS`), audits `device_update_all` and flashes "Update queued for <n> devices" (a warn notice
when nothing was new). The daemon
that starts after the update script ran reports once through `GET /api/sync/:id?update_status=<json>`
(`{ref, started, finished, ok, message, previous_version}`; `api.storeUpdateStatus`): stored in
`devices.last_update_at` (the report's `finished`, else now) / `last_update_ok` (1/0) /
`last_update_message` (<= 200) / `last_update_ref` (<= 100), audited `device_update_reported`; a value
that is not a JSON object is ignored so the sync never fails on it. `pages/devices.updateStatus(d, tz)`
renders it under the facts: `p.update-status.muted.small` "Update ok ..." or `.alert.error.update-status`
"Update failed ..." (ref, age + local time, message). A save of `/settings` that omits the three update
fields keeps their current values (older callers only post the four site fields).

**Operator API tokens** (`api_tokens`, migration 0003): each editor's and admin's own tokens
live in the "My API tokens" panel of their `/settings`. `POST /settings/tokens` (`name`, 1-60 chars) mints
`p5k_<32 urlsafe chars>`, stores only its SHA-256 hex and renders the page with the plaintext
once (no redirect, so the secret never sits in a URL); `POST /settings/tokens/:id/revoke` deletes
the caller's own token (404 for anyone else's). The Users page does the same for any admin or
editor: `POST /users/:user_id/tokens` (400 for a viewer) and `POST /users/:user_id/tokens/:id/revoke`
(404 unless the token belongs to that user). On the Users page a password reset also deletes
that user's other sessions (their tokens keep working until revoked), the last-admin guard sits
inside the UPDATE / DELETE statement, and creating, deleting or re-roling a user calls
`cloudflare.syncAccess` (an account's own address stands in for its camera operator list while
it has no alert email set, and a deleted account's projectors move to the site admin's list),
flashing "..., but the camera access list could not be updated" on an error. Deleting a
user deletes their library (the R2 objects first, `accounts.mediaKeys`), playlists, groups,
settings and secrets with the account; their projectors stay, with no owner and new tokens (signed out), and the site admin
can be neither deleted nor demoted (`accounts.SITE_ADMIN_KEPT`). `GET /api/operator/enrollment` with
`Authorization: Bearer p5k_...` (token owner must be an admin, else 401: the key it returns can
enroll any device id; an editor's token exists but gets 401 here) answers
`{console_url, enrollment_key, groups: [{id, name}], playlists: [{id, name}], timezone,
wyze_configured}` (the token holder's own groups, playlists, zone and `wyze_configured` =
`secrets.wyzeConfigured`: its Wyze email and password are set). Audit:
`api_token_created`, `api_token_revoked` (both carry the name, never the token) and
`api_token_used` at most once per hour per token (`last_used_at`).

**Flasher sign-in and per-account projectors** (`api.js`, flasher v0.7.0+; migration 0009 adds
`devices.owner_id` REFERENCES users ON DELETE SET NULL, NULL = no owner). `POST /api/operator/login`
(no auth, JSON `{username, password, hostname}`) is `/login` without the session: the 64-char
username cap (400), reserved names answer as a wrong password without a row, `loginLockedFor` /
`recordLoginFailure` on ip+username (429 + `Retry-After`), `burnPasswordCheck` for unknown names,
audit `login_failed` with `source: "flasher"`; a good password mints `issueApiToken` named
`SD Flasher on <hostname>` (`device_codes.cleanHostname`, details `{source: "flasher", hostname}`)
and answers `{token, username, role}`; a viewer gets 403 "This account can only view; ask an
admin to make it an editor" and no token. `api.flasherOperator` guards the two bearer endpoints
(editor+, the same 403 for a viewer's token, `touchApiToken` + `api_token_used`):
`GET /api/operator/me` -> `{username, role, console_url, timezone, wyze_configured, groups, playlists}` (the account's own)
and `POST /api/operator/devices` `{device_id, name, pi_model?}` (validation as `/api/enroll`,
`pi_model` cut to 64) -> `api.registerDevice`, shared with `enroll`: a new id is INSERTed with
`owner_id` = the token's user and that account's enroll defaults (201 `{device_id, token, cms_url,
owner, created: true}`, audit `device_registered` `{device_id, name, owner, group_id?, playlist_id?}`);
a known id gets a NEW token, name and `pi_model`, `owner_id` set when it was NULL
(`accounts.reassignDevice`: what it pointed at of the site admin's goes unless it is the caller's
too) (200 `created: false`, audit `device_reregistered` with `renamed_from`), but only the caller's
own or, for an admin's token or the enrollment key, an ownerless one: otherwise 409 "A projector
with that ID belongs to another account; pick another name" (device ids are global: the one thing
an account learns about another). The new-id cap and `tryProvisionDevice` apply as for enroll. `GET /api/operator/enrollment`
and the device-code flow stay for flashers before v0.7.0.

**Device-code sign-in** (`device_codes.js`, table `device_codes`, migration 0004): how the SD flasher
gets a token without anyone pasting one. `POST /api/operator/device-code` (no auth, optional JSON
`{hostname}`, stripped of control/format/invisible characters (`\p{C}`) and cut to 46 chars, else
"unknown PC") answers `{device_code (43 urlsafe
chars), user_code (6 chars from `BCDFGHJKLMNPQRSTVWXZ23456789`, no vowels or 0/O/1/I),
verification_url (<base>/authorize, `installBaseUrl`), expires_in: 600, interval: 3}`; only the
SHA-256 hex of `device_code` is stored, with the hostname and the caller's address
(`util.ipBucket`: the IPv4 address or the IPv6 /64). More than 20 codes from one address within
an hour → 429; claimed, denied and expired rows keep counting until they are an hour old.
`GET /authorize` (admin only, like the enrollment endpoint the token unlocks; no nav item: the
flasher opens `verification_url?code=<user_code>`; an anonymous visitor with a `?code=` is sent to
`/login?next=/authorize?code=...` and lands back here after signing in, `login.js` accepts only a
same-origin path as `next`) shows the code form (`?code=` prefilled; case and the display
hyphen `XXXX-XX` do not matter) or, for a live pending code, "Sign in the SD Flasher on <hostname>?"
with the requesting address, how long ago it asked, the admin's own address, and Approve / Deny.
`POST /authorize` (CSRF; fields `code`, `action` = approve | deny; any other
action → 303 back to the GET) approve calls `issueApiToken` for the signed-in user with the name
`SD Flasher on <hostname>` (audit `api_token_created` details `{name, source: "device-code"}`) and
parks the plaintext in `token_plain_until_claimed`; deny sets `denied` and audits
`device_code_denied` `{hostname}`; an unknown, answered or
expired code re-renders the form with an error (400). `POST /api/operator/device-token`
`{device_code}` → 428 `{status: "pending"}` | 200 `{token, username}` exactly once (the parked
token is cleared; a concurrent poll loses on the UPDATE's row count) | 410 `{status: "expired" | "denied"}`
(an approved token nobody claimed is deleted then). Codes expire 10 minutes after
`created_at`; rows stay an hour for the IP cap and are pruned by `prune(env)` (= `housekeeping`,
also run before every new code) together with any unclaimed token, so `api_tokens` never keeps an
orphan. Tests: `test/device_codes.test.js`.

Other limits stay env vars: `PIPLAYER_MAX_UPLOAD_BYTES` (5 GiB), `PIPLAYER_MAX_SCREENSHOT_BYTES`
(5 MiB), `PIPLAYER_MAX_CAMERA_BYTES` (2 MiB), `PIPLAYER_AUDIT_RETENTION_DAYS` (365),
`PIPLAYER_VERIFY_SHA_MAX_BYTES` (8 MiB, the Workers Free CPU budget: `POST /library/upload/:id/complete`
re-hashes a stored object up to that size and refuses a mismatch with 400, deleting the object;
on Workers Paid add `[limits] cpu_ms = 300000` to `wrangler.toml` and raise the var so multi-GB
videos are verified too. Files above it keep the browser's hash and the `upload_media` audit row carries `sha_verified: false`). Read them with `envInt(env, name, fallback)`.
Optional `PIPLAYER_PUBLIC_BASE_URL`: when set, the Devices install snippet prints it as `CMS_URL`
and drops the "edit it if this Pi reaches the CMS another way" note (`pages/devices.installBaseUrl`).

## Schema (`migrations/0001_init.sql`)

Identical to `cms/app/db.py` (users, media, playlists, playlist_items, device_groups, devices
incl. `last_error`, device_schedules, device_commands incl. `delivery_count`, audit_log, all
CHECKs/FKs/indexes) plus:

- `settings(key PK, value)`
- `sessions(id TEXT PK, user_id → users ON DELETE CASCADE (NULL = anonymous), csrf, created_at, expires_at)`
- `login_failures(id, ip, username, at INTEGER unix seconds)`
- `uploads(id TEXT PK, user_id, key, upload_id, name, size, sha256, media_type, duration_seconds, width, height, parts JSON '[]', received, created_at)`
- `meta(key PK, value)` with `schema_version = 1`

`migrations/0002_camera.sql` (schema_version 2) adds to `devices`: `last_camera_at TEXT`,
`camera_error TEXT` (player's last camera capture error, NULL = healthy) and `camera_live_url TEXT`
(validated https URL or NULL). `migrations/0003_automation.sql` (schema_version 3) adds
`api_tokens(id, user_id → users ON DELETE CASCADE, name, token_hash UNIQUE, created_at, last_used_at)`,
rebuilds `device_commands` (rename-copy-drop, rows and ids kept, index recreated) so its CHECK admits
`reboot`, `force-sync`, `restart-mpv`, `update-player`, `update-os`, `update-all`, `projector-on`,
`projector-off` and `ir-learn:%` (E reuses this, never rebuild again), and adds to `devices`:
`last_update_at TEXT`, `last_update_ok INTEGER`, `last_update_message TEXT`, `last_update_ref TEXT`;
for E: `projector_control TEXT NOT NULL DEFAULT 'none'` (CHECK none | broadlink | cec),
`projector_ir_codes TEXT` (JSON `{power_on, power_off, input_hdmi1}` base64 packets or NULL),
`broadlink_host TEXT`, `projector_power_mode TEXT NOT NULL DEFAULT 'manual'` (CHECK manual | auto),
`projector_power_state TEXT`, `projector_error TEXT`; for G: `tunnel_id TEXT`, `tunnel_hostname TEXT` (the
Cloudflare Tunnel id and public hostname; the token is never stored).
`migrations/0004_device_codes.sql` (schema_version 4) adds `device_codes(device_code_hash PK,
user_code UNIQUE, hostname, ip, user_id → users ON DELETE CASCADE, token_plain_until_claimed, created_at,
approved_at, denied)` + `idx_device_codes_ip(ip, created_at)` for the flasher sign-in.
`migrations/0005_pi_model.sql` (schema_version 5) adds to `devices`: `pi_model TEXT` (the board
from /proc/device-tree/model, trimmed to 64 chars) and `camera_supported INTEGER` (1 / 0, whether
the camera bridge can run there); NULL = unknown or an old player that does not send them.
`migrations/0006_indexes.sql` (schema_version 6) adds `idx_media_sha256` UNIQUE on
`media(sha256)` and the partial UNIQUE `idx_alerts_one_open` on `alerts(device_id, kind) WHERE
closed_at IS NULL`; before the indexes it heals a database that already holds duplicates itself
(playlist items re-pointed to the oldest media row per sha256, repeats inside a playlist and the
duplicate rows deleted, all but the newest open alert per (device, kind) closed; the header
comment has the SELECTs that show what it will touch). `migrations/0007_command_undeliverable.sql` adds
`device_commands.undeliverable INTEGER NOT NULL DEFAULT 0` (backfilled from
`result LIKE 'undeliverable:%'`): the Devices page reads the badge from this flag, which only the
console's own close in `manifest.pending_commands` sets, instead of from a result text a player
can also post. `migrations/0008_login_failures_index.sql` (schema_version 8) adds
`idx_login_failures_user(username, at)` for the per-account login ceiling.
`migrations/0009_device_owner.sql` (schema_version 9) adds `devices.owner_id` (see Flasher
sign-in). `migrations/0010_default_playlist.sql` (schema_version 10) adds no columns: it inserts
the `Default` playlist when no playlist of that name exists, writes its id to
`settings.default_playlist_id` (INSERT ... SELECT, so a re-run changes nothing) and appends
every media row that is in no playlist to it in upload order, after its last item.
`migrations/0011_password_reset.sql` (schema_version 11) adds `users.email` (nullable; the partial
UNIQUE index `users_email_lower` on `lower(email)`) and `password_resets(id, user_id → users ON
DELETE CASCADE, token_hash UNIQUE, created_at, expires_at, used_at, ip)` + `idx_password_resets_user`.
`migrations/0012_device_decode_mode.sql` (schema_version 12) adds to `devices`: `decode_mode TEXT`
(what mpv is decoding with, `software` when nothing) and `play_rate REAL` (1.0 = real speed), both
reported on every sync and kept with COALESCE when a player omits them; a sync that carries `decode_mode`
but no `play_rate` (or no `drop_rate`, 0014) clears that figure, which the player could not measure.
`migrations/0013_device_frame_pacing.sql` (13) adds `display_fps REAL`, `video_fps REAL` and
`dropped_frames INTEGER`, `0014_device_decoder.sql` (14) `mpv_hwdec TEXT` and `drop_rate REAL`,
`0015_device_render_profile.sql` (15) `mpv_profile TEXT`, all on `devices`.
`migrations/0016_accounts.sql` (schema_version 16) makes every account its own space (see
Accounts below): `owner_id → users` on `media`, `playlists`, `device_groups` (ON DELETE CASCADE)
and `audit_log` (SET NULL); `playlists.name` / `device_groups.name` renamed `legacy_name` (keeps
the old site-wide UNIQUE on a value nobody sees: D1 cannot rebuild a table others point at) and
a new `name`, UNIQUE per account (`idx_playlists_owner_name`, `idx_device_groups_owner_name`);
`idx_media_sha256` replaced by `idx_media_owner_sha256` on `media(owner_id, sha256)`;
`account_settings(user_id, key, value)` and `account_secrets(user_id, name, value, updated_at)`;
`idx_audit_log_owner` and `idx_audit_log_user`. Its data steps record the site admin
(`settings.site_admin_id`, the lowest-id admin; nothing on a database without users, for
`/setup`), give everything from before to it, copy every setting but `enrollment_key` and every
secret to that account (the old rows stay for the worker from before the migration, which serves
until the new one is deployed), set `audit_log.owner_id` to the acting user, create a Default
playlist for every other user, and clear (with an audit row each) a projector's playlist, group
and schedule rules that belong to another account than its content account. Nothing else is
deleted. `test/migrations.test.js` runs it on seeded data, including the old worker's reads.

`migrations/0017_upload_links.sql` (schema_version 17) adds
`upload_links(id, user_id → users ON DELETE CASCADE, name, token_hash UNIQUE, created_at, last_used_at)`
and `idx_upload_links_user` (Upload links below). Nothing else changes, so the worker from before
it keeps serving between `migrations apply` and `wrangler deploy`.

`migrations/0018_upload_link_projectors.sql` (schema_version 18) adds
`devices.in_upload_links` (INTEGER NOT NULL DEFAULT 1, 0 or 1): whether the account's upload links
list the projector (Upload links below). Every existing projector stays on.

`migrations/0019_media_trash.sql` (schema_version 19) adds `media_trash(id, owner_id → users ON
DELETE CASCADE, media_id, the media columns, places, deleted_at)` with `idx_media_trash_owner
(owner_id, deleted_at)`, the Library's Recently deleted (`pages/library.js`: `places` is a JSON
array of `{playlist_id, position, override}`, position being the file's index in that playlist's
order), and `idx_playlist_items_media` on `playlist_items(media_id)`: a media delete (Library, an
account) looked a file's items up by a full scan. Nothing else changes, so the worker from before
it keeps serving between `migrations apply` and `wrangler deploy`.

`migrations/0020_device_alerts_paused.sql` (schema_version 20) adds `devices.alerts_paused`
(INTEGER NOT NULL DEFAULT 0, 0 or 1; Alerts below) and `idx_media_trash_filename` on
`media_trash(filename)`, so an upload init (`uploads.js`, which checks its stored name is not one
waiting in Recently deleted) and Devices and the Dashboard naming a now-playing file in Recently
deleted (`pages/devices.visibleDevices`) each take one indexed read. It also adds
`idx_devices_playlist` on `devices(playlist_id)` and `idx_device_schedules_playlist` on
`device_schedules(playlist_id)`: the Playlists list counts what plays each playlist
(`device_count`, `schedule_count`) and a playlist delete looks the same rows up, an indexed read
each. Nothing else changes, so the worker from before it keeps serving between `migrations apply`
and `wrangler deploy`.

`migrations/0021_device_kind.sql` (schema_version 21) adds `devices.kind` (TEXT NOT NULL DEFAULT
'pi', `'pi'` or `'computer'`; Computers as loopers below). Every existing row is a Pi, and so is
every row the worker from before it makes, so that worker keeps serving between `migrations
apply` and `wrangler deploy`.

`migrations/0022_projection_map.sql` (schema_version 22) adds to `devices`: `map_warp TEXT` (the
warp JSON, NULL = none), `map_calibration TEXT` (the Map page's own JSON for rebuilding its
camera-to-projector mesh) and `map_supported INTEGER` (1 / 0 / NULL, like `camera_supported`; 0 for
every computer, which plays in a browser that no shader reaches); and `map_sessions(device_id PK →
devices ON DELETE CASCADE, started_by → users ON DELETE SET NULL, expires_at, rev, calibrate_seq,
live, pi_seen_at, pi_state, pi_error, output_w, output_h, frames, sequence)`, one Map session per
projector (Projection mapping below). Nothing else changes, so the worker from before it keeps
serving between `migrations apply` and `wrangler deploy`.

`db.js` exports `SCHEMA_VERSION` (21) and `assertMigrated` compares `meta.schema_version`
to it: every migration ends with the `schema_version` write and bumps the constant to match.
The test harness applies every file in `migrations/` in order
(`vitest.config.js` readD1Migrations + `test/apply-migrations.js`), so a new migration needs no wiring.
A test that needs an older schema applies part of `env.TEST_MIGRATIONS` to the empty
`MIGRATION_DB` / `FRESH_DB` bindings instead (`test/migrations.test.js`, `test/data_fixes.test.js`).

Foreign keys are enforced by D1. Add columns with a new `migrations/000N_*.sql`, never by editing 0001.

## Secrets (`secrets.js`, table `account_secrets`, migration 0016; `secrets` before it)

Each account's credentials (its Wyze account, its Twilio login). `set(env, ownerId, name, value)`
(empty deletes) / `get(env, ownerId, name)` / `getMany(env, ownerId, names)` / `names(env, ownerId)`
(a Set of the names whose value still decrypts: the "set / not set" badges) /
`wyzeConfigured(env, ownerId)` / `wyzeConfiguredFor(env, ownerIds)` (Map, one statement). Values
are AES-256-GCM under a key HKDF-derived from `SESSION_SECRET` (info `p5k-secrets`,
`secrets.HKDF_INFO`): written as `v2:<iv b64url>:<ciphertext b64url>` with `<account id>/<name>`
bound as additional data, so a value copied into another account's row does not decrypt; a `v1:`
value (bound to the name only) is one migration 0016 moved over from the old site-wide table,
read as is and rewritten as v2 by the nightly `secrets.housekeeping`. `encrypt` / `decrypt(env,
name, ...)` stay v1 for the per-device RTSP URL (name `rtsp:<device_id>`). A tampered value or one
written under another `SESSION_SECRET` reads as null (never throws), so rotating that secret reads
as "not set". Nothing renders a plaintext: the only reader is `GET /api/camera-config` (device
bearer), which serves the projector's own account's Wyze login. `/setup` adopts rows still in the
old `secrets` table (`accounts.adoptOrphans`).

**Camera zero-config (feature D).** `/settings` panel "Wyze account" (the account's own):
`POST /settings/wyze` (editor+) with `wyze_email`, `wyze_password`, `wyze_api_id`, `wyze_api_key` (each: filled replaces,
empty keeps; <= 500 printable chars) and `wyze_camera_pattern`; `POST /settings/wyze/clear` deletes
the four. Both bump `camera_config_version` when something changed and audit
`wyze_settings_update` (`{field: "set"}`, the pattern's value) / `wyze_settings_cleared`.
Devices row "Camera" `<details>` gains `POST /devices/:id/camera-source` (editor+): `camera_source`
`''` = the account's default (row NULL; wyze when the projector's account has a Wyze login, else none) | `none` | `wyze` | `rtsp`
(`pages/devices.CAMERA_SOURCES`), `camera_rtsp_url` (`rtsp://` / `rtsps://`, required for rtsp),
`camera_wyze_name` (<= 100, empty = pattern); the RTSP URL is stored encrypted with
`secrets.encrypt(env, "rtsp:<device_id>", url)` in `devices.camera_rtsp_url` (a plaintext row
from before is served as is until the nightly housekeeping encrypts it; an undecryptable one reads as none) and never
rendered back; an unchanged save does not bump; audit
`device_set_camera_source` (source, name, `camera_rtsp_url: "set"`, never the URL). A rename
(`POST /devices/:id/rename`, editor+, audit `device_rename`; a re-enrollment under a new name
does the same) bumps it too, since the pattern may derive from `{device_name}`. A device with
`camera_supported = 0` renders "Camera is not supported on this Pi model." instead of the
forms and its `cameraConfig()` answers `{source: "none", version}`.
`GET /api/camera-config/:device_id` (own device bearer; `pages/devices.cameraConfig`) answers
`{source: "none", version}` | `{source: "rtsp", rtsp_url, version}` | `{source: "wyze", version,
wyze: {email, password, api_id, api_key, camera}}`; wyze without an account and rtsp without a
URL both fall back to none. Audited `camera_config_fetched` at most once a day per device
(`devices.camera_config_audited_at`).

## Alerts (feature F, `alerts.js`, table `alerts`, migration 0003)

`alerts(id, device_id -> devices ON DELETE CASCADE, kind, opened_at, closed_at, notified_at)`:
one open row (`closed_at NULL`) per (device, kind). `conditions(deviceRow, settings, now)` returns
the active kinds (`alerts.KINDS`): `offline` (last_seen_at older than `alert_offline_minutes`,
never below `OFFLINE_AFTER_SECONDS`; a device that never synced has none; while offline no other
kind is evaluated, so those alerts neither open nor close), `mpv-down` (player_status),
`screenshot-stale` (last_screenshot_at set and more than 3 x screenshot_interval older than the
last sync: measured against the sync, not the clock), `sync-error`
(last_error), `update-failed` (last_update_ok = 0), `camera-error`, `projector-error`. A device
whose `alerts_paused` is 1 (migration 0020: the card's Pause alerts / Resume alerts,
`POST /devices/:id/alerts` with `paused` 1 or 0, editor+, audit `device_pause_alerts` /
`device_resume_alerts`) has none: pausing closes its open rows at once, a row `evaluate` closes for
it stays out of the digest, `pages/devices.isFault` never counts it, and its rows on /alerts carry
an `alerts paused` badge.
`evaluate(env, now)` (the `*/5` cron; `now` is injectable for tests) opens a row (`INSERT OR
IGNORE` against `idx_alerts_one_open`, so an overlapping run cannot open a second) + audits
`alert_opened` (target device_id, `{kind}`), closes + audits `alert_closed` when the condition
clears, and re-announces an open row when `alert_repeat_minutes` (> 0) have passed since
`notified_at`; each projector is judged by its content account's settings (`loadSettingsFor`)
and its events are grouped per account; then one `digest(events, timezone)` per account
(`{subject, text}`: ALERT / RECOVERED / STILL OPEN lines, times through `localTime` in that
account's zone) goes to every channel that account configured (`configured(env, settings,
ownerId)`), returning `{opened, closed, repeated, sent, errors}` summed over the accounts. The
`alert_opened` / `alert_closed` / `alert_notify_failed` rows are about the projector's or the
channel's account. A
channel failure is `console.error`ed and audited `alert_notify_failed` (target the channel,
`{error}`), never retried: `notified_at` is stamped once the digest has been sent (whether or not
a channel failed); a run that throws before the digest leaves its rows unstamped and the next run
announces them as ALERT.

Channels (`send(env, settings, channel, msg, ownerId)` -> null or an error string, never throws):
`email` = the `ALERT_MAIL` send_email binding (`wrangler.toml [[send_email]]`; `rawEmail()` builds
the RFC 5322 text, one `EmailMessage` per address; "not configured" when the binding is absent,
which the Settings page shows as a badge), `webhook` = `POST` JSON `{site, title, text, content,
message}` (`webhookPayload`; Slack / Discord / ntfy read one of those), `sms` = Twilio
`POST /2010-04-01/Accounts/{sid}/Messages.json` with basic auth and `From`/`To`/`Body` (`smsBody`,
<= 600 chars); the four `alerts.TWILIO_NAMES` are the account's `account_secrets`; a Twilio error that quotes a
phone number is reported with `(number hidden)`. Both HTTP channels use
`AbortSignal.timeout(10 s)`. `sendTest(env, settings, channel, username, ownerId)` is the "Send
test" button.

Pages: `/settings` panel "Alerts" (the account's own): `POST /settings/alerts` (editor+;
thresholds, addresses, URL; Twilio password inputs replace when filled / keep when empty; audit
`alert_settings_update` with credentials as `"set"`; a changed email list is pushed to the Access
policy of the account's tunnelled projectors through `cloudflare.syncAccess(ctx, ownerId)`, and
its error, if any, is flashed after "Saved, but ..."),
`POST /settings/alerts/twilio/clear`, `POST /settings/alerts/test`
(`channel` in `alerts.CHANNELS`, 400 otherwise; flashes "Test <channel> alert sent." or
"Test alert failed: <channel>: <why>"; audit `alert_test_sent`). `/alerts` (`pages/alerts.js`, any role)
lists the open rows and the last 100 recovered of the reader's own projectors
(`pages/devices.contentClause`; admins too); the dashboard's fourth card links there with the
same open count; "Alerts" sits in the nav for every role. Closed rows older than
90 days are pruned by the nightly housekeeping (`alerts.housekeeping`).

## Camera feed (room camera on the Pi)

Mirrors the screenshot path end to end; the Pi side is `player/player/camera.py`, setup in
`docs/camera.md`.

| where | what |
|---|---|
| `POST /api/camera/:device_id` (`api.js` uploadCamera, shares `receiveJpeg` with screenshots) | bearer = own device; multipart, first file part, JPEG magic, `PIPLAYER_MAX_CAMERA_BYTES`; 411 without a `Content-Length` (the declared length is checked before the body is read); stores R2 `camera/<device_id>.jpg` (`media.putCamera`), stamps `last_camera_at`, clears `camera_error` |
| `GET /api/sync/:device_id?camera_error=` | trimmed to `MAX_SYNC_ERROR_LEN` (200), empty/absent -> NULL, stored in `devices.camera_error` on every sync |
| `GET /api/sync/:device_id?pi_model=&camera_supported=` | `pi_model` trimmed to `MAX_PI_MODEL_LEN` (64), `camera_supported` 0 or 1; absent, empty or junk keeps the stored value (COALESCE, like `player_version`). The Devices and Dashboard id lines append the model; `camera_supported = 0` replaces the camera source picker with "Camera is not supported on this Pi model." and the sync skips the tunnel token for that board |
| manifest | `camera_interval_seconds` from the `camera_interval` setting |
| `GET /devices/:id/camera` (`pages/devices.js`) | session users of the projector's account and admins only (anyone else gets the 404 of an unknown device), `image/jpeg`, `cache-control: no-store`, nosniff; 404 "no camera snapshot yet". The pages link it with `?t=<last_camera_at>` |
| `pages/devices.cameraScreen(d, opts)` | the `.device-screen.device-camera` thumb + `cam · <age>` chip + live/stale chip (stale = `> 3 × camera_interval`, set by `decorateDevices` as `camera_age` / `camera_stale`), then `camera_error` as `.alert.warn.small`; renders only the alert when there is no snapshot yet. Used by the Devices rows and the dashboard tiles |
| `POST /devices/:id/camera-url` (editor+) | form field `camera_live_url`: empty clears, else `liveUrl()` (absolute https, no credentials, <= 2048 chars) or 400; audit `device_set_camera_url` |
| Devices row "Camera" `<details>` | the live URL form (disabled for viewers), and when the stored URL passes `liveUrl()` again: a "Live" new-tab link and a `Show live` button (`public/app.js` `data-live-frame`) that copies the iframe's `data-src` into `src` on first click; the iframe is `sandbox="allow-same-origin allow-scripts" referrerpolicy="no-referrer"` and starts `hidden`. A stored value that fails validation is never rendered |
| delete device | removes `camera/<device_id>.jpg` alongside the screenshot |

## Projection mapping (`map.js`, migration 0022)

Camera-assisted mapping of a projector's picture onto its wall; the Map page is `pages/map.js`, the
Pi side `player/player/mapping.py`. A warp is `{corners: [[x, y] x 4], masks: [[[x, y], ...], ...]}`:
where the picture's top-left, top-right, bottom-right and bottom-left corners land and the polygons
drawn black over it, as fractions of the projector output (origin top-left, y down).

| where | what |
|---|---|
| `map.validateWarp(value)` | the one check for a warp, wherever it is saved or sent: null = no warp; otherwise exactly 4 corners, every coordinate a finite number from -1 to 2, the corners going round a convex shape (either way round, so a mirrored picture is fine; no three in a line), 0-16 masks (`masks` missing or null = none) of 3-64 points, at most 16 KB as JSON. Returns `{corners, masks}` and nothing else, or throws a 400 in plain English. `map.storedWarp(raw)` reads `devices.map_warp` back: null when unset or not a valid warp, so a row edited by hand never reaches a Pi |
| `GET /api/sync/:device_id?map_supported=` | 0 or 1 (the player sends 0 on a Pi 0-3, whose video skips GL); absent, empty or junk keeps the stored value, like `camera_supported` |
| manifest | `map: {warp?, session?}` only when the projector has a valid warp (`warp`) or an open Map session (`session: true`: the player then polls the route below); otherwise no key, so an older player and an unmapped projector see the manifest they always did (`manifest.map_block`; `auth.deviceFromHeader` selects `map_warp`) |
| `GET /api/map/:device_id?rev=&state=&error=&w=&h=&seq_kinds=&camera=` (`api.js` mapPoll) | bearer = own device; a computer gets 403 `Not available for a computer`, as on the frame upload. A session is open while `map_sessions.expires_at` is in the future. Open: stores `pi_seen_at`, `pi_state` / `pi_error` / `pi_camera` (trimmed to 200, empty or absent = NULL; `camera` names a USB webcam plugged into the Pi, which it maps with in place of the room camera, and the Map page shows it as the camera), `output_w` / `output_h` (both 1-16384, else the last ones stay) and `sequence` (`seq_kinds`, the comma list of frame kinds one calibration captures in order, stored as a JSON list when every item is a distinct calibration kind, else the last one stays; the Map page's `sequence`, how it knows a calibration is complete) and answers `{active: true, rev, warp, calibrate_seq, calibrated, live, poll_ms}` (`poll_ms` 400 while a warp was saved in the last 30 s, from `frames.warp.at`, else 3000) (`calibrated`: every kind of `sequence` has a frame at this `calibrate_seq`, so a new session thread on the Pi, after ten failed polls or a restart, does not show the patterns again); stopped or expired: `{active: false, warp}`, nothing stored. `rev` is not read. Two D1 statements a poll (the token and one `UPDATE ... RETURNING`, which reads the warp with `rev`, so a poll never pairs a save's rev with the warp it replaced as long as the page writes `map_warp` before the rev bump or in one batch with it) |
| `POST /api/map/:device_id/frame?kind=<kind>&seq=<n>` (`api.js` uploadMapFrame, shares `receiveJpeg`) | bearer = own device; kind is one of `media.MAP_FRAME_KINDS`: `live`, or a calibration pattern's frame (`grid`, `white`, `black`, `gx0`-`gx7`, `gy0`-`gy7`, `hx`, `hy`, `px0`-`px7`, `py0`-`py7`: the numbered grid, all white, all black, the Gray-code stripes numbering the 40 px columns and rows, the stripes numbering the 20 px half columns and rows with them, and the phase-shifted fringes placing each pixel within its column and row), exact match; the camera upload's rules (multipart JPEG, `PIPLAYER_MAX_CAMERA_BYTES`, 411 / 413); 400 for another kind or a seq that is not a whole number; 409 "No Map session is open for this projector". Stores R2 `map/<device_id>/<kind>.jpg` (`media.putMapFrame`), then sets `frames.<kind> = {seq, at, bytes}` on the session row with `json_set` (one statement, so a page update of `frames` at the same moment is not undone); answers `{ok: true}` |
| `media.serveMapFrame(request, env, deviceId, kind)` / `deleteMapFrames(env, deviceId)` | for the page: one frame (no-store, nosniff, 404 when not there, like `serveCamera`) and every kind in one R2 call. `deviceId` is the text `device_id`, as for the camera |
| `GET /devices/:id/map`, `.../map/state`, `.../map/frame/:kind` (`pages/map.js`) | session users of the projector's account and admins (anyone else gets the 404 of an unknown device). The page loads `public/map.js` as a module (its maths: `public/map-grid.js`), or says "Map needs a Pi 4 or newer" for `map_supported = 0`. `state`: `{supported, online, camera: {source, configured}, active, now, expires_at, pi_seen_at, pi_state, pi_error, output: {w, h} or null, frames, sequence, warp, calibration, calibrate_seq, rev}`. A frame: `image/jpeg`, no-store, 404 "no frame yet", 400 for another kind |
| `POST .../map/start`, `keepalive`, `stop`, `calibrate` (editor+, JSON, CSRF) | every Map change (these four, `warp` and `calibration`) refuses a computer's row by kind, 400 `Not available for a computer`, as `requirePi` does; start opens the session for 10 minutes or extends it, rev + 1 (a lapsed row starts again with no frames and `calibrate_seq` 0, as the Pi runs any calibrate_seq above 0 a new session thread finds; 409 for `map_supported = 0`; audit `device_map_start` on opening only); keepalive extends an open one, 409 once lapsed; stop deletes the row and `deleteMapFrames` (an R2 failure is logged, not thrown: the audits still happen; audit `device_map_stop`, and `device_map_saved` when a warp was saved during the session; a start after a lapse audits the lapsed session's `device_map_saved` the same way); calibrate: `calibrate_seq` + 1, rev + 1, every kind but `live` dropped from `frames` (audit `device_map_calibrate`) |
| `POST .../map/warp` `{warp}`, `.../map/calibration` `{calibration}` (editor+) | warp: `validateWarp`, then `devices.map_warp` and (session open) rev + 1 in one batch; no audit per save in a session, `device_map_reset` when it clears one, `device_map_saved` for a save with no session open. calibration: a JSON object of 64 KB at most, kept as it came in `devices.map_calibration` |
| delete device, owner hand-over | `deleteMapFrames` alongside the screenshot and the camera snapshot (a deleted projector's session row goes by `ON DELETE CASCADE`); a hand-over also clears `map_warp` and `map_calibration` and deletes the session row (`accounts.reassignDevice`): the warp was drawn for the old room |

## Projector power (feature E)

The Pi side is `player/player/projector.py` (Broadlink RM4 mini over IR, or HDMI-CEC); the
console holds the configuration, the learned codes and what the player last reported.

| where | what |
|---|---|
| Devices row "Projector" `<details>` (`pages/devices.projectorBlock`) | the state lamp (`projectorState(d)`: `.status.status-playing` on / `.status-offline` off / `.status-idle` unknown, from `projector_power_state`; the dashboard tiles show the same lamp when `projector_control` is not none, and the `projector_error` line whenever set), "wants on/off" (`decorateDevices` sets `projector_want` from the same rows as the active playlist), `projector_error` as `.alert.warn.small`, the form below, then for a control other than none the `Projector on` / `Projector off` buttons (commands), and for `broadlink` a learned / not-learned badge per code (`manifest.IR_CODE_NAMES`) and one `Learn <name>` button each (`ir-learn:<name>`; the RM4 listens 30 s) |
| `POST /devices/:id/projector` (editor+) | `projector_control` (`manifest.PROJECTOR_CONTROLS`, empty = none), `projector_power_mode` (`PROJECTOR_MODES`, empty = manual), `broadlink_host` (`BROADLINK_HOST_RE`: hostname or IP literal, empty = discover on the LAN); never touches the codes; audit `device_set_projector` |
| commands | `pages/devices.isCommand`: `COMMANDS` (now with `projector-on`, `projector-off`) or `ir-learn:<name>` with a known name; anything else is 400 "unknown command". One queued row per (device, command) until the player reports on it (`INSERT ... SELECT ... WHERE NOT EXISTS`, like the fleet action): a second click flashes "<Command> is already waiting for <name>" as a warn notice instead of queueing a duplicate. The `undeliverable` badge on a command comes from `device_commands.undeliverable` (migration 0007), which only the console's own close sets, never from the result text a player posted |
| `POST /api/commands/:id/result` for an `ir-learn:<name>` command (`api.storeLearnedCode`) | the base64 packet in `code`, in a JSON-string `result` `{"learned": name, "code": b64}` (what the player sends), or the whole `result` when it is base64 (`IR_CODE_RE`, 20-4000 chars), is stored under `name` in `devices.projector_ir_codes` (`manifest.ir_codes` reads it back, dropping unknown names and junk); a "timeout" result changes nothing; audit `device_ir_code_learned` (device_id, name, never the packet) |
| `GET /api/sync/:id?projector_state=&projector_error=` | `projector_state` on \| off \| unknown (`manifest.PROJECTOR_STATES`; absent or junk keeps the stored value, so a player without projector support never resets it); `projector_error` trimmed to 200, empty/absent -> NULL like `camera_error` |
| manifest `projector` | `null` when `projector_control` is none (absence = feature off for the player), else `{control, mode, want: "on" \| "off", codes: {name: base64}, broadlink_host}` (`manifest.projector_block`); `want` = `projector_want(device, scheduleRows, groupPlaylistId, wall, settings)`: on while `pick_playlist` finds a playlist (device / group default included, the site default not), from `projector_lead_minutes` before `schedules.next_start` starts, and while any of the last `projector_idle_minutes` minutes had a playlist; off otherwise. `auth.deviceFromHeader` selects the projector columns so the sync needs no extra statement; `manifest_for_device` reads the schedule rows once for the playlist, `next_rule` and `want` |
| manifest `next_rule` | `null` while there is something to play; when `playlist` is `null` or its `items` is empty, `{name, playlist, starts_at}` for the rule `schedules.next_start` finds within the next 7 days (`starts_at` is the site wall clock to the minute with UTC offset, e.g. `2026-09-14T14:00-07:00`; `playlist` is the rule's playlist name or `null`), or `null` when no rule starts in that window. The player's standby screen shows it |

## Auto camera tunnel (feature G, `cloudflare.js`, migration 0003)

Cloud only. With the worker secrets `CF_API_TOKEN` (Account > Cloudflare Tunnel: Edit, Zone > DNS:
Edit, Account > Access: Apps and Policies: Edit), `CF_ACCOUNT_ID` and `CF_ZONE_ID` set
(`cloudflare.configured(env)`; `missing(env)` names what is not), every device gets its own
Cloudflare Tunnel so the console's Live embed needs no hand-made tunnel. Without them nothing in
the module is called: the Settings panel says "not configured", the Devices page hides the button
and the manual live URL keeps working.

| where | what |
|---|---|
| `cloudflare.provision(env, deviceId, emails)` | four idempotent steps over `fetch` to `api.cloudflare.com/client/v4` (the `CF_API_BASE` var overrides the base for `e2e/run_tunnel_e2e.py`'s in-process fake; bearer `CF_API_TOKEN`, 15 s timeout; a `success: false` envelope or a non-2xx answer throws `Cloudflare API <METHOD> <path>: <messages or HTTP status>` with the account / zone ids elided and the HTTP status on `.status`): tunnel `p5k-<device_id>` (`GET cfd_tunnel?name=&is_deleted=false`, else `POST` with `config_src: cloudflare`), `PUT .../configurations` with ingress `<hostname> -> http://127.0.0.1:5000` + `http_status:404`, the proxied CNAME `<device_id>-cam.<zone>` -> `<tunnel_id>.cfargotunnel.com` (`GET dns_records?type=CNAME&name=`, `POST`, or `PUT` when it points elsewhere), the Access self-hosted app on the hostname (`GET access/apps?domain=`, else `POST`) with one policy `p5k operators` (allow, `include: [{email}]`; `POST` or `PUT` so a changed operator list is applied on the next run). Returns `{tunnel_id, hostname}`; `hostnameFor(env, deviceId)` uses `CF_ZONE_NAME` or `photogen5000.com` |
| `cloudflare.operatorEmails(env, settings, ownerId)` | who the Access policy of an account's projectors allows: `db.parseEmails(settings.alert_email)` of that account, else its own address (`users.email`, or the username when it is one), else null (provisioning refuses with "no operator email known"). A projector's list is its content account's (the site admin's for an ownerless one); another account's addresses are never on it |
| `cloudflare.provisionDevice(ctx, {id, device_id, owner_id or content_owner})` / `tryProvisionDevice` | provision + `UPDATE devices SET tunnel_id, tunnel_hostname, camera_live_url = https://<hostname>/` + audit `device_tunnel_created` (`{device_id, tunnel_id, hostname, emails: n}`); the try variant never throws: it logs, audits `device_tunnel_failed` (`{device_id, error}`) and returns `{error}` |
| `cloudflare.syncAccess(ctx, ownerId?, deviceId?)` | rewrites the Access policy of the tunnelled projectors (of one content account, or one projector; every one when omitted) to their own account's `operatorEmails` (settings re-read, not the memoised ctx copy); audits `camera_access_updated` (`{devices, emails}`) per account; returns null when there is nothing to do (not configured, no email known, no tunnels) or on success, else the error text for a banner. Called when an account's alert email list changes, when users are created, deleted or re-roled, and when a projector changes hands |
| `cloudflare.rotateTunnel(ctx, device)` | a fresh tunnel for a device whose connector token may have leaked: `DELETE` the old tunnel's connections then the tunnel (a 404 is fine), then `provisionDevice`; the Pi gets a new token on its next sync and the old one stops working. Throws like `provisionDevice` |
| `POST /api/enroll` / `POST /api/operator/devices` (`api.registerDevice`) | when configured, a first registration and a re-registration of a device without `tunnel_id` call `tryProvisionDevice` after the audit row; the answer never depends on it |
| `POST /devices/:id/tunnel` (editor+, `pages/devices.devicesCreateTunnel`) | the "Create tunnel" / "Recreate tunnel" button in the Camera block; 400 when not configured, 404 unknown device. Create = `tryProvisionDevice`; Recreate (the device has a `tunnel_id`) = `rotateTunnel`, so the old connector token stops working and the Pi gets a new one on its next sync, audited `device_tunnel_rotated` (`{device_id, old_tunnel_id, tunnel_id, hostname}`). The outcome is flashed ("Tunnel ready: https://..." or the plain-English failure). `POST /devices/:id/regen-token` rotates the tunnel too (its confirm says so). The block also shows the `tunnel · <hostname>` / `no tunnel` badge (every role) |
| `GET /api/sync/:id` (`api.tunnelBlock`) | manifest `tunnel`: `{token, hostname}` with the token from `GET cfd_tunnel/<id>/token` on every sync (never stored, never rendered; `auth.deviceFromHeader` selects `tunnel_id` / `tunnel_hostname`), `null` when the device has no tunnel, the secrets are unset or the API fails (the sync still answers; the player keeps the token it already wrote) |
| `/settings` panel "Camera tunnels (Cloudflare)" | configured / not configured badge (the missing secret names for admins), the operator emails the account's policies will get (or a warning to set `alert_email`), the count of the account's projectors with a tunnel. Read-only: the secrets are `wrangler secret put` |

Deleting a device leaves its tunnel, CNAME and Access app in Cloudflare (still gated by Access);
remove them by hand or recreate the device with the same id to reuse them.

## Computers as loopers (`pages/play.js`, `pages/looper.js`, migration 0021)

A computer plays an account's loop in a browser or in the desktop app (`tools/looper`), as a
`devices` row with `kind = 'computer'`; every other row is a `'pi'`. `kind` is written only by
`api.registerDevice` and never taken from a request, and it alone decides what follows, never
what the device reports about itself (`pi_model`, `camera_supported`).

| where | what |
|---|---|
| `GET /play` (`pages/play.js`) | public and bare: `html()`, not `layout()`, so no menu, `style.css` or `app.js` (`public/play.css`, `sha256.js` and `play.js` do the rest), and it never prints a device name. Nobody signed in, or a viewer: `#play-signin` to `/login?next=/play` (a viewer also reads `api.VIEW_ONLY` in `#play-error`); an editor or admin: `#play-form` and `<meta name="csrf-token">`. Anyone signed in, a viewer too: `#play-signout`, a plain form that posts the session's `csrf_token` and `next=/play` to `/logout` (Sign out). `POST /logout` passes a `next` that `login.js` `nextPath` accepts on to the sign-in page (303 `/login?next=%2Fplay`), any other to plain `/login`: in the app's kiosk window a sign-in without it lands on `/dashboard`, with no address bar to get back. No inline script, style or data attribute. While no user exists it answers 303 `/setup` like every page |
| `POST /play/register` (editor+, JSON `{name}`, `X-CSRF-Token`) | `auth.requireRole` before the body is read; 400 `body must be a JSON object` or `Name must be 1-120 characters`. The device id is never the caller's: the name as a slug (NFKD, ASCII only, lowercase, every other run of characters a hyphen, cut to 58; `computer` when nothing is left) plus a hyphen and four random characters of `a-z0-9`. `api.registerDevice` with `kind: "computer"` only inserts: for an id that exists, in any account, it writes nothing and answers null, and the handler draws again, five draws in all, then 409 `A device with that ID already exists`. The row: the caller as owner, `camera_supported = 0`, the account's enroll group and playlist, no tunnel; audit `register_device`; the hourly cap on new rows applies (429). 200 `{device_id, name, token}`, and `auth.destroySession`: the browser keeps its device token and no console session. No other answer ends the session |
| `GET /play-sw.js` | public: the asset `public/play-sw.js` through `env.ASSETS` with `cache-control: no-cache`, at the root so that its scope can be `/play` |
| `GET /looper` (`pages/looper.js`, any signed-in role) | the four downloads of release `looper-v<LOOPER_VERSION>` (`LOOPER_RELEASE`; the fourth is the Intel Mac app built with Electron 19.1.9 for macOS 10.11 and 10.12, `tools/looper/build_mac.sh old`, and its link is `GET /looper/Projection5000-Looper-mac-intel-old.dmg`: this site passes the release's file on, because macOS 10.11 trusts this site's certificate and not those of GitHub's download hosts; 502 when the release does not answer, and a HEAD asks it for nothing), Open in browser (`/play`) and the first-open steps, two of them the SD flasher's own (`pages/flasher.js` `WINDOWS_FIRST_OPEN_STEP`, `MAC_FIRST_OPEN_STEP`). "Video Looper" is the second entry of `layout.js` `NAV`, for editors and admins |
| a video file with no picture (`public/play.js` `cue`) | a computer plays a video file only when the browser shows its picture. A file that comes up with sound and no picture (sound only, or a picture in a codec this browser lacks: H.265 in the app for macOS 10.11 and 10.12, which is Chrome 102) is passed over and named in `sync_error` as `cannot play`, like a file that broke. A Pi plays its sound |
| `GET /api/sync/:device_id` | the manifest keys of a Pi; a reported `camera_supported` is not stored and `tunnel` is always `null`. What only a Pi has (`camera_error`, `projector_state`, `projector_error`, `decode_mode`, `update_status`) is not read from a computer's report: none of it reaches its row, its card or the alert check, and no `device_update_reported` is audited |
| `GET /api/camera-config/:device_id` | `{source: "none", version}`, whatever the account's camera settings and the row hold (`pages/devices.cameraConfig`) |
| `POST /api/camera/:device_id` | 403 `Not available for a computer` (`pages/devices.NOT_FOR_COMPUTER`) once the token is known, before the body is read |
| `POST /api/operator/devices` with a computer's id | as for any known id of the caller's own (`api.registerDevice`): a new token, and the row is a `'pi'` again with `camera_supported` NULL, so the computer's token answers 401 from then on |
| `POST /devices/:id/command` | `force-sync` and `restart-mpv` only (`COMPUTER_COMMANDS`). Every other command, and `/projector`, `/camera-url`, `/camera-source`, `/tunnel` and `/regen-token`: 400 `Not available for a computer` (`requirePi`, the first thing asked of the row `requireDevice` returns: what a handler checks before it loads the row still comes first, and another account's row is still a 404) |
| `POST /devices/update-all` | computers are skipped, in the count of those not checking in too; the button shows only when the list holds a Pi |
| `POST /devices/:id/owner` | as for a Pi, the new token included when the content account changes. No route hands a computer that token, so its notice is "Owner changed. The computer is signed out: delete this card and add the computer again from its sign-in screen."; a Pi's notice is unchanged |
| Devices row, Dashboard tile | no Camera block, Projector block, Reboot, updates or Token / install; Resync, Restart playback, the notice after them and the delete confirmation say "the computer". A Pi's card is unchanged |

## Accounts (`accounts.js`, migration 0016)

Every account is its own private space; README "Accounts" has the model. The rules every module
follows, and the helpers that carry them:

| helper | semantics |
|---|---|
| `SITE_ADMIN_SQL` / `siteAdminId(env)` / `SITE_ADMIN_KEPT` | the site admin: the account recorded as `settings.site_admin_id` (migration 0016: the lowest-id admin of that moment; `/setup`: the first admin), owner of everything from before accounts; ownerless projectors play its content. Recorded, never recomputed from the roles; the Users page refuses to delete or demote it with `SITE_ADMIN_KEPT` |
| `contentOwnerSql(alias="d")` / `contentOwnerOf(env, device)` | a projector's content account, `COALESCE(owner_id, site admin)`: whose playlists, groups, schedules, settings, Wyze login and camera operator list it uses. `auth.deviceFromHeader` and `pages/devices.requireDevice` select it as `content_owner` |
| `ownRow(env, table, id, ownerId, cols="id")` | the row of one account or null, the same answer as a missing row (`media`, `playlists`, `device_groups`) |
| `uniqueKey()` | the value a new playlist or group gets in `legacy_name` (the renamed old name column; nobody sees it) |
| `ensureDefaultPlaylist(env, userId)` | the account's Default playlist id (its `default_playlist_id` when that is one of its own playlists, else its playlist called Default, created when missing); sign-up, the Users page and `/setup` call it |
| `adoptOrphans(env, userId)` | `/setup` only: the first admin becomes the site admin (`site_admin_id`) and owns what the migrations left without an owner (library, playlists, groups, uploads, settings but the enrollment key, secrets) |
| `reassignDevice(ctx, deviceId, newOwnerId)` | the Owner select and an admin's registration of an ownerless id: when the content account changes, clears the playlist and group that are not the new content account's, deletes its schedule rules for another account's playlists (audited `device_schedule_delete` with `cascade_from_owner_change`), clears the old account's camera settings, live URL, screenshot / snapshot stamps, current file and error texts, its projection map (`map_warp`, `map_calibration`) and its Map session row (`map_sessions`), turns its alerts back on (`alerts_paused = 0`), puts it back on upload links (`in_upload_links = 1`), replaces the token, and raises the new account's `camera_config_version` above the old one's; one batch; returns `{id, device_id, tunnel_id, old_owner, new_owner, content_changed, playlist_cleared, group_cleared, schedules_deleted}`. The caller then runs `pages/devices.finishHandover` (deletes the R2 screenshot, snapshot and Map frames, replaces the tunnel with `cloudflare.rotateTunnel`) |
| `mediaKeys(env, userId)` | the R2 keys of an account's library and its Recently deleted (`media_trash`), for the Users page delete, which also replaces the tokens of the account's projectors in the same batch as the delete (they stay, ownerless and signed out: an ownerless projector would get the site admin's content and Wyze login) |

- A lookup of another account's thing answers exactly like a missing one (same status, same
  `detail`), and a list shows only the reader's own; checks happen before anything changes.
- Names (playlists, groups) are unique per account; the 409 only ever names the caller's own row,
  and the duplicate-upload 409 only the caller's own file.
- A projector only ever plays its content account's content: `manifest.device_content` reads its
  schedules, playlist and group restricted to that account, and the last fallback is that
  account's Default. The manifest keeps its shape (`source` stays `site-default`).
- Pages for projectors: `pages/devices.ownedClause` (Devices page: the user's own, every one for
  an admin), `pages/devices.contentClause` (Dashboard wall, Alerts: the user's content account's,
  admins included), `requireDevice` (the 404 of an unknown id for anyone else),
  `requireContentOwner` (changing what a projector plays or its schedule, and a new token: its
  content account only; an admin acting on another account's projector gets the 403
  `OTHER_ACCOUNT_DEVICE`, and reads what it plays and its schedule but never its token).
- Audit rows carry the account they are about (`audit.log`'s `owner`).
- A projector id is re-registered (`api.registerDevice`) only by its own account: an id with an
  owner is a 409 for anyone else, the enrollment key and admins included; an ownerless id may be
  taken by an admin's token or re-enrolled by the key, never by an editor.

## Upload links (`pages/links.js`, migration 0017)

An address that puts files on an account's projectors without signing in (README "Upload links").

- Settings page, "Upload links" panel (editors and admins, each their own): `POST /settings/links`
  (`name`, 1-60 chars) calls `links.issueLink(ctx, userId, name)`: a 32-character urlsafe token,
  only its SHA-256 hex stored, audited `upload_link_created` with the name. The page is rendered
  with the address once (`links.linkUrl`: `PIPLAYER_PUBLIC_BASE_URL` or the origin in use, plus
  `/u/<token>`), as a new API token is. `POST /settings/links/:link_id/revoke` deletes the
  caller's own link (404 for anyone else's), audited `upload_link_revoked`.
- Same panel, "Projectors on upload links": `POST /settings/links/projectors` (`device` repeated:
  the ticked device row ids) sets `devices.in_upload_links` (migration 0018) on each of the
  caller's projectors (`accounts.contentOwnerSql`), 1 when ticked and 0 when not; ids of anyone
  else's are ignored. Audited `upload_link_projectors` with `{shown, left_off}` (device ids).
  `projectorsOf` takes only projectors at 1, so one left off is on no link page and a send to it
  answers 404 "Projector not found"; nothing else reads the column.
- `GET /u/:token` is the holder's page: it needs no session and starts none (a visitor who
  happens to be signed in to the console gets the top bar above it, nothing else changes), the
  auth card (`login.authPage`) with a checkbox per projector of the link's account
  (`accounts.contentOwnerSql`: its own, plus the ownerless ones for the site admin; `online` /
  `offline` by `devices.OFFLINE_AFTER_SECONDS`, so a projector busy fetching a large file reads
  offline too), the file picker and `public/upload.js`. The form has no `method` or `action`:
  without the script a submit loads the page again. An unknown or revoked token, or one whose
  account is now a viewer, is a 404 card saying `LINK_GONE`. It is the one web page besides the
  public ones that needs no sign-in (`test/roles_csrf.test.js` lists it with them).
- `/api/link/:token/upload/init`, `.../upload/:id/part/:n`, `.../upload/:id` and
  `.../upload/:id/complete` are `uploads.js`'s own handlers behind `withLink`, which sets
  `ctx.link` (`{id, name, user_id}`) from the token or answers 404 `LINK_GONE`.
  `uploader(ctx)` in `uploads.js` then acts for the link's account instead of a signed-in editor.
  Three differences from the Library page: a file the library already holds is no error (`init`
  answers `{existing: true}` and nothing is uploaded), the new file joins no playlist (not
  Default: that would put it on every other projector), and the `upload_media` audit row names
  the link and no user, also when the browser carries a console session (`/api/` paths read it).
- The upload host (`index.js` `handle`, ahead of routing): on `PIPLAYER_UPLOAD_HOST` (wrangler.toml
  var) `/` is handled as `/u/<PIPLAYER_UPLOAD_TOKEN>` (a secret holding one link's ordinary token,
  which the page then shows in its data- attributes; 404 when the secret is unset), `/api/link/...`
  and `/static/...` pass, and any other path answers 302 to `/`. Revoking that link makes `/` the
  404 card. Other hosts are unchanged.
- `POST /api/link/:token/play` with `{media: [sha256, ...], devices: [device row id, ...]}` (1-50
  files of the account's library, in play order: `MAX_LINK_FILES`; projectors of the account)
  makes those files the whole playlist of each projector: per projector one playlist named
  `playlistNameFor(device)` (`PLAYLIST_PREFIX` + device id: "Upload link · <device id>"), created
  when missing, its items replaced, and `devices.playlist_id` pointed at it, all in one batch with
  the link's `last_used_at`. Another account's file or projector is a 404 and nothing is sent.
  Audited `upload_link_play` (`{link, devices, files}`, no user, about the link's account).
  Answers `{devices: [{id, name, on, scheduled}], message}`; `message` is what the page shows
  (`sentMessage`): an online projector starts once it has the files, one with a schedule rule
  running now (`scheduled`: the account's own rules on its own clock, `schedules.pick_active`,
  unless that rule plays one of the upload playlists this send fills) plays them when the rule
  ends (`manifest.pick_playlist`), an offline one when it is back (and once the rule has ended, if
  one is running there).
- Two consequences of pointing a projector at a playlist of its own. In auto power mode it stays
  switched on while it points there, as with any assigned playlist (`manifest.projector_want`);
  setting the Playlist select back to Default (no playlist of its own), or deleting the sent files
  on the Library page (below), lets it follow the schedules again, unless its group has a playlist.
  And deleting the sent files on the Library page takes them off the wall: when
  `pages/library.libraryDelete` empties an upload link's playlist, the projectors pointing at it
  get `playlist_id` NULL in the same batch and fall back to their group's playlist or the
  Default (a playlist the owner made keeps its projector when emptied, as before).
- `public/upload.js` serves both pages: `data-base` on the form is where the chunk routes live
  (default `/library/upload`), `data-play` (the link page only) the route it posts the uploaded
  files' hashes and the ticked projectors to once the queue is done, `data-max-files` (the link
  page only) the most files one send takes, said before anything is uploaded. On both pages a
  part whose connection dropped is sent again up to three times, three seconds apart, before
  the file is given up (a refusal from the server is final), and a screen wake lock is held
  while files are in flight where the browser has one: a phone that locks suspends the page.

## Tests

`test/helpers.js`: `Client` (cookie jar over `SELF.fetch`, `get/post/postJson/csrf/login`),
`setupAdmin(username, password)` (runs `/setup`, returns a logged-in client), `query(sql, ...params)`,
`SETUP_TOKEN`. Storage is isolated per test; `beforeAll` writes are visible to the file's tests.
Note the worker caches "users exist" per isolate, so create the admin in `beforeAll` and never
expect the `/setup` redirect after that in the same file.

`test/pages_common.js`: `roles()` makes an admin (through `/setup`), an editor and a viewer, each
with its own account; the fixture factories (`media`, `playlist`, `group`, `device`) put their
rows in the editor's account unless given an owner, `setting(owner, key, value)` writes an
account setting and `defaultPlaylistOf(owner)` reads its Default. A page test reads and writes as
the account that owns its fixtures and checks another account gets the 404 of a missing id;
`test/tenants.test.js` does that for every route with two signed-up accounts.
