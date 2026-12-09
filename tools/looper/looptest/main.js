// Loop test harness: plays one clip N times in a black 1280x720 window at the top left of the
// primary display (with --full, over the whole of it, as the app does), by the loop method under
// test, writes what the page measured, and exits.
//
//   electron main.js --clip=clip_30_sound.mp4 --fps=30 --frames=300 --method=dual --loops=5 --out=page.json [--full]
//
// method is loop, dual, hitch or lateswap (see page.html). For dual, --trigger=rvfc|ended|timeupdate picks
// what starts the swap, and --lead=<ms> fixes the head start the waiting video gets instead of
// measuring it. looptest.py runs this and watches the screen meanwhile; on a machine with no
// ffmpeg it runs alone, and the result file still carries the gap at every loop point as
// requestVideoFrameCallback saw it.
//
// The page and the clip are served from 127.0.0.1, because the real player page plays a Blob it
// fetched over HTTP, never a file:// source. No npm dependencies.
'use strict';
const { app, BrowserWindow, screen } = require('electron');
const fs = require('fs');
const http = require('http');
const path = require('path');

const arg = (name) => app.commandLine.getSwitchValue(name);
const clip = arg('clip');
const out = path.resolve(arg('out') || 'looptest-page.json');
if (!clip || !arg('fps') || !arg('frames')) {
  console.error('main.js needs --clip, --fps and --frames');
  app.exit(2);
}

// One screen pixel per CSS pixel, so the window is 1280x720 on screen at any display scale and
// the grab finds the block row where it expects it. Full screen the video fills the display as
// large as fits, centred, as the player page shows it.
app.commandLine.appendSwitch('force-device-scale-factor', '1');
// A profile per Electron version: an older one must not open what a newer one wrote.
app.setPath('userData', path.join(path.dirname(out), 'profile-' + process.versions.electron));

const server = http.createServer((req, res) => {
  if (req.method === 'POST') { // the page's result: write it and leave
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const gpu = app.getGPUFeatureStatus(); // says whether this was a software-rendered run
      const result = Object.assign(JSON.parse(body), { electron: process.versions.electron, chrome: process.versions.chrome,
        compositing: gpu.gpu_compositing, decode: gpu.video_decode });
      fs.writeFileSync(out, JSON.stringify(result, null, 1));
      console.log(result.error ? 'error: ' + result.error : result.summary);
      res.end();
      app.exit(result.error ? 1 : 0);
    });
  } else if (req.url === '/clip') {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fs.statSync(clip).size });
    fs.createReadStream(clip).pipe(res);
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    fs.createReadStream(path.join(__dirname, 'page.html')).pipe(res);
  }
});

app.whenReady().then(() => {
  server.listen(0, '127.0.0.1', () => {
    const full = app.commandLine.hasSwitch('full');
    const win = new BrowserWindow({
      ...(full ? screen.getPrimaryDisplay().bounds : { x: 0, y: 0, width: 1280, height: 720 }), kiosk: full,
      frame: false, resizable: false, backgroundColor: '#000',
      webPreferences: { backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' },
    });
    win.setAlwaysOnTop(true, 'screen-saver'); // over the taskbar and anything else that is topmost
    const query = ['method', 'loops', 'fps', 'frames', 'trigger', 'lead'].filter(arg).map((k) => k + '=' + encodeURIComponent(arg(k))).join('&');
    win.loadURL('http://127.0.0.1:' + server.address().port + '/?' + query);
  });
});
