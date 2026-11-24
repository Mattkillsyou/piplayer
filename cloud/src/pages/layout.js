// Port of templates/base.html. Pages build their content string (every value through esc())
// and call layout(ctx, {title, content}) to get the HTML Response.
import { cookieHeader, FLASH_COOKIE, readCookie, roleRank } from "../auth.js";
import { esc, html } from "../util.js";

export const APP_NAME = "Projection5000";
export const APP_EYEBROW = "Matt Brown's";

// Order is the order in the top bar; the SD Flasher comes first and is drawn as a white-on-black
// pill (.nav-flasher) so the one thing a new user needs stands out, and the Video Looper (the
// same for a computer) sits next to it as a plain link. The fourth field is the lowest role that
// gets the link: the SD Flasher, the Video Looper and an account's own Settings for editors and
// admins (a viewer cannot set up a projector or a computer; /flasher and /looper themselves stay
// open to every role), the Users page (every account) for admins.
const NAV = [
  ["/flasher", "SD Flasher", null, "editor"],
  ["/looper", "Video Looper", null, "editor"],
  ["/dashboard", "Dashboard", (p) => p === "/dashboard"],
  ["/library", "Library"],
  ["/playlists", "Playlists"],
  ["/devices", "Devices"],
  ["/groups", "Groups"],
  ["/alerts", "Alerts"],
  ["/audit", "Audit"],
  ["/users", "Users", null, "admin"],
  ["/settings", "Settings", null, "editor"],
];

// Hidden CSRF input for a <form method="post"> (contract 8).
export function csrfInput(ctx) {
  return `<input type="hidden" name="csrf_token" value="${esc(ctx.csrf)}">`;
}

// A `<div class="alert error">` (or class 'ok' / 'warn') for the message slot, '' when message is empty.
export function alertBox(message, kind = "error") {
  return message ? `<div class="alert ${esc(kind)}" role="alert">${esc(message)}</div>` : "";
}

// The PROJECTION[5000] wordmark; `cursor` adds the blinking block used on the login card and
// `tag` picks the outer element (the auth card uses an h1 so .wordmark and h1 styles share it).
export function wordmark(cursor = false, tag = "span") {
  return `<${tag} class="wordmark">PROJECTION<span class="wordmark-key">5000</span>${cursor ? '<span class="wordmark-cursor" aria-hidden="true"></span>' : ""}</${tag}>`;
}

// Dashed "NO SIGNAL"-style empty state: title in the display face, one line of help, optional action HTML.
export function emptyState(title, text, action = "") {
  return `<div class="empty">
    <span class="empty-title">${esc(title)}</span>
    <p>${text}</p>
    ${action}
  </div>`;
}

function navHtml(ctx) {
  const user = ctx.user;
  const path = ctx.url.pathname;
  const links = NAV
    .filter(([, , , role]) => !role || roleRank(user.role) >= roleRank(role))
    .map(([href, label, test]) => {
      const active = test ? test(path) : path.startsWith(href);
      const cls = [href === "/flasher" ? "nav-flasher" : "", active ? "active" : ""].filter(Boolean).join(" ");
      return `<a href="${href}"${cls ? ` class="${cls}"` : ""}>${label}</a>`;
    })
    .join("\n      ");
  return `<header class="topbar">
    <div class="brand">
      <a href="/dashboard" aria-label="${APP_NAME} dashboard">
        <span class="brand-eyebrow">${esc(APP_EYEBROW)}</span>
        ${wordmark()}
      </a>
    </div>
    <button type="button" class="nav-toggle" aria-label="Menu" aria-expanded="false" aria-controls="site-nav">&#8801;</button>
    <nav id="site-nav" aria-label="Main">
      ${links}
    </nav>
    <div class="user">
      <a class="username" href="/account" title="${esc(user.username)}">${esc(user.username)}</a>
      <span class="badge badge-${esc(user.role)}">${esc(user.role)}</span>
      <form method="post" action="/logout" class="inline">
        ${csrfInput(ctx)}
        <button type="submit" class="link">Log out</button>
      </form>
    </div>
  </header>`;
}

// {title, content (already-escaped HTML), status, message, messageKind, scripts (extra
// <script src> paths under /static), modules (the same, loaded as ES modules: they run once the
// page is parsed, after app.js), bodyClass} -> Response.
export function layout(ctx, { title, content, status = 200, message = "", messageKind = "error", scripts = [], modules = [], bodyClass = "" } = {}) {
  // A flashRedirect() notice from the previous request fills an empty message slot, once.
  const flash = !message && readCookie(ctx.request, FLASH_COOKIE);
  if (flash) {
    try {
      const { m, k } = JSON.parse(decodeURIComponent(flash));
      if (typeof m === "string") { message = m; messageKind = typeof k === "string" ? k : "ok"; }
    } catch { /* not ours: just clear it */ }
    ctx.cookies.push(cookieHeader(ctx, "", 0, FLASH_COOKIE));
  }
  const fullTitle = title ? `${title} — ${APP_NAME}` : APP_NAME;
  const extra = [...scripts.map((s) => `<script src="${esc(s)}"></script>`), ...modules.map((s) => `<script type="module" src="${esc(s)}"></script>`)].join("\n  ");
  const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="csrf-token" content="${esc(ctx.csrf)}">
  <title>${esc(fullTitle)}</title>
  <link rel="stylesheet" href="/static/style.css">
</head>
<body class="${esc(bodyClass)}">
  ${ctx.user ? `<a class="skip-link" href="#main">Skip to content</a>
  ${navHtml(ctx)}` : ""}
  <main id="main" class="container">
    ${alertBox(message, messageKind)}
    ${content}
  </main>
  ${extra}
  <script src="/static/app.js"></script>
</body>
</html>
`;
  return html(page, status);
}
