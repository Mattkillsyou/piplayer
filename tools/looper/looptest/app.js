// Loop test kit: the real app (../main.js, as it is) for looptest.py's app runs. This gives it a
// profile of the run's own and signs it up as a computer through the player page's own forms, with
// nobody at the keyboard, then writes what the page holds to a file that looptest.py reads.
//
//   set LOOPER_URL=http://127.0.0.1:8788/play  LOOPTEST_PROFILE=<folder>  LOOPTEST_STATE=<file>
//   set LOOPTEST_NAME=STUDIO  LOOPTEST_USER=admin  LOOPTEST_PASSWORD=...  LOOPTEST_ITEMS=<sha256,...>
//   electron app.js
//
// Settings come by environment because the app reads its own arguments (--smoke).
'use strict';
const { app } = require('electron');
const fs = require('fs');

const env = process.env;
fs.mkdirSync(env.LOOPTEST_PROFILE, { recursive: true });
app.setPath('userData', env.LOOPTEST_PROFILE); // before main.js takes its single-instance lock there
app.setVersion(require('../package.json').version); // from source it would be Electron's own

// Runs in the page every second: one step of signing up per page load (Sign in, the sign-in form, the
// name form), then what the page holds now. Never the token.
function look(name, user, password) {
  var $ = function (id) { return document.getElementById(id); };
  var read = function (key) { try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; } };
  var device = read('looper.device') || {}, shown = read('looper.manifest'), setup = $('play-setup'), error = $('play-error');
  var secret = document.querySelector('input[name=password]'), did = '';
  if (!window.looptestDone) {
    if (secret && location.pathname === '/login') {
      secret.form.elements.username.value = user;
      secret.value = password;
      secret.form.requestSubmit();
      did = 'signed in';
    } else if (setup && !setup.hidden && $('play-form')) {
      $('play-name').value = name;
      $('play-form').requestSubmit();
      did = 'named it';
    } else if (setup && !setup.hidden && $('play-signin')) {
      $('play-signin').click();
      did = 'asked to sign in';
    }
    window.looptestDone = !!did;
  }
  return {
    url: location.href, did: did, device_id: device.device_id || null, name: device.name || null,
    items: shown && shown.playlist ? shown.playlist.items.map(function (i) { return i.sha256; }) : [],
    error: error && !error.hidden ? error.textContent : '',
  };
}

let watched = null;
app.on('web-contents-created', (event, contents) => {
  if (watched) return; // the kiosk window's, which comes first
  watched = contents;
  const script = `(${look})(${[env.LOOPTEST_NAME, env.LOOPTEST_USER, env.LOOPTEST_PASSWORD].map((v) => JSON.stringify(v || '')).join(', ')})`;
  let acts = 0;
  const timer = setInterval(() => {
    if (contents.isDestroyed()) return clearInterval(timer);
    contents.executeJavaScript(script).then((state) => {
      acts += !!state.did;
      // A password the console refuses would bring the sign-in form back for ever.
      if (acts > 8) state.error = state.error || 'gave up signing up after 8 steps';
      fs.writeFileSync(env.LOOPTEST_STATE + '.new', JSON.stringify(state));
      fs.renameSync(env.LOOPTEST_STATE + '.new', env.LOOPTEST_STATE);
      // Once the playlist is on screen nothing more is asked of the page while it is measured.
      if (state.items.join(',') === env.LOOPTEST_ITEMS || acts > 8) clearInterval(timer);
    }, () => {}); // a page that is loading: the next second asks again
  }, 1000);
});

require('../main.js');
