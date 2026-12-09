// The shell's rules, checked with no window open:  npm test  (node --test test/lib.test.js)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const lib = require('../lib');

// A made-up install folder with a space in it, as the real one has.
const APP = path.resolve(os.tmpdir(), 'Projection5000 Looper', 'resources', 'app');
const SITE = 'https://projection5000.com';
const own = (name) => pathToFileURL(path.join(APP, name)).href;
const allowed = (url, origin = SITE) => lib.allowed(url, origin, APP);

test('the origin rule lets the one site through', () => {
  for (const url of [SITE + '/play', SITE + '/login?next=/play', SITE + '/static/play.js', SITE + '/api/media/a%20b.mp4',
    'blob:' + SITE + '/0f6a2d0e-8a34-4b5e-9d0c-0a1b2c3d4e5f']) { // the player's media is a Blob address of the site
    assert.equal(allowed(url), true, url);
  }
  assert.equal(allowed('http://127.0.0.1:5000/play', 'http://127.0.0.1:5000'), true);
});

test('the origin rule refuses every other origin', () => {
  for (const url of ['https://www.projection5000.com/play', 'https://upload.projection5000.com/', 'http://projection5000.com/play',
    'https://projection5000.com:8443/play', 'https://projection5000.com.evil.example/play', 'https://projection5000.com@evil.example/play',
    'https://evil.example/?next=https://projection5000.com/play', 'wss://projection5000.com/socket',
    'blob:https://evil.example/0f6a2d0e-8a34-4b5e-9d0c-0a1b2c3d4e5f']) {
    assert.equal(allowed(url), false, url);
  }
  assert.equal(allowed('http://127.0.0.1:5001/play', 'http://127.0.0.1:5000'), false, 'another port');
  assert.equal(allowed('http://localhost:5000/play', 'http://127.0.0.1:5000'), false, 'another name for the same machine');
});

test('the origin rule refuses addresses that have no origin, whatever the site is', () => {
  for (const url of ['about:blank', 'data:text/html,<h1>hi</h1>', 'javascript:alert(1)', 'chrome://gpu/',
    'devtools://devtools/bundled/inspector.html', '', 'not an address', undefined]) {
    assert.equal(allowed(url), false, String(url));
    // every one of these has the origin "null": a site whose own origin is "null" must not let them all in
    assert.equal(allowed(url, 'null'), false, String(url) + ' against a null origin');
  }
});

test('the origin rule lets the app\'s own pages through, and no other file', () => {
  for (const name of ['panel.html', 'panel.js', 'smoke.mp4', path.join('fonts', 'Silkscreen-Bold.woff2')]) {
    assert.equal(allowed(own(name)), true, name);
    assert.equal(lib.ownPage(own(name), APP), true, name);
  }
  const outside = [
    pathToFileURL(path.resolve(APP, '..', 'secret.txt')).href,
    own('panel.html').replace('panel.html', '../../secret.txt'), // a URL parser folds the dots away
    own('panel.html').replace('panel.html', '%2e%2e/secret.txt'),
    pathToFileURL(APP + '-evil/panel.html').href, // a neighbour whose name starts like the app's folder
    pathToFileURL(APP).href, // the folder itself
    'file://server/share/panel.html',
  ];
  for (const url of outside) {
    assert.equal(allowed(url), false, url);
    assert.equal(lib.ownPage(url, APP), false, url);
  }
  assert.equal(lib.ownPage(SITE + '/play', APP), false, 'the site is not one of the app\'s pages');
  assert.equal(lib.ownPage(undefined, APP), false);
});

test('the network stack finds the site\'s own host and port, and port 1 of this computer in place of everything else', () => {
  const rules = (url) => lib.hostRules(new URL(url));
  assert.equal(rules(SITE + '/play'), 'MAP projection5000.com:443 projection5000.com:443 , MAP * 127.0.0.1:1');
  assert.equal(rules('http://127.0.0.1:5000/play?elsewhere=5001'), 'MAP 127.0.0.1:5000 127.0.0.1:5000 , MAP * 127.0.0.1:1');
  assert.equal(rules('http://localhost/play'), 'MAP localhost:80 localhost:80 , MAP * 127.0.0.1:1');
});

test('looper.json counts only when it holds an object: anything else is a first start, not a crash', () => {
  assert.deepEqual(lib.readSettings('{"loginSet":true,"display":{"id":22}}'), { loginSet: true, display: { id: 22 } });
  for (const text of ['5', '"x"', 'null', 'true', '[]', '[{"loginSet":true}]', '', '{', 'not json']) {
    assert.deepEqual(lib.readSettings(text), {}, text);
  }
});

