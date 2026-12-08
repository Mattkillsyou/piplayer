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
  const elsewhere = 'http://127.0.0.1:' + new URLSearchParams(location.search).get('elsewhere');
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
    r.worker = (await navigator.serviceWorker.ready).active.state;
    frame.remove();
  } catch (e) {
    r.error = String(e && e.stack || e);
  }
  await report(r);

  // a navigation elsewhere: this page must still be on the screen afterwards, and go on to do what it is told
  location.href = elsewhere + '/navigation';
  await sleep(1000);

  for (;;) {
    const next = await (await fetch('/next')).text();
    if (next === 'reload') location.reload();
    if (next === 'redirect') location.href = '/redirect?to=navigation';
    if (next === 'close') window.close(); // the site's page may not end the app
    if (next === 'veto') {
      // a page that refuses to be left, as the console's upload page does while an upload is busy
      window.onbeforeunload = (e) => { e.preventDefault(); e.returnValue = 'stay'; return 'stay'; };
      await report({ veto: true });
    }
    if (next === 'hang') {
      await report({ hanging: true });
      for (;;); // the page stops answering
    }
    await sleep(300);
  }
})();
