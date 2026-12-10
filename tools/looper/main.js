// Projection5000 Looper: a black kiosk window around the player page (projection5000.com/play). The page
// does the playing; this shell adds full screen at login, sound without a click, a screen that stays
// awake and a choice of display, and it shows the one site and nothing else.
//
//   LOOPER_URL=http://127.0.0.1:5000/play   another address for the page (tests)
//   --smoke                                 play the bundled clip twice and exit 0 (1 when it will not play; on a
//                                           Mac also 1 when the kiosk window is not in simple full screen)
//
// The rules a test can check with no window open are in lib.js.
'use strict';
const { app, BrowserWindow, Menu, ipcMain, powerSaveBlocker, screen, session } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('./lib');

const HOME = new URL(process.env.LOOPER_URL || 'https://projection5000.com/play');
const SMOKE = process.argv.includes('--smoke');
const MAC = process.platform === 'darwin';
const allowed = (url) => lib.allowed(url, HOME.origin, __dirname);
const page = (name) => path.join(__dirname, name);

// What a page fetches is put to webRequest (guard, below). Electron never asks it about a WebSocket opened by
// a worker, WebRTC, WebTransport or a DNS prefetch, so the network stack itself is told the one host and port
// it may find (lib.hostRules). A proxy would find the other hosts in the app's place, so none is used, and
// none is looked for: under Windows' usual settings the app would ask the network who answers to the name
// wpad. The price: on a network that lets nothing out except through a proxy, the window stays black.
app.commandLine.appendSwitch('host-resolver-rules', lib.hostRules(HOME));
app.commandLine.appendSwitch('no-proxy-server');
// WebRTC's mDNS gives this computer's addresses made-up names, and listens on UDP 5353 on every network as soon
// as a page makes a connection: on Windows that alone puts a firewall prompt over the picture. WebRTC here has
// no UDP and no list of networks (web-contents-created, below), so it has no address to hide.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
// Electron 26 lets a page read the clipboard by script (document.execCommand('paste')) and asks nobody; Electron
// 45 already refuses. A paste by key still works.
app.commandLine.appendSwitch('blink-settings', 'DOMPasteAllowed=false');

let win; // the kiosk window
let going = ''; // the address the kiosk window was last sent to (did-start-navigation)
let panel; // the Esc panel while it is open
let retry; // the timer of the next try while the page will not load
let settings = {}; // looper.json: { display: { id, bounds }, loginSet }

const settingsFile = () => path.join(app.getPath('userData'), 'looper.json');
function save() {
  // Through a second file: the player page fills this same disk, and a full disk must not leave an empty record.
  try {
    fs.writeFileSync(settingsFile() + '.new', JSON.stringify(settings));
    fs.renameSync(settingsFile() + '.new', settingsFile());
  } catch (e) {}
}

// ---- start at login ----------------------------------------------------------------------------

const agentFile = () => path.join(app.getPath('home'), 'Library', 'LaunchAgents', lib.APP_ID + '.plist');
const openAtLogin = () => (MAC ? fs.existsSync(agentFile()) : app.getLoginItemSettings().openAtLogin);

function setOpenAtLogin(on) {
  if (!app.isPackaged) return; // from source it would start bare Electron at login
  try {
    if (!MAC) app.setLoginItemSettings({ openAtLogin: on });
    else if (!on) fs.rmSync(agentFile(), { force: true });
    else {
      // launchd reads the file at the next login: from then on it also starts the app again after a crash
      fs.mkdirSync(path.dirname(agentFile()), { recursive: true });
      fs.writeFileSync(agentFile(), lib.launchAgent(process.execPath));
    }
  } catch (e) {}
}

// The first start of the installed app turns Start at login on, once: after that the Esc panel decides.
// True when the app is moving itself to Applications, and this instance ends for the one that starts there.
function firstStart() {
  if (!app.isPackaged || settings.loginSet) return false;
  if (MAC && !app.isInApplicationsFolder()) {
    try { if (app.moveToApplicationsFolder()) return true; } catch (e) {}
    return false; // still on the disk image or in Downloads: no LaunchAgent for a place that may be gone tomorrow
  }
  setOpenAtLogin(true);
  settings.loginSet = true;
  save();
  return false;
}

// ---- the display ---------------------------------------------------------------------------------

const target = () => lib.pickDisplay(screen.getAllDisplays(), settings.display, screen.getPrimaryDisplay());

function fill(display) {
  const b = display.bounds;
  const w = win.getBounds();
  if (w.x === b.x && w.y === b.y && w.width === b.width && w.height === b.height) return;
  const full = (on) => (MAC ? win.setSimpleFullScreen(on) : win.setKiosk(on));
  full(false);
  win.setBounds(b);
  full(true);
  if (panel) panel.setBounds(middle(panel.getBounds()));
}

// A box of this size in the middle of the kiosk window.
function middle({ width, height }) {
  const b = win.getBounds();
  return { x: Math.round(b.x + (b.width - width) / 2), y: Math.round(b.y + (b.height - height) / 2), width, height };
}

