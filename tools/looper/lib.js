// The shell's rules as plain functions, so test/lib.test.js can check them with no window open.
'use strict';
const path = require('path');
const { fileURLToPath } = require('url');

const APP_ID = 'com.mattbrown.projection5000.looper'; // the Mac bundle id and LaunchAgent label; on Windows the name of the Start at login entry

// One of the app's own pages or their files: a file: address inside the app's folder.
function ownPage(url, appDir) {
  let file;
  try { file = fileURLToPath(url); } catch (e) { return false; } // not a file: address
  const rel = path.relative(appDir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// The origin rule: the one site and the app's own pages. about:, data: and the like all have the origin
// "null", which is why "null" never counts as the site.
function allowed(url, origin, appDir) {
  let o;
  try { o = new URL(url).origin; } catch (e) { return false; }
  return (o !== 'null' && o === origin) || ownPage(url, appDir);
}

// The origin rule once more, for the network stack itself (--host-resolver-rules): it finds the site's own
// host and port, and every other name and number leads to port 1 of this computer, where nothing answers.
// The first rule maps the site onto itself, so that the second never gets to it. Chromium's own word for
// "finds nothing" would be the better end, but Chromium 116 (Electron 26) spells it ~NOTFOUND and Chromium 156
// (Electron 45) ^NOTFOUND, and neither knows the other's spelling.
function hostRules(home) {
  const site = home.hostname + ':' + (home.port || (home.protocol === 'https:' ? 443 : 80));
  return `MAP ${site} ${site} , MAP * 127.0.0.1:1`;
}

// looper.json as main.js reads it: what it holds when that is an object, else nothing remembered. A number or a
// list would stop the first start of the installed app, which writes loginSet into it.
function readSettings(text) {
  let read;
  try { read = JSON.parse(text); } catch (e) { return {}; }
  return read && typeof read === 'object' && !Array.isArray(read) ? read : {};
}

// The display the window belongs on: the remembered one while it is connected, else the primary one. The
// operating system may hand a display a new id when it comes back, so the same place on the desktop counts too.
function pickDisplay(displays, remembered, primary) {
  if (!remembered) return primary;
  const b = remembered.bounds;
  return displays.find((d) => d.id === remembered.id) ||
    displays.find((d) => b && d.bounds.x === b.x && d.bounds.y === b.y && d.bounds.width === b.width && d.bounds.height === b.height) ||
    primary;
}

// What the Esc panel lists: "<n>: <width> x <height>", n counted from 1.
function displayList(displays) {
  return displays.map((d, i) => ({ id: d.id, label: `${i + 1}: ${d.size.width} x ${d.size.height}` }));
}

// The Mac LaunchAgent: start at login (RunAtLoad), start again after a crash but not after Quit (KeepAlive
// only on an unsuccessful exit). Interactive, because launchd throttles the CPU and disk of a job that
// names no ProcessType, and this one plays video.
function launchAgent(exe) {
  const esc = exe.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${APP_ID}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

// The smoke run: --smoke among the arguments, wherever Electron puts them (after the exe when packaged,
// after the app's folder from source).
function smoke(argv) {
  return argv.includes('--smoke');
}

module.exports = { APP_ID, ownPage, allowed, hostRules, readSettings, pickDisplay, displayList, launchAgent, smoke };