const A = { id: 11, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 } };
const B = { id: 22, bounds: { x: 1920, y: 0, width: 1280, height: 800 }, size: { width: 1280, height: 800 } };
const remembered = (d) => ({ id: d.id, bounds: d.bounds });

test('the window goes to the remembered display while it is connected', () => {
  assert.equal(lib.pickDisplay([A, B], remembered(B), A), B);
  assert.equal(lib.pickDisplay([A, B], remembered(A), B), A, 'even when another display is the primary one');
  const bigger = { ...B, bounds: { ...B.bounds, width: 1920, height: 1080 } };
  assert.equal(lib.pickDisplay([A, bigger], remembered(B), A), bigger, 'known by its id, though its size changed');
});

test('the window waits on the primary display while the remembered one is gone, and goes back when it returns', () => {
  const choice = remembered(B);
  assert.equal(lib.pickDisplay([A], choice, A), A, 'projector off');
  assert.equal(lib.pickDisplay([A, B], choice, A), B, 'projector on again');
});

test('a display that came back under a new id is known by its place on the desktop', () => {
  const again = { ...B, id: 33 };
  assert.equal(lib.pickDisplay([A, again], remembered(B), A), again);
  const moved = { ...B, id: 33, bounds: { ...B.bounds, x: -1280 } };
  assert.equal(lib.pickDisplay([A, moved], remembered(B), A), A, 'another id in another place is another display');
  const resized = { ...B, id: 33, bounds: { ...B.bounds, width: 1920, height: 1080 } };
  assert.equal(lib.pickDisplay([A, resized], remembered(B), A), A, 'another id and another size is another display');
});

test('with nothing remembered, or a record that makes no sense, the window is on the primary display', () => {
  assert.equal(lib.pickDisplay([A, B], undefined, B), B);
  assert.equal(lib.pickDisplay([A, B], null, A), A);
  assert.equal(lib.pickDisplay([A, B], 7, A), A);
  assert.equal(lib.pickDisplay([A, B], { id: 99 }, A), A);
});

test('displays are listed in order, numbered from 1, with their size', () => {
  assert.deepEqual(lib.displayList([A, B]), [{ id: 11, label: '1: 1920 x 1080' }, { id: 22, label: '2: 1280 x 800' }]);
  assert.deepEqual(lib.displayList([]), []);
});

const EXE = '/Applications/Projection5000 Looper.app/Contents/MacOS/Projection5000 Looper';

test('the LaunchAgent starts the app at login and again after a crash, not after Quit', () => {
  assert.equal(lib.APP_ID, 'com.mattbrown.projection5000.looper');
  assert.equal(lib.launchAgent(EXE), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.mattbrown.projection5000.looper</string>
  <key>ProgramArguments</key>
  <array>
    <string>${EXE}</string>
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
`);
});

test('a path with XML characters in it is escaped in the LaunchAgent', () => {
  const text = lib.launchAgent('/Users/a&b/<x>/Looper');
  assert.ok(text.includes('<string>/Users/a&amp;b/&lt;x&gt;/Looper</string>'), text);
});

// Only a Mac has plutil: there the text is read back as launchd will read it.
test('macOS reads the LaunchAgent back as written', { skip: process.platform !== 'darwin' }, () => {
  const exe = '/Users/a&b/<x>/Projection5000 Looper';
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'looper-agent-')), 'agent.plist');
  fs.writeFileSync(file, lib.launchAgent(exe));
  execFileSync('plutil', ['-lint', file]);
  const read = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }));
  assert.deepEqual(read, { Label: lib.APP_ID, ProgramArguments: [exe], RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false }, ProcessType: 'Interactive' });
});

test('--smoke is the smoke run, from source and packaged, and nothing that only looks like it', () => {
  assert.equal(lib.smoke(['C:\\Programs\\Projection5000 Looper\\Projection5000 Looper.exe', '--smoke']), true);
  assert.equal(lib.smoke(['C:\\looper-electron\\v45.6.1\\electron.exe', 'C:\\looper\\tools\\looper', '--smoke']), true);
  assert.equal(lib.smoke(['/Applications/Projection5000 Looper.app/Contents/MacOS/Projection5000 Looper']), false);
  assert.equal(lib.smoke(['electron', '.', '--smoke-test']), false);
  assert.equal(lib.smoke(['electron', '.', '--user-data-dir=/tmp/--smoke']), false);
});
