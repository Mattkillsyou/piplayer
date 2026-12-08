// /looper: the Video Looper downloads and its first-open steps (any signed-in role, like
// /flasher). The app (tools/looper) turns a computer into a looper; Open in browser is the same
// player without it (/play, pages/play.js). Bump LOOPER_VERSION when a release is tagged
// looper-v<version> and all three links follow; every release has a name too (LOOPER_NAME, the
// same as in the release title). Its own constants: the SD flasher's version and release stay
// the flasher's (pages/flasher.js, GET /api/flasher/latest).
import * as auth from "../auth.js";
import { MAC_FIRST_OPEN_STEP, WINDOWS_FIRST_OPEN_STEP } from "./flasher.js";
import { layout } from "./layout.js";

export const LOOPER_VERSION = "1.0.0";
export const LOOPER_NAME = "Alpaca";
export const LOOPER_RELEASE = `https://github.com/Mattkillsyou/piplayer/releases/download/looper-v${LOOPER_VERSION}`;

function looperPage(ctx) {
  auth.requireUser(ctx);
  const content = `<div class="page-head">
  <h1>Video Looper</h1>
  <span class="page-meta">version <strong>${LOOPER_VERSION}</strong> · ${LOOPER_NAME}</span>
</div>

<div class="panel">
  <h2>Download</h2>
  <div class="row">
    <a class="button primary" href="${LOOPER_RELEASE}/Projection5000-Looper-Setup.exe">Download for Windows</a>
    <a class="button primary" href="${LOOPER_RELEASE}/Projection5000-Looper-mac-arm64.dmg">Download for Mac (Apple Silicon)</a>
    <a class="button primary" href="${LOOPER_RELEASE}/Projection5000-Looper-mac-intel.dmg">Download for Mac (Intel)</a>
    <a class="button" href="/play">Open in browser</a>
  </div>
</div>

<div class="panel">
  <h2>First time on this computer</h2>
  <div class="cols">
    <div>
      <h3>Windows</h3>
      <ol>
        <li>Open <code>Projection5000-Looper-Setup.exe</code> and click <em>Install</em>.</li>
        ${WINDOWS_FIRST_OPEN_STEP}
        <li>Open <em>Projection5000 Looper</em> from the Start menu.</li>
      </ol>
    </div>
    <div>
      <h3>Mac</h3>
      <ol>
        <li>Open the <code>.dmg</code> and drag <em>Projection5000 Looper</em> into <em>Applications</em>.</li>
        ${MAC_FIRST_OPEN_STEP}
        <li>If macOS says the app "is damaged and can't be opened", paste this line into Terminal once and open the app again: <code>xattr -d com.apple.quarantine "/Applications/Projection5000 Looper.app"</code></li>
      </ol>
    </div>
  </div>
</div>`;
  return layout(ctx, { title: "Video Looper", content });
}

export function register(router) {
  router.get("/looper", looperPage);
}