const state = () => ({
  displays: lib.displayList(screen.getAllDisplays()),
  display: screen.getDisplayMatching(win.getBounds()).id,
  openAtLogin: openAtLogin(),
});

// ---- window.looper (preload.js) ------------------------------------------------------------------

// The site's pages may ask for the state. Only the app's own pages (the Esc panel) may change anything.
const own = (event) => !!event.senderFrame && lib.ownPage(event.senderFrame.url, __dirname);

ipcMain.handle('looper-get-state', () => state());
ipcMain.handle('looper-set-display', (event, id) => {
  const display = screen.getAllDisplays().find((d) => d.id === id);
  if (own(event) && display) {
    settings.display = { id, bounds: display.bounds };
    save();
    fill(display);
  }
  return state();
});
ipcMain.handle('looper-set-open-at-login', (event, on) => {
  if (own(event)) setOpenAtLogin(!!on);
  return state();
});
ipcMain.on('looper-quit', (event) => { if (own(event)) app.quit(); });

// ---- windows -------------------------------------------------------------------------------------

function webPreferences() {
  return {
    preload: page('preload.js'),
    additionalArguments: ['--looper-version=' + app.getVersion()], // preload.js cannot ask for it
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    autoplayPolicy: 'no-user-gesture-required',
    backgroundThrottling: false,
    spellcheck: false, // the spellchecker downloads dictionaries
  };
}

function togglePanel() {
  if (panel) return panel.close();
  // No caption style (thickFrame): with it Windows 11 frames the panel in a colour of its own (the account's accent
  // under Electron 45, a grey over the panel's border under 26), rounds its corners and fades it in.
  panel = new BrowserWindow({
    ...middle({ width: 440, height: 348 }), parent: win, frame: false, resizable: false, minimizable: false,
    maximizable: false, fullscreenable: false, thickFrame: false, backgroundColor: '#000', webPreferences: webPreferences(),
  });
  panel.on('closed', () => { panel = null; });
  panel.loadFile(page('panel.html'));
}

// Every page the app shows, the panel too: no new windows, no leaving the site, and Esc is the app's.
app.on('web-contents-created', (event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (e, url) => { if (!allowed(url)) e.preventDefault(); });
  // WebRTC's UDP goes straight to whatever address a page names, past the host rules above: it gets no UDP.
  // (On Windows its first UDP socket would also put a firewall prompt over the picture.)
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  // A page may refuse to be left (the console's upload page does while an upload is busy). It is not asked:
  // Alt+F4, Cmd+Q and the panel's Quit always go through.
  contents.on('will-prevent-unload', (e) => e.preventDefault());
  contents.on('before-input-event', (e, input) => {
    if (SMOKE || input.type !== 'keyDown' || input.key !== 'Escape' || input.isAutoRepeat) return;
    e.preventDefault();
    togglePanel();
  });
});

function guard() {
  const ses = session.defaultSession;
  // Whatever a page asks for elsewhere (a redirect, a frame, a picture, a fetch) is never requested.
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowed(details.url) }));
  // An error page in place of the player (a 500 during a deploy) is refused too, so it ends as a load that
  // failed: the window stays black and the next try comes.
  ses.webRequest.onHeadersReceived((details, callback) => callback({ cancel: details.url === HOME.href && details.statusCode >= 400 }));
  // Kept storage is the one permission the player needs (navigator.storage.persist()).
  ses.setPermissionRequestHandler((contents, permission, callback) => callback(permission === 'persistent-storage'));
  ses.setPermissionCheckHandler((contents, permission) => permission === 'persistent-storage');
  // The player downloads nothing. A download a page starts would put a Save dialog over the picture.
  ses.on('will-download', (e) => e.preventDefault());
  // No menu: its shortcuts zoom, reload, leave full screen and open the developer tools. A Mac keeps Quit
  // (Cmd+Q) and the edit shortcuts, which only work there through a menu.
  Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]) : null);
}

function load() {
  clearTimeout(retry);
  win.loadURL(HOME.href).catch(() => {}); // did-fail-load deals with it
}

function retryLater() {
  clearTimeout(retry);
  retry = setTimeout(load, 10000);
}

// The kiosk window, with the page. Alt+F4, Cmd+Q and the panel's Quit all raise 'close' or 'before-quit'
// before the window is gone. When it goes with neither, nobody asked for the end: the site's page closed its
// own window (window.close()), and with its last window gone Electron would end the app. So it is opened again.
let ending = false;
app.on('before-quit', () => { ending = true; });

// A Mac goes into simple full screen as the window opens: the option simpleFullscreen alone only says what a later
// full screen is, and the menu bar and the Dock would stay over the picture.
function kiosk() {
  const w = new BrowserWindow({
    ...target().bounds, frame: false, backgroundColor: '#000', kiosk: !MAC, simpleFullscreen: MAC,
    webPreferences: webPreferences(),
  });
  if (MAC) {
    w.setSimpleFullScreen(true);
    app.focus({ steal: true }); // launchd starts the app at login without making it the active one
  }
  return w;
}

