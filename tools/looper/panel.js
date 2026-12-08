// The Esc panel's three controls, through window.looper (preload.js) like any page.
'use strict';
const display = document.getElementById('display');
const login = document.getElementById('login');

// Every call answers with the state as it now is, so the panel always shows what the app really did.
function show(state) {
  display.replaceChildren(...state.displays.map((d) => new Option(d.label, d.id, false, d.id === state.display)));
  login.checked = state.openAtLogin;
}

display.onchange = () => looper.setDisplay(Number(display.value)).then(show);
login.onchange = () => looper.setOpenAtLogin(login.checked).then(show);
document.getElementById('quit').onclick = () => looper.quit();
looper.getState().then(show);
