// window.looper on every page the app shows. The player page reads platform and version, and knows by
// window.looper that it runs in the app. The other four are for the Esc panel: main.js ignores the three
// that change something unless the caller is one of the app's own pages.
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const flag = '--looper-version=';

contextBridge.exposeInMainWorld('looper', {
  platform: process.platform,
  version: process.argv.find((a) => a.startsWith(flag)).slice(flag.length),
  getState: () => ipcRenderer.invoke('looper-get-state'),
  setDisplay: (id) => ipcRenderer.invoke('looper-set-display', id),
  setOpenAtLogin: (on) => ipcRenderer.invoke('looper-set-open-at-login', on),
  quit: () => { ipcRenderer.send('looper-quit'); },
});