function open() {
  win = kiosk();
  win.on('close', () => { ending = true; });
  win.on('closed', () => { if (!ending) open(); });
  // While the page will not load the window stays black, and the app tries again every 10 seconds. A load that was
  // left for another (-3: a person went on to another page, or the app loads the page again) has not failed.
  win.webContents.on('did-fail-load', (e, code, description, url, isMainFrame) => { if (isMainFrame && code !== -3) retryLater(); });
  win.webContents.on('render-process-gone', load);
  // getURL() names the page on screen, which stays until the next one is shown: the watchdog in start() needs the
  // one being loaded
  win.webContents.on('did-start-navigation', (e, url, inPlace, isMainFrame) => { if (isMainFrame && !inPlace) going = url; });
  load();
}

function start() {
  try { settings = lib.readSettings(fs.readFileSync(settingsFile(), 'utf8')); } catch (e) {}
  if (!MAC) app.setAppUserModelId(lib.APP_ID); // names the Start at login entry, which installer.iss removes by this name
  if (firstStart()) return;
  guard();
  powerSaveBlocker.start('prevent-display-sleep');
  open();
  // From here on an error in this file is written out and passed over: the dialog Electron would show for
  // it would cover the picture.
  process.on('uncaughtException', (e) => console.error(e));

  // Chromium only notices that a page has stopped answering when a key or a click goes unanswered, and a
  // looper gets neither. So the app asks the player page something every 15 seconds, and after three questions
  // in a row with no answer at all it ends the page's process: render-process-gone then loads the page again.
  // Only the player page: the console's pages wait on a person in confirm() and alert(), which looks the same.
  // A load of the player page is watched too: one the site took and never answers ends in no error, and a page
  // that hangs before its load event takes no new load, so after four rounds its process ends and it starts over.
  // That holds whatever is on screen meanwhile (an error page, a console page whose process died). A console page
  // being loaded may wait that long on a slow picture: it is left alone.
  let unanswered = 0;
  let loading = 0; // rounds in a row spent loading
  const answered = () => { unanswered = 0; };
  setInterval(() => {
    const contents = win.webContents; // of the window there is now
    if (contents.isLoadingMainFrame()) {
      unanswered = 0;
      if (going !== HOME.href && contents.getURL() !== '') loading = 0; // '': nothing on screen yet
      else if (++loading === 4) {
        loading = 0;
        contents.forcefullyCrashRenderer();
        load();
      }
    } else {
      loading = 0;
      if (contents.getURL() !== HOME.href) unanswered = 0;
      else if (unanswered === 3) {
        unanswered = 0;
        contents.forcefullyCrashRenderer();
      } else {
        unanswered += 1;
        contents.mainFrame.executeJavaScript('0').then(answered, answered); // an error is an answer too
      }
    }
  }, 15000);

  // When the GPU process dies (a display driver resets or is updated) the video on screen fails with it, while the
  // page goes on answering, and the page may pass over a healthy file for that error: the player page is loaded
  // again, once for each death. Chromium bounds the deaths: with them two seconds apart it drew without the GPU
  // after the third, and ended the app after the sixth (Electron 45; the ninth in 26).
  app.on('child-process-gone', (e, details) => {
    if (details.type === 'GPU' && !ending && win.webContents.getURL() === HOME.href) load();
  });

  // A projector that is switched off and on again leaves and comes back as a display, in several steps:
  // put the window back once they are over.
  let settle;
  const displaysChanged = () => {
    clearTimeout(settle);
    settle = setTimeout(() => fill(target()), 1000);
  };
  for (const name of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(name, displaysChanged);

  app.on('second-instance', () => {
    if (win.isMinimized()) win.restore();
    win.focus();
  });
}

// The smoke run: no network, no login item, and one profile folder that the next smoke run empties. The exit code
// is the answer; the reason for a 1 goes to stderr, for the log of a build on a Mac that nobody sits at.
function smokeRun() {
  guard();
  let over = false;
  const end = (failure) => {
    if (over) return; // app.exit() takes a moment, and the question to the page fails in it
    over = true;
    if (failure) console.error('smoke: ' + failure);
    app.exit(failure ? 1 : 0);
  };
  setTimeout(() => end('the clip had not played twice after 30 seconds'), 30000);
  const w = new BrowserWindow({ width: 640, height: 360, backgroundColor: '#000', webPreferences: webPreferences() });
  // Then, on a Mac only, the kiosk window as open() opens it, which must be in simple full screen. On Windows the
  // smoke run never covers the screen.
  const macKiosk = () => (MAC && !kiosk().isSimpleFullScreen() ? 'the kiosk window is not in simple full screen' : '');
  w.loadFile(page('smoke.html'))
    .then(() => w.webContents.executeJavaScript('played')) // smoke.js: '' once the clip has played twice
    .then((failure) => failure || macKiosk())
    .then(end, (e) => end(String(e)));
}

if (SMOKE) {
  // One profile folder for every smoke run, emptied first, so that builds do not pile them up in the temporary folder.
  const dir = path.join(os.tmpdir(), 'looper-smoke');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} // a smoke run still going holds it: share it
  app.setPath('userData', dir);
  app.whenReady().then(smokeRun);
} else if (app.requestSingleInstanceLock()) {
  app.whenReady().then(start);
} else {
  app.quit(); // already running
}
