// The stand-in page's script (see standin.html). It reports once per load, then does what shell_test.py
// asks next. Each thing the shell must refuse is tried for real; the server on the other port counts
// whatever reaches it.
'use strict';
(async () => {
  const report = (body) => fetch('/report', { method: 'POST', body: JSON.stringify(body) });
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const ending = (promise) => promise.then(() => 'resolved', (e) => e.name); // how a promise ended
  const picture = (src) => new Promise((done) => {
    const img = new Image();
    img.onload = () => done('loaded');
    img.onerror = () => done('error');
    img.src = src;
  });
  const there = '127.0.0.1:' + new URLSearchParams(location.search).get('elsewhere'); // the other origin
  const elsewhere = 'http://' + there;
  // what a worker answers when it is sent an address to open a WebSocket to (the worker script is in shell_test.py)
  const answer = (from, ask) => new Promise((done) => {
    from.onmessage = (m) => done(m.data);
    setTimeout(() => done('no answer'), 5000);
    ask();
  });
  const r = { controlledAtStart: !!navigator.serviceWorker.controller };
  try {
    // window.looper
    r.looper = Object.keys(window.looper).sort().map((k) => k + ':' + typeof window.looper[k]);
    r.platform = looper.platform;
    r.version = looper.version;
    r.state = await looper.getState();
    // the three calls that change something, made by the site: nothing may change
    r.setDisplayKnown = await looper.setDisplay(r.state.display);
    r.setDisplayUnknown = await looper.setDisplay(123456789);
    r.setOpenAtLogin = await looper.setOpenAtLogin(!r.state.openAtLogin);
    looper.quit();

    // other origins
    r.open = [window.open(elsewhere + '/open'), window.open('/nothing'), window.open('about:blank')].map(String);
    r.fetch = await ending(fetch(elsewhere + '/fetch', { mode: 'no-cors' }));
    r.redirectedFetch = await ending(fetch('/redirect?to=fetch', { mode: 'no-cors' }));
    r.picture = await picture(elsewhere + '/picture');
    const frame = document.createElement('iframe');
    frame.src = elsewhere + '/frame';
    document.body.append(frame);

    // permissions: all refused but kept storage
    r.notifications = await Notification.requestPermission();
    r.geolocation = await new Promise((done) => navigator.geolocation.getCurrentPosition(
      () => done('granted'), (e) => done(e.code), { timeout: 3000 })); // 1 is "permission denied"
    r.geolocationQuery = (await navigator.permissions.query({ name: 'geolocation' })).state;
    r.microphone = await ending(navigator.mediaDevices.getUserMedia({ audio: true }));
    r.persist = await navigator.storage.persist();
    r.persisted = await navigator.storage.persisted();

    // what the player needs must still work: a Blob address plays with its sound on and no click,
    // a data: picture loads, a service worker takes the page
    const video = document.createElement('video');
    video.width = 100;
    video.src = URL.createObjectURL(await (await fetch('/clip.mp4')).blob());
    document.body.append(video);
    r.play = await ending(video.play());
    await sleep(700);
    r.playing = { muted: video.muted, moved: video.currentTime > 0, pictures: video.getVideoPlaybackQuality().totalVideoFrames > 0 };
    video.remove();
    r.dataPicture = await picture('data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==');
    await navigator.serviceWorker.register('/sw.js', { scope: '/play' });
    const worker = (await navigator.serviceWorker.ready).active;
    r.worker = worker.state;
    // other origins by ways Electron's webRequest never hears of: a WebSocket from a shared worker and from the
    // service worker, WebTransport (QUIC over UDP), and a name to look up, which shell_test.py searches the app's
    // net log for. The name is one of this computer's own, and the shared worker asks for the other origin as
    // localhost: an app that does look them up sends nothing out for it. Once is enough, on the load before the
    // service worker has the page: under Electron 26 a refused connection takes two seconds.
    // WebRTC is tried later, only once shell_test.py has seen that it cannot raise a firewall prompt ('rtc' below).
    if (!r.controlledAtStart) {
      // also once: a download the page starts by itself, which would put a Save dialog over the picture, and a
      // paste by script, which Electron 26 allows with nobody asked. The app refuses both.
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(['looper']));
      link.download = 'looper-test.txt';
      link.click();
      r.paste = document.execCommand('paste');
      document.head.insertAdjacentHTML('beforeend', '<link rel="dns-prefetch" href="//looper-test-prefetch.localhost">');
      const transport = new WebTransport('https://' + there);
      for (const end of [transport.ready, transport.closed]) end.catch(() => {});
      const shared = new SharedWorker('/sw.js').port;
      [r.sharedWorkerSocket, r.serviceWorkerSocket] = await Promise.all([
        answer(shared, () => shared.postMessage('ws://' + there.replace('127.0.0.1', 'localhost') + '/shared-worker')),
        answer(navigator.serviceWorker, () => worker.postMessage('ws://' + there + '/service-worker'))]);
    }
    frame.remove();
  } catch (e) {
    r.error = String(e && e.stack || e);
  }
  await report(r);

  // a navigation elsewhere: this page must still be on the screen afterwards, and go on to do what it is told
  location.href = elsewhere + '/navigation';
  await sleep(1000);

  let rtc; // a WebRTC connection, kept open once shell_test.py asks for one
  for (;;) {
    const next = await (await fetch('/next')).text();
    if (next === 'reload') location.reload();
    if (next === 'redirect') location.href = '/redirect?to=navigation';
    if (next === 'close') window.close(); // the site's page may not end the app
    if (next === 'other') location.href = '/leaving'; // pages of the site: one left while it loads, then one that stops answering (shell_test.py)
    if (next === 'veto') {
      // a page that refuses to be left, as the console's upload page does while an upload is busy
      window.onbeforeunload = (e) => { e.preventDefault(); e.returnValue = 'stay'; return 'stay'; };
      await report({ veto: true });
    }
    if (next === 'rtc') {
      // a WebRTC connection, with no offer and so no gathering: Chromium logs how it may route
      rtc = new RTCPeerConnection();
      await report({ rtc: 'made' });
    }
    if (next === 'hang') {
      await report({ hanging: true });
      for (;;); // the page stops answering
    }
    await sleep(300);
  }
})();
