// The player page's script (src/pages/play.js sends the frame). A computer that opens /play becomes a
// looper: somebody signed in to the console names it once, and from then on it holds a device token
// of its own and plays what the console sends it, as a Raspberry Pi player does: the same sync, the
// same files, the same commands and screenshots.
//
//   localStorage  looper.device    {device_id, name, token}, as POST /play/register answered
//                 looper.manifest  the sync answer now on screen, so a start with no network plays
//   IndexedDB     "looper", store "pieces": <sha256>:<n> is piece n of a file (a Blob of 16 MiB, the
//                 last one shorter), <sha256>:ok is true once the whole file passed its check
//
// In the desktop app (tools/looper) window.looper exists: sound is on at once, and the app sees to
// full screen and to a screen that stays awake. A plain browser gives sound and full screen for one
// click, so there is a Start button. Kept within what Chrome 102 runs.
(function () {
  'use strict';

  // ---- the decisions, as plain functions (test/play_page.test.js) ---------------------------------

  const PIECE = 16777216; // bytes in a stored piece

  // The byte ranges a file is fetched and stored in: [first, last] of every piece.
  function ranges(size) {
    const all = [];
    for (let a = 0; a < size; a += PIECE) all.push([a, Math.min(a + PIECE, size) - 1]);
    return all;
  }

  const items = (m) => (m && m.playlist && m.playlist.items) || [];
  // What a sync answer plays, as one value: its playlist hash, or null with nothing to play.
  const hashOf = (m) => (items(m).length ? m.playlist.hash : null);

  // The file to fetch next: the first item, in playlist order, that is neither checked nor failed.
  function nextFile(list, ok, failed) {
    return list.find((it) => !ok.has(it.sha256) && !failed.has(it.sha256)) || null;
  }

  // The pieces of a file still to fetch, given the keys stored for it.
  function missing(item, keys) {
    const have = new Set(keys);
    return ranges(item.size_bytes).map((r, i) => i).filter((i) => !have.has(item.sha256 + ':' + i));
  }

  // What a fresh sync answer means for the one on screen: 'same' (nothing changes), 'idle' (nothing
  // to play: switch at once), 'switch' (every file is checked or failed: switch at once) or 'wait'
  // (the one on screen plays on while the files come in).
  function verdict(shown, fresh, ok, failed) {
    if (hashOf(fresh) === hashOf(shown)) return 'same';
    if (hashOf(fresh) === null) return 'idle';
    return items(fresh).every((it) => ok.has(it.sha256) || failed.has(it.sha256)) ? 'switch' : 'wait';
  }

  // The stored keys nothing uses: every key whose sha256 is none of the items of the playlist on
  // screen, nor of the one coming in, nor that of the file in flight (an item, or null): a download
  // given up halfway is not deleted under the one that goes on.
  function stale(keys, shown, coming, inFlight) {
    const used = new Set(items(shown).concat(items(coming), inFlight || []).map((it) => it.sha256));
    return keys.filter((key) => !used.has(String(key).split(':')[0]));
  }

  // How an item is shown: a picture for `seconds`, or a video to its end with `seconds` as a cut-off
  // (null: none). The console's rule is playSeconds in src/manifest.js. An animated GIF is a video to
  // the console and a picture here, where an <img> animates it.
  function showing(item) {
    const eff = item.effective_duration_seconds > 0 ? item.effective_duration_seconds : null;
    const nat = item.natural_duration_seconds > 0 ? item.natural_duration_seconds : null;
    if (item.media_type === 'image') return { picture: true, seconds: eff || 10 };
    if (String(item.filename).toLowerCase().endsWith('.gif')) return { picture: true, seconds: eff || nat || 10 };
    return { picture: false, seconds: eff };
  }

  // A WebP over 32 MiB cannot play. While the header of a WebP does not parse, Chromium copies all
  // it has of the file again for every part that comes in, on the page's one thread: a crafted WebP
  // of 600 MB held that thread for 32 s, one of 100 MiB for 1.2 s and for 2.6 s on a thread four
  // times slower, one of 32 MiB under 60 ms there (Chrome 158, Electron 26 and 45); a valid one whose
  // frame comes after a long chunk does the same. The bytes pick the decoder, not the name, so the
  // first bytes say what is a WebP. A JPEG or BMP of any size can play, a GIF or PNG when its frames
  // lie near enough (framed).
  const WEBP_MAX = 33554432;
  const tooBig = (item, bytes) => item.size_bytes > WEBP_MAX && /^RIFF[\s\S]{4}WEBP/.test(String.fromCharCode.apply(null, bytes.slice(0, 12)));

  // A GIF or PNG holds that thread the same way when its frames lie far apart: Chromium parses again
  // all it has since the last frame it found (Chrome 158 and Electron 45, not Electron 26). A crafted
  // PNG of 300 MB with one long chunk before its first IDAT held it 10 to 11.5 s at every cycle, one
  // of 32 MiB with 2.8 million empty chunks there 2.4 s, a GIF with 300 MB between two frames 3 to 6 s,
  // one with 32 MiB of 1-byte sub-blocks between each two 17 to 19.5 s. What counts is what the decoder
  // parses: a step is a chunk, or a GIF's block, image or sub-block. So a PNG's first IDAT starts at
  // most 32 MiB and 32,768 steps in (real ones within 1 MB and 90), and a GIF has a frame start in every
  // 32,768 steps up to its trailer (a 4K frame of noise takes 26,000): at that edge a file of 300 MB held
  // the thread at most 0.41 s. The walk reads 1 MiB at a time, with little work between two reads.
  async function framed(blob) {
    const head = String.fromCharCode.apply(null, new Uint8Array(await blob.slice(0, 8).arrayBuffer())), png = /^\x89PNG\r\n\x1A\n/.test(head);
    if (!png && !/^GIF8[79]a/.test(head)) return true;
    let at = png ? 8 : 10, steps = 0, mode = 'screen', base = 0, view = new DataView(new ArrayBuffer(0));
    for (;;) {
      if (++steps > 32768 || png && at > WEBP_MAX) return false;
      if (at + (png ? 8 : 1) > base + view.byteLength) {
        if (at + (png ? 8 : 1) > blob.size) return true; // the end of the file, at most 32,768 steps past the last frame start
        base = at;
        view = new DataView(await blob.slice(at, at + 1048576).arrayBuffer());
      }
      const b = view.getUint8(at - base);
      if (png) { // a chunk: its length, its type
        if (view.getUint32(at - base + 4) === 0x49444154) return true; // IDAT
        at += 12 + view.getUint32(at - base);
      } else if (mode === 'data') { // the length of a sub-block; 0 ends them
        at += b + 1;
        if (!b) mode = 'block';
      } else if (mode !== 'block') { // the packed byte of the screen or of an image: a colour table follows when its top bit is set
        at += (b & 0x80 ? 3 << ((b & 7) + 1) : 0) + (mode === 'screen' ? 3 : 2);
        mode = mode === 'screen' ? 'block' : 'data';
      } else if (b === 0x2C) { // an image: a frame starts
        steps = 0;
        at += 9;
        mode = 'image';
      } else if (b === 0x21) { // an extension: its label, then sub-blocks
        at += 2;
        mode = 'data';
      } else return true; // the trailer, or a byte no decoder reads past
    }
  }

  // Where a video's picture ends, in media seconds: at its duration, at the end of its cut-off
  // (`seconds` from its first frame's time `first`), or where its frames have shown the picture to
  // end (`tail`, none until it is learned), whichever comes first. `duration` is the end of the
  // longest track: a sound that runs on past the last frame would hold that frame at every loop point.
  const endOf = (duration, first, seconds, tail) => Math.min(duration, seconds ? first + seconds : Infinity, tail || Infinity);

  // What a play-through has shown of where its picture ends, after a frame at `time` (`seen`: what it
  // had shown before, or nothing): the latest frame's time and the step between two frames in a row
  // that came most often (`count`: how often each step came, by the millisecond), which is one
  // frame's length. The end is one step after the latest frame, `last + step`, Infinity until two
  // frames have come. A gap in the middle (a busy moment) only makes one step longer and does not move
  // the end, nor does one odd short step in a file of variable frame rate, which as the shortest step
  // cut its last frame to one refresh at every loop point. A gap over the last frames (a busy moment
  // at the very end) gives an end too early, and the loop then keeps those frames off screen for the
  // page's life.
  function seenAfter(seen, time) {
    if (!seen) return { last: time, step: Infinity, count: {} };
    if (time <= seen.last) return seen;
    const step = time - seen.last, ms = Math.round(step * 1000), n = seen.count[ms] = (seen.count[ms] || 0) + 1;
    return { last: time, step: n > (seen.count[Math.round(seen.step * 1000)] || 0) ? step : seen.step, count: seen.count };
  }

  // The end a file keeps (`tail`: what it kept before, or nothing) after a play-through to its end in
  // sight showed `seen`: that of the play-through whose frames came closest together, and of two as
  // close the later one. A busy thread misses frames, so its step is longer, never shorter: one that
  // missed every other frame learns a step of two frames and an end a frame late, which a quiet
  // play-through then corrects, and a busy one never moves the end a quiet one showed.
  function kept(tail, seen) {
    const end = seen.last + seen.step, step = Math.round(seen.step * 1000);
    if (!(end < Infinity)) return tail;
    return !tail || step < tail.step || (step === tail.step && end > tail.end) ? { end, step } : tail;
  }

  // Whether a video's picture can end before its duration, so that an end is learned: when a sound
  // runs on past its last frame. Without sound the duration is where the last frame ends, and that
  // frame may be held long (a still at the end), which a learned end would cut at every loop. A
  // muted video decodes its sound too. A file whose duration the browser does not know keeps
  // learning, and so does every file in a browser that does not count the sound it decodes.
  const mayEndEarly = (v) => v.webkitAudioDecodedByteCount !== 0 || !(v.duration < Infinity);

  // Whether a file's first bytes are of the class its name says, for the eleven kinds an upload may
  // be (src/uploads.js): a picture's name needs the bytes of one of the five picture kinds, a video's
  // name those of a video container (contracts E20). Files named for another kind of their class are
  // common, and the Pis play them. The browser picks a decoder by the bytes, not by the name: a
  // picture named .jpg that is an AVIF inside would reach a decoder its name never asked for. So the
  // picture signatures are the browser's own, which it tries before AVIF's: a looser 'GIF8' passed
  // 'GIF8ftypavif', an AVIF to the browser. This stops that, not a crafted file of the class its name
  // says (an AV1 track in an MP4 passes).
  const PICTURE = /^(\xFF\xD8\xFF|\x89PNG\r\n\x1A\n|GIF8[79]a|RIFF[\s\S]{4}WEBPVP|BM)/;
  // A video's name: the browser's FFmpeg opens a file with the demuxer that wins on its first PROBE
  // bytes, and that must be mov (ISO BMFF, QuickTime) or matroska (Matroska, WebM), never one for
  // sound (wav, mp3, aac, flac), which no upload's name can reach. Mov wins there with 95 or more for
  // a first box whose type it reads at byte 4: ftyp, or an atom an old QuickTime file starts with
  // (moov, mdat, free, wide), against 51 at most for a sound demuxer when no WAV's RIFF, RIFX, RF64 or
  // BW64 starts the file. So not 'skip', which mov scores 50; not a size under 8 (for a 64-bit one,
  // under 16 or of 2^63 and more, below 0 to it), with which it reads no box type; not ftyp of brand
  // jp2, jpx or jxl, nor hdlr....mhlrMPEG (an MPEG-PS in a MOV) in those bytes, for which it scores 5.
  // Each of those let an MP3, an ADTS or a WAV play under a video's name, sound and no picture
  // (Chrome 158, Electron 26 and 45).
  const PROBE = 2048;
  const BOX = /^(?!RIFF|RIFX|RF64|BW64|\x00{3}[\x02-\x07]|\x00{3}\x01[\s\S]{4}(?:[\x80-\xFF]|\x00{7}[\x00-\x0F])|[\s\S]{4}ftyp(?:jp2 |jpx |jxl )|[\s\S]*hdlr[\s\S]{4}mhlrMPEG)[\s\S]{4}(?:ftyp|moov|mdat|free|wide)[\s\S]{8}/;
  // Matroska wins there when its header is whole in those bytes: the header's length is an EBML
  // number at byte 4, whose first byte's leading zero bits say how many more bytes it has.
  function matroska(head) {
    const n = Math.clz32(head.charCodeAt(4)) - 23; // 9: no number
    let length = head.charCodeAt(4) & (0xFF >> n);
    for (let i = 5; i < 4 + n; i++) length = length * 256 + head.charCodeAt(i);
    return n <= 8 && 4 + n + length <= head.length;
  }
  function looksLike(filename, bytes) {
    const name = String(filename).toLowerCase(), head = String.fromCharCode.apply(null, bytes.slice(0, PROBE));
    if (/\.(jpe?g|png|gif|webp|bmp)$/.test(name)) return PICTURE.test(head);
    return /\.(mp4|mov|m4v|mkv|webm)$/.test(name) && (/^\x1A\x45\xDF\xA3/.test(head) ? matroska(head) : BOX.test(head));
  }

  // The index of the item that follows index `from`, going round, or -1 when none can be played.
  function nextIndex(list, from, playable) {
    for (let k = 1; k <= list.length; k++) {
      const i = (from + k) % list.length;
      if (playable(list[i])) return i;
    }
    return -1;
  }

  // sync_error. `unplayable` holds the sha256 of what would not play on screen, `failed` (sha256 ->
  // why) what would not download for the playlist that is wanted. The Pi's words about space come
  // first, as on the Pi, because the console keeps the first 200 characters.
  function syncError(shown, wanted, unplayable, failed) {
    const names = (m, bad) => [...new Set(items(m).filter((it) => bad.has(it.sha256)).map((it) => it.filename))].join(', ');
    const play = names(shown, unplayable), download = names(wanted, failed);
    return [
      [...failed.values()].includes('space') && 'no space left on device',
      play && 'cannot play: ' + play,
      download && 'cannot download: ' + download,
    ].filter(Boolean).join('; ');
  }

  // The query of a sync. `on` is the cue on screen (never the one cued underneath), or null when
  // idle: then the position and the name are left out, because an empty position is a 400.
  // `looper` is the app's window.looper, or nothing in a browser.
  function syncQuery(on, error, looper) {
    const q = new URLSearchParams({ player_status: on ? 'playing' : 'idle' });
    if (on) {
      q.set('current_position', on.index);
      q.set('current_filename', on.item.filename);
    }
    q.set('player_version', looper ? looper.version : '1.0.0');
    q.set('sync_error', error.slice(0, 200)); // the Pi's cut, and all the console keeps: a long list would pass the edge's URL limit and fail every sync
    q.set('pi_model', (looper && { win32: 'Windows app', darwin: 'Mac app' }[looper.platform]) || 'Browser');
    return q.toString();
  }

  // What one answer for a piece means: 'store' (a 206 with as many bytes as were asked for),
  // 'changed' (403: the file is not in the playlist the server now serves), 'failed' (400, 404,
  // 416: the server will never give it) or 'stop' (anything else, no answer at all included: go on
  // from this piece after the next sync).
  function pieceEnd(status, length, asked) {
    if (status === 206) return length === asked ? 'store' : 'stop';
    if (status === 403) return 'changed';
    return status === 400 || status === 404 || status === 416 ? 'failed' : 'stop';
  }

  // Whether a sync answer says the device is gone from the console: a 401 that says so, and
  // nothing else. Any other failure, a 401 with another body included, plays on.
  const gone = (status, body) => status === 401 && !!body && body.detail === 'Invalid device token';

  // A command of the console, answered through `answer` (the result, in the Pi player's words of
  // player/player/commands.py; it says whether the console has it). What follows: 'sync' again at
  // once, 'reload', or null. The reload waits until the console has the answer: one that did not
  // arrive leaves the command open, and the next sync hands it over again, so a command makes at
  // most one reload.
  async function obey(command, answer) {
    if (command === 'force-sync') {
      await answer('queued resync');
      return 'sync';
    }
    if (command === 'restart-mpv') return (await answer('executing mpv restart')) ? 'reload' : null;
    await answer('unknown command: ' + command);
    return null;
  }

  if (typeof document === 'undefined') { // the tests: no page to run
    globalThis.looperPlay = { PIECE, ranges, hashOf, nextFile, missing, verdict, stale, showing, tooBig, framed, endOf, seenAfter, kept, mayEndEarly, looksLike, nextIndex, syncError, syncQuery, pieceEnd, gone, obey };
    return;
  }

  const $ = (id) => document.getElementById(id);
  const looper = window.looper; // the app's bridge (tools/looper/preload.js)
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  // A stored value that does not parse counts as absent.
  const read = (key) => { try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; } };
  let device = read('looper.device');

  // The worker keeps the page and its files for a start with no network (play-sw.js).
  if (navigator.serviceWorker) navigator.serviceWorker.register('/play-sw.js', { scope: '/play' }).catch(() => {});

  // ---- setup: no device stored ---------------------------------------------------------------------

  function setup() {
    $('play-setup').hidden = false;
    const form = $('play-form'), error = $('play-error');
    if (!form) return; // nobody signed in, or a viewer: the page has Sign in, and nothing for this script to do
    let busy = false;
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (busy) return; // a second click would add a second computer
      error.hidden = true;
      // The answer adds the computer and ends the console session, so first make sure this browser
      // lets the page keep it (one as long as any answer: a name of 120 characters and the rest).
      try {
        localStorage.setItem('looper.device', 'x'.repeat(512));
        localStorage.removeItem('looper.device');
      } catch (err) {
        error.textContent = 'This browser does not let the page store anything';
        error.hidden = false;
        return;
      }
      busy = true;
      fetch('/play/register', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': document.querySelector('meta[name="csrf-token"]').content },
        body: JSON.stringify({ name: form.elements.name.value }),
      }).then((res) => {
        if (res.type === 'opaqueredirect') { // the session ran out while the form was open
          location.href = '/login?next=/play';
          return null;
        }
        return res.text().then((text) => {
          const body = JSON.parse(text);
          if (res.status !== 200 || ![body.device_id, body.name, body.token].every((v) => typeof v === 'string')) throw body;
          // That answer also ended the console session: from here on this computer holds its own token and nothing else.
          localStorage.setItem('looper.device', text);
          device = body;
          $('play-setup').hidden = true;
          playing();
        });
      }).catch((e) => {
        busy = false;
        error.textContent = e && typeof e.detail === 'string' ? e.detail : 'Cannot reach the server';
        error.hidden = false;
      });
    });
  }

  // ---- stored files ----------------------------------------------------------------------------------

  let opened = null;
  function database() {
    return opened || (opened = new Promise((done, fail) => {
      const req = indexedDB.open('looper', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('pieces');
      req.onsuccess = () => {
        req.result.onclose = () => { opened = null; }; // the browser closed it under the page: open it again next time
        done(req.result);
      };
      req.onerror = () => {
        opened = null;
        fail(req.error);
      };
    }));
  }

  // One transaction on the store. `work` makes the requests; the answer is the result of the request
  // it returns (of each, when it returns several) once the transaction is through.
  function store(mode, work) {
    return database().then((db) => new Promise((done, fail) => {
      const tx = db.transaction('pieces', mode);
      const req = work(tx.objectStore('pieces'));
      tx.oncomplete = () => done(Array.isArray(req) ? req.map((r) => r.result) : req && req.result);
      tx.onerror = tx.onabort = () => fail(tx.error);
    }));
  }
  const span = (sha) => IDBKeyRange.bound(sha + ':', sha + ';', false, true); // every key of one file: ';' is the character after ':'

  const pieces = (item) => store('readonly', (s) => ranges(item.size_bytes).map((r, i) => s.get(item.sha256 + ':' + i)));
  // An address a <video> or an <img> plays a stored file from: a Blob of its pieces, which the
  // browser reads off the disk as they are played. A file is never in memory whole. None is made for
  // a WebP too big to show, for a file whose first bytes are not of the class its name says, or for
  // a GIF or PNG whose frames lie too far apart. Checked each time a stored file is read for the
  // stage, so a file stored before the checks came in is held to them too; a file framed() passed is
  // not walked again.
  const near = {}; // sha256 -> true once framed() passed the file
  const source = (item) => pieces(item).then(async (list) => {
    const head = new Uint8Array(await list[0].slice(0, PROBE).arrayBuffer());
    if (tooBig(item, head)) throw new Error('too big a WebP');
    if (!looksLike(item.filename, head)) throw new Error('not the class its name says');
    const file = new Blob(list, { type: list[0].type });
    if (!near[item.sha256] && !(near[item.sha256] = await framed(file))) throw new Error('frames too far apart');
    return URL.createObjectURL(file);
  });

  // ---- the device API --------------------------------------------------------------------------------

  // Every call carries the computer's own token, never the console's cookie, and is never answered
  // from a cache. `read` takes what it needs from the response, and what it leaves is not downloaded
  // (a 200 with a whole file in it, where a piece was asked for). A call that hears nothing for
  // `patience` ms (25 seconds unless said) is ended; `read` is handed `alive`, for every part of a
  // body that comes in.
  function api(path, init, read, patience) {
    const stop = new AbortController();
    let timer;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stop.abort(), patience || 25000);
    };
    alive();
    return fetch('/api/' + path, Object.assign({ cache: 'no-store', credentials: 'omit', signal: stop.signal }, init,
      { headers: Object.assign({ Authorization: 'Bearer ' + device.token }, init && init.headers) }))
      .then((res) => read(res, alive)).finally(() => {
        clearTimeout(timer);
        stop.abort();
      });
  }

  // A body as a Blob of its type, read as it comes in, with `alive` called for every part.
  function body(res, alive) {
    const pass = new TransformStream({ transform: (part, out) => { alive(); out.enqueue(part); } });
    return new Response(res.body.pipeThrough(pass), { headers: { 'Content-Type': res.headers.get('Content-Type') || '' } }).blob();
  }

  // ---- the stage -------------------------------------------------------------------------------------
  // Everything in #play-stage is made here: in a browser the Start button first (play.css keeps the
  // pointer for what follows it), then two videos and a picture on top of each other, and the idle
  // screen. The app has no button.

  const stage = $('play-stage');
  const add = (tag, props) => stage.appendChild(Object.assign(document.createElement(tag), props));
  const startButton = looper ? null : add('button', { id: 'play-start', type: 'button', className: 'btn', textContent: 'Start' });
  const slots = [0, 1].map(() => ({ v: add('video', { preload: 'auto', muted: true }), sha: null, url: null, first: null }));
  // decoding sync: the picture comes up whole in one frame, never a frame of black first
  const img = add('img', { alt: '', decoding: 'sync' });
  // Nothing to play: the setup screen's masthead (the frame's own, so a start with no network has it
  // too), STANDING BY and the computer's name.
  const idle = add('div', { id: 'play-idle', hidden: true });
  const mast = idle.appendChild(document.querySelector('.masthead').cloneNode(true));
  idle.appendChild(document.createElement('div')).textContent = 'STANDING BY';
  const idleName = idle.appendChild(document.createElement('p'));
  // The logo as a picture, for the screenshot: a canvas cannot draw an <svg> of the page.
  const logo = new Image();
  logo.src = 'data:image/svg+xml,' + encodeURIComponent(new XMLSerializer().serializeToString(mast.querySelector('svg')));

  let shown = read('looper.manifest'); // the sync answer on screen
  let latest = null;                   // the newest sync answer of this page life
  // The computer's name is untrusted text: it only ever goes into textContent and fillText.
  const nameNow = () => { const m = latest || shown; return (m && m.device && m.device.name) || device.name; };

  // ---- the loop point --------------------------------------------------------------------------------
  // A looper that hitches where a clip starts over is no use, and <video loop> loses about 100 ms
  // after every wrap. So there are two <video> elements, one on top of the other, both always laid
  // out. The one underneath holds what comes next (the same file again when the playlist is one
  // clip), paused on its first frame. A paused video takes tens of milliseconds to get going, more
  // with sound, and would spend them all on its first frame if it came to the top as it starts. So
  // it is started early, silent and underneath, and comes to the top already moving, in the
  // animation frame that reaches the display as the last frame's time is up.
  // requestVideoFrameCallback says when that is: in its last half second every frame of the video on
  // screen counts down to it.
  //
  // How early is each file's own head start. Every start on screen teaches what it would have
  // needed: a start that is no loop point says how long the video took to get going, and after a
  // loop point the incoming video's own frames say how far behind or ahead it came up, which
  // corrects the head start it had. The next head start is the middle one of the file's last five,
  // so a steady error goes away and one odd start does not throw the next. Until a file has been
  // on screen, the time its start out of sight took is the guess.
  // `ended` (and `timeupdate`, for a cut-off) is the trigger of last resort, and the only one where
  // requestVideoFrameCallback does not exist. The method and its numbers come from
  // tools/looper/looptest, which is also where to measure a change made here.

  const LEAD = 40; // ms of head start for a video that has never been seen to start
  // The volume of a video underneath while there is sound: nobody hears it. It is not muted
  // instead, because Chrome starts a muted video without its sound, and starting the sound as the
  // video came to the top stopped its picture for 20 to 45 ms (Electron 26 and 45). At this volume
  // the sound starts with the head start, and the swap only turns it up.
  const QUIET = 0.0001;
  const hasFrames = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

  let on = null;        // the cue on screen (see cue)
  let up = null;        // the cue that waits underneath to come next
  let sound = !!looper; // a browser is silent until the Start click
  let lag = 0;          // ms from an animation frame's timestamp to the display, by the latest frame presented
  let starts = {};      // sha256 -> the head starts that file's last five starts would have needed, ms
  const tails = {};     // tailKey -> where its picture ends, as the frames of its play-throughs to the end showed it: { end (media seconds), step (ms) }
  let due = 0;          // when what is on screen ends, on the clock of animation frame timestamps
  let armed = false;    // that end is under half a second away: the head start is set and the swap watched for
  let kicked = false;   // the head start's moment has come
  let late = false;     // the end has come and what comes next is not ready: the swap waits for it
  let headStart = 0;    // the head start's timer

  // Kept within what a head start can be: the end is known half a second ahead, and a video that
  // comes up ahead when started at the swap itself needs less than none (it starts a little after).
  const learn = (sha, ms) => { starts[sha] = (starts[sha] || []).concat(Math.max(-100, Math.min(500, ms))).slice(-5); };
  // A file and its cut-off: a play-through cut before its picture ends shows an end of its own.
  const tailKey = (c) => c.item.sha256 + ':' + (c.seconds || '');
  function leadOf(c) {
    if (!c || c.picture) return 0;
    const all = starts[c.item.sha256];
    return all ? all.slice().sort((a, b) => a - b)[(all.length - 1) >> 1] : LEAD;
  }
  const play = (v) => { const p = v.play(); if (p) p.catch(() => {}); };
  // A media key, the system's media controls or the browser's can pause the video on screen: it
  // goes on at once, or as soon as the page is shown again when it is hidden. The page's own pauses
  // all come once `on` has moved on, and a video that ran to its end stays on its last frame until the swap.
  const goOn = () => {
    const v = on && on.s && on.s.v;
    if (v && v.paused && !v.ended && !v.error && !document.hidden) play(v);
  };
  document.addEventListener('visibilitychange', goOn);
  // A hidden page plays on but shows no frames, so what a play-through on screen across a change of
  // visibility showed of its end is not where its picture ends: loopPoint leaves it out.
  document.addEventListener('visibilitychange', () => { if (on) on.unseen = true; });

  slots.forEach((s) => {
    const v = s.v;
    const cueOf = () => (up && up.s === s ? up : on && on.s === s ? on : null);
    // An error counts against a cue only while the element holds that cue's file: one that comes in
    // while a new file is being read for the element belongs to what it held before. Either way the
    // element holds nothing worth going back to. The element on screen can break after its file was
    // counted: a crash of the graphics process near a loop point breaks both elements, and in a
    // playlist of one clip the one underneath may tell first, so its fresh copy is cued already.
    // Then the screen goes to that copy, or it would hold the broken element's last frame for good.
    v.addEventListener('error', () => {
      const c = s.sha && cueOf();
      s.sha = null;
      if (c) spoiled(c); else if (on && on.s === s) cut();
    });
    v.addEventListener('pause', () => { if (on && on.s === s) goOn(); });
    // A video swapped out as it ends can still deliver its `ended` afterwards: that one is no loop point.
    // One that comes well before the end its frames counted down to, once that end was under half a
    // second away (armed), is a picture that ended before its duration, with no sound decoded behind it
    // (a sound the browser cannot decode, AC-3 or DTS, or a duration longer than the frames): that end is
    // learned too (loopPoint). One that comes before the countdown began ends a last frame held longer
    // than that (a still at the end), which a learned end would cut to one frame at every loop.
    v.addEventListener('ended', () => {
      if (!on || on.s !== s) return;
      on.early = armed && performance.now() < on.ends - 50;
      loopPoint();
    });
    v.addEventListener('timeupdate', () => { if (on && on.s === s && on.seconds && v.currentTime >= (s.first || 0) + on.seconds) loopPoint(); });
    if (hasFrames) {
      v.requestVideoFrameCallback(function frame(now, m) {
        v.requestVideoFrameCallback(frame);
        lag = m.expectedDisplayTime - now;
        // Never taken to be 0: Chrome 116 gives the first frame of a clip with sound 0.021333. The
        // lowest time seen, in case the first frame presented was not the first of the file.
        if (s.first === null || m.mediaTime < s.first) s.first = m.mediaTime;
        const c = cueOf();
        if (!c) return;
        if (c.since && m.mediaTime > s.first) {
          // The first frame that moves since play(): it tells when the first frame's time began on the display.
          const zero = m.expectedDisplayTime - (m.mediaTime - s.first) * 1000;
          if (c.rehearsing) {
            // A first guess only. A file is opened again, and rehearsed, every time it comes round
            // in a playlist of several, and this start is slower than the ones that count.
            if (!starts[s.sha]) learn(s.sha, zero - c.since);
            rehearsed(c);
          } else {
            c.zero = zero;
            c.took = zero - c.since;
            c.since = 0;
            judge(c);
          }
        }
        if (c === on) {
          // The cue learns where the picture ends as it plays; the file keeps that at the loop point
          // of a play-through that reached its end in sight (loopPoint), so only a whole one ever sets the end.
          c.seen = seenAfter(c.seen, m.mediaTime);
          const tail = tails[tailKey(c)];
          const left = (endOf(v.duration, s.first, c.seconds, tail && tail.end) - m.mediaTime) * 1000; // ms from this frame's coming up to the end
          c.ends = m.expectedDisplayTime + left; // the display's clock, which a late callback does not move: see `ended`
          if (left <= 500) aim(now + left);
        }
      });
    }
  });
  img.addEventListener('error', () => { if (on && on.picture) spoiled(on); });

  // Gets an item ready underneath to come next. A video is loaded, makes one start out of sight (the
  // first start after a file is opened is its slowest, so that one is spent here) and waits, paused
  // on its first frame. A picture is read.
  function cue(item, index) {
    const kind = showing(item);
    const c = { item, index, picture: kind.picture, seconds: kind.seconds, ready: false };
    if (up && up.s) up.s.v.pause(); // what was cued before may be rehearsing, or have begun its head start
    if (up && up.url) URL.revokeObjectURL(up.url);
    up = c;
    if (late) waitFor(c);
    if (c.picture) {
      source(item).then((url) => {
        if (up !== c) return URL.revokeObjectURL(url);
        c.url = url;
        // Held, so that the <img> on the stage has the picture whole at once when its moment comes.
        // It is ready when it is read, not when it is decoded: decode() answers with the next frame
        // the window draws, and a window that is covered draws none.
        c.probe = new Image();
        c.probe.onload = () => ready(c);
        c.probe.onerror = () => spoiled(c);
        c.probe.src = url;
        c.probe.decode().catch(() => {}); // decoded ahead where it can be, so the swap's frame is not late
      }, () => spoiled(c));
      return;
    }
    const busy = on && on.s;
    const s = c.s = slots.find((x) => x !== busy && x.sha === item.sha256) || slots.find((x) => x !== busy);
    s.v.muted = !sound;
    s.v.volume = QUIET; // until it comes to the top: its head start is played underneath
    // It holds this very file: back to its first frame. Not while the file is still being opened:
    // a video with nothing loaded does not seek, and `seeked` would never come.
    if (s.sha === item.sha256 && s.v.readyState) return rewind(c);
    s.sha = null;
    source(item).then((url) => {
      if (up !== c) return URL.revokeObjectURL(url);
      if (s.url) URL.revokeObjectURL(s.url);
      Object.assign(s, { url, sha: item.sha256, first: null });
      // A file whose picture the browser cannot read and whose sound it can comes up as sound alone,
      // and raises no error: H.265 with sound where the browser has no decoder for it (every Chrome
      // before 107, so the app for macOS 10.11 and 10.12, which is Chrome 102), by Chromium's source
      // any picture its demuxer skips (ProRes, MPEG-2) with sound, and a file that is sound only. A
      // video with no picture is a file that will not play. A Pi plays the sound of such a file.
      s.v.addEventListener('canplaythrough', () => { if (up === c) (s.v.videoWidth ? rehearse(c) : spoiled(c)); }, { once: true });
      s.v.src = url;
    }, () => spoiled(c));
  }

  function rehearse(c) {
    if (!hasFrames) return ready(c); // no way to tell when it moves
    c.rehearsing = true;
    c.since = performance.now();
    c.patience = setTimeout(() => rehearsed(c), 1000); // no frame came: go on without the measure
    play(c.s.v);
  }

  function rehearsed(c) {
    if (!c.rehearsing) return;
    c.rehearsing = false;
    c.since = 0;
    clearTimeout(c.patience);
    if (up !== c) return;
    c.s.v.pause();
    rewind(c);
  }

  function rewind(c) {
    c.s.v.addEventListener('seeked', () => ready(c), { once: true });
    c.s.v.currentTime = 0;
  }

  function ready(c) {
    if (up !== c) return;
    c.ready = true;
    if (late) swap();
    else if (kicked) start(c); // its head start has begun without it
  }

  // Starts the video that comes next. `lead`: the head start it was given, when it starts at the
  // moment that asked for; how it then comes up says something about that head start.
  function start(c, lead) {
    if (c.picture || c.started) return;
    c.started = true;
    c.lead = lead;
    c.since = performance.now();
    play(c.s.v);
  }

  // What is on screen ends at `at`. The first call, under half a second before, sets the head start
  // and watches for the animation frame the swap belongs in; every later frame makes `due` more exact.
  function aim(at) {
    due = at;
    if (armed) return;
    armed = true;
    const c = on, lead = leadOf(up);
    headStart = setTimeout(() => {
      kicked = true;
      if (up && up.ready) start(up, lead);
    }, due + lag - lead - performance.now());
    requestAnimationFrame(function tick(ts) {
      if (on !== c || !armed) return; // a cut took this loop point away
      if (ts > due - 4) loopPoint(); else requestAnimationFrame(tick); // the 4 ms: a timestamp that is a little early
    });
  }

  // What is on screen is over (`cutting`: taken off before its end). When what comes next is not
  // ready the swap waits until it is, and what is on screen stays up meanwhile: nothing goes black at
  // a loop point.
  function loopPoint(cutting) {
    if (on && !cutting) {
      spent.delete(on.item.sha256);
      retrying.delete(on.item.sha256);
      if (on.seen && !on.unseen && (on.early || mayEndEarly(on.s.v))) tails[tailKey(on)] = kept(tails[tailKey(on)], on.seen);
    }
    if (up && up.ready) return swap();
    if (late) return;
    late = true;
    if (up) waitFor(up);
  }

  // The wait for what is not ready at its moment: the swap waits until it is. A picture is left to
  // its load, which ends in `load` or `error` however long it takes: read again, a file that is slow
  // to fail would start over each time and never fail. So is a video still loading its file
  // (loading it again would start it over). Any other video still not ready ten seconds on (an
  // event it waits for went missing) is cued again, from its first frame, in the same element. Slow
  // is not broken: it is never named in sync_error. In a page nobody can see the wait goes on: there
  // the browser decodes no picture and shows no frame.
  function waitFor(c) {
    if (c.picture) return;
    setTimeout(() => {
      if (up !== c || c.ready) return;
      if (document.hidden || (c.s && !c.s.v.readyState)) waitFor(c); else cue(c.item, c.index);
    }, 10000);
  }

  // The swap: what waited underneath comes to the top, and what was there stops.
  function swap() {
    const c = up, old = on;
    const timely = armed && !late; // made at the end of what was on screen, not after a wait or a cut
    clearTimeout(headStart);
    if (c.picture) img.src = c.url;
    else {
      // A head start shorter than the way to the display begins after the swap is made. Starting
      // the video here instead brought it up a frame ahead at every loop point (looptest, Electron 26).
      const lead = leadOf(c);
      if (timely && !kicked) setTimeout(() => { if (on === c) start(c, lead); }, due + lag - lead - performance.now());
      else start(c);
      c.want = timely ? due + lag : 0; // when its first frame's time is to begin on the display
      c.s.v.muted = !sound;
      c.s.v.volume = 1;
    }
    const top = c.picture ? img : c.s.v;
    [img, slots[0].v, slots[1].v].forEach((el) => el.classList.toggle('on', el === top));
    idle.hidden = true;
    // What comes up may have been started underneath already and paused from outside since: a media
    // key in its head start pauses both videos, and only the one on screen goes on. start(c) above did
    // nothing for it, and a paused video gives no frame, no `ended` and no timeupdate, so it would hold
    // its first frame for good. goOn sets it going once it is `on`.
    on = c;
    up = null;
    if (c.started) goOn();
    begin();
    armed = kicked = late = false;
    if (old && old.picture) {
      if (!c.picture) img.removeAttribute('src'); // an animated GIF would run on underneath
      URL.revokeObjectURL(old.url);
    } else if (old) old.s.v.pause(); // so the old sound never runs under the new
    if (c.picture) {
      const end = performance.now() + c.seconds * 1000;
      setTimeout(() => { if (on === c) aim(end); }, c.seconds * 1000 - 500);
      setTimeout(() => { if (on === c) loopPoint(); }, c.seconds * 1000 + 250); // the last resort, as `ended` is for a video
    }
    judge(c);
    advance(c.index);
  }

  // What a start teaches, once the video is on screen and has been seen to move: the head start
  // that would have brought it up on time. Started at its moment, that is the head start it had
  // plus how far behind (or, negative, ahead) its first frame's time began; else it is the time the
  // video took to get going.
  function judge(c) {
    if (c !== on || c.zero === undefined) return;
    learn(c.item.sha256, c.lead !== undefined && c.want ? c.lead + c.zero - c.want : c.took);
    c.zero = undefined;
  }

  // The Start click of a plain browser: from here on there is sound. A start with sound takes
  // longer than a muted one, so what the starts so far taught no longer holds.
  function soundOn() {
    sound = true;
    slots.forEach((s) => { s.v.muted = false; });
    starts = {};
  }

  // Goes to what is cued without waiting for the end of what is on screen: the first item, a new
  // playlist, a file that broke.
  function cut() {
    armed = kicked = false;
    clearTimeout(headStart);
    loopPoint(true);
  }

  // Nothing to play: an empty stage, and the idle screen.
  function stop() {
    clearTimeout(headStart);
    slots.forEach((s) => {
      s.v.pause();
      s.v.removeAttribute('src');
      s.v.load();
      s.v.classList.remove('on');
      if (s.url) URL.revokeObjectURL(s.url);
      s.url = s.sha = s.first = null;
    });
    [on, up].forEach((c) => { if (c && c.url) URL.revokeObjectURL(c.url); });
    img.removeAttribute('src');
    img.classList.remove('on');
    on = up = null;
    armed = kicked = late = false;
    idle.hidden = false;
    begin();
  }

  // ---- the playlist on screen ------------------------------------------------------------------------

  const ok = new Set();         // sha256 of every file stored whole and checked
  let unplayable = new Set();   // sha256 of what would not play since the playlist on screen came up, or the last retry of it
  const retrying = new Set();   // sha256 of what was passed over and is being tried again, until a try plays it to its end
  const spent = new Set();      // sha256 of what has had its one more try and not played to its end since
  const playable = (it) => ok.has(it.sha256) && !unplayable.has(it.sha256);

  // Cues the item that follows index `from`, going round; `now` goes to it at once. With nothing
  // that can be played the page is idle.
  function advance(from, now) {
    const list = items(shown), i = nextIndex(list, from, playable);
    if (i < 0) return stop();
    cue(list[i], i);
    if (now) cut();
  }

  // A file that will not play: its element raised `error`, or it could not be read (one that is
  // only slow is waited for, see waitFor). It gets one more try, read afresh into a new element: a
  // crash of the browser's graphics process breaks a healthy file just so, in its first play-through
  // too, and a reload plays it again. Broken again before it has played to its end, it is passed
  // over and named in sync_error; so a file that breaks every time cannot loop.
  function spoiled(c) {
    if (c !== on && c !== up) return;
    const sha = c.item.sha256, retry = !spent.has(sha);
    spent.add(sha);
    slots.forEach((s) => { if (s.sha === sha) s.sha = null; }); // no element that holds it is worth going back to
    if (!retry) unplayable.add(sha);
    advance(retry ? c.index - 1 : c.index, c === on);
  }

  // What is passed over is tried again every five minutes, as the Pi tries its playlist again every
  // tenth cycle (FAULT_RETRY_CYCLES, player/player/daemon.py): two crashes of the graphics process
  // in a row break the one more try too, and STANDING BY then ends by itself. A file that breaks
  // every time breaks once each five minutes. It is named in sync_error until a try has played it to
  // its end: left out meanwhile, the console would close its alert and send a recovery that did not
  // happen, and open a new alert once the file broke again.
  setInterval(() => {
    if (!unplayable.size) return;
    unplayable.forEach((sha) => retrying.add(sha));
    unplayable = new Set();
    if (!on && !up) advance(-1, true);
  }, 300000);

  // ---- files: fetch, check, switch -------------------------------------------------------------------

  let coming = null;       // the newest sync answer, while its files come in
  let failed = new Map();  // sha256 -> 'failed' | 'space': files of the wanted playlist that are given up
  let wantedHash;          // the playlist hash `failed` and `again` belong to
  const again = new Set(); // sha256 of files fetched a second time after a check that failed
  let fetching = false;
  let inFlight = null;     // the item being fetched or checked: its pieces stay, whatever else goes
  let refused = false;     // the last download was a 403, and the sync it asked for has been made
  const wanted = () => coming || shown;

  // A pause between two pieces of work on the page's one thread. Near a loop point it lasts until
  // the swap is made: that must not be late.
  async function breath() {
    do await sleep(armed ? 100 : 0); while (armed);
  }

  // The whole stored file through sha256.js, 1 MiB at a time. A piece that cannot be read is as
  // wrong as one that reads wrong.
  async function checks(item) {
    try {
      const hash = sha256.create();
      for (const piece of await pieces(item)) {
        for (let at = 0; at < piece.size; at += 1048576) {
          hash.update(new Uint8Array(await piece.slice(at, at + 1048576).arrayBuffer()));
          await breath();
        }
      }
      return hash.digest() === item.sha256;
    } catch (e) {
      return false;
    }
  }

  // A write to the store: false when it is refused, for which a full disk is the usual reason.
  const write = (work) => store('readwrite', work).then(() => true, () => false);

  // One file: the pieces it lacks, then its check. 'ok'; 'failed' (the server will never give it, or
  // it came out wrong twice); 'space' (the store would not take it); 'changed' (403: it is not in
  // the playlist the server now serves); 'stop' (anything else: go on from the first missing piece
  // after the next sync). A store that cannot be read throws.
  async function fetchFile(item) {
    const lacks = missing(item, await store('readonly', (s) => s.getAllKeys(span(item.sha256))));
    const all = ranges(item.size_bytes);
    for (const i of lacks) {
      const [a, b] = all[i];
      // The page's own origin, never the manifest's url: in dev that names another origin, which the CSP
      // refuses. A piece is ended only when it has stood still for a minute: on a slow link it may
      // take as long as it needs.
      const got = await api('media/' + encodeURIComponent(item.filename), { headers: { Range: 'bytes=' + a + '-' + b } },
        (res, alive) => Promise.resolve(res.status === 206 && body(res, alive)).then((blob) => ({ status: res.status, blob })), 60000).catch(() => ({ status: 0 }));
      const end = pieceEnd(got.status, got.blob ? got.blob.size : 0, b - a + 1);
      if (end !== 'store') return end;
      if (!(await write((s) => s.put(got.blob, item.sha256 + ':' + i)))) return 'space';
    }
    if (await checks(item)) return (await write((s) => s.put(true, item.sha256 + ':ok'))) ? 'ok' : 'space';
    await write((s) => s.delete(span(item.sha256)));
    if (again.has(item.sha256)) return 'failed';
    again.add(item.sha256);
    return fetchFile(item); // once more
  }

  // Fetches what the wanted playlist lacks, one file at a time in playlist order. Called after every
  // sync that answered, so a download that stopped goes on then.
  async function fetchAll() {
    if (fetching) return;
    fetching = true;
    try {
      for (let item; (item = nextFile(items(wanted()), ok, failed));) {
        const book = failed; // a playlist that changes during the download starts a new one
        inFlight = item;
        const end = await fetchFile(item).catch(() => 'stop'); // the store could not be read: once more after the next sync
        inFlight = null;
        if (end === 'changed') {
          // Not an error: ask what the playlist now is, at once, one time. When the first download
          // after that is refused too, the regular sync is soon enough: a 403 never makes a loop.
          if (!refused) {
            refused = true;
            sync();
          }
          return;
        }
        refused = false;
        if (end === 'stop') return;
        if (end === 'ok') ok.add(item.sha256); else book.set(item.sha256, end);
        settle();
      }
      // Nothing is left to fetch: what a download given up halfway left behind goes now (the
      // console went back to the playlist on screen, or the page was reloaded meanwhile).
      if (hashOf(shown) !== null) tidy();
    } finally {
      fetching = false;
    }
  }

  // Deletes every stored file that neither the playlist on screen, nor the one coming in, nor the
  // file in flight uses. Once that has made room, what failed for lack of it is fetched again: the
  // old playlist's files stay while a new one comes in, so a file that did not fit then may now.
  // One that still does not fit fails once more, and waits for the next deletion.
  function tidy() {
    store('readonly', (s) => s.getAllKeys()).then((keys) => {
      const old = stale(keys, shown, coming, inFlight);
      if (!old.length) return;
      old.forEach((key) => ok.delete(String(key).split(':')[0]));
      return store('readwrite', (s) => { old.forEach((key) => s.delete(key)); }).then(() => {
        failed.forEach((why, sha) => { if (why === 'space') failed.delete(sha); });
        fetchAll();
      });
    }).catch(() => {});
  }

  // Once every file of the playlist that is coming in is checked or failed, it takes the screen.
  function settle() {
    if (coming && verdict(shown, coming, ok, failed) !== 'wait') change();
    else if (!on && !up) advance(-1, true); // idle: a file of the playlist on screen may just have come in
  }

  // The switch: the playlist that came in starts at its first item, and then every stored file it
  // does not use is deleted. With nothing to play the page goes idle and keeps what it has stored.
  // looper.manifest is written either way, so a restart in a schedule gap shows idle too.
  function change() {
    shown = coming;
    coming = null;
    unplayable = new Set();
    retrying.clear();
    try { localStorage.setItem('looper.manifest', JSON.stringify(shown)); } catch (e) { /* full: it plays on */ }
    advance(-1, true);
    if (hashOf(shown) !== null) tidy();
  }

  // A fresh sync answer, its commands done.
  function adopt(m) {
    latest = m;
    idleName.textContent = nameNow();
    shotEvery = m.screenshot_interval_seconds || 60;
    if (hashOf(m) !== wantedHash) { // a failed file stays failed until the playlist hash changes (or the page reloads)
      wantedHash = hashOf(m);
      failed = new Map();
      again.clear();
    }
    coming = verdict(shown, m, ok, failed) === 'same' ? null : m;
    settle();
    fetchAll();
  }

  // ---- sync and commands -----------------------------------------------------------------------------

  let syncing = false;  // never two at once
  let syncAgain = false;
  let refreshed = false;
  // A sync names what is on screen. So the first of a page life waits until the first item is up,
  // or the page is idle (ten seconds at most): it never names an item that is only cued and may yet
  // fail.
  let begin;
  const begun = new Promise((done) => { begin = done; });

  // Leaves this page life: what was awaited never comes back.
  function leave() {
    location.reload();
    return new Promise(() => {});
  }

  // A command of the console: obey() says what the page answers and what follows.
  async function run(cmd) {
    const answer = (result) => api('commands/' + cmd.id + '/result', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ result }) },
      (res) => res.status === 200).catch(() => false);
    const then = await obey(cmd.command, answer);
    if (then === 'sync') syncAgain = true;
    else if (then === 'reload') await leave();
  }

  async function sync() {
    if (syncing) {
      syncAgain = true;
      return;
    }
    syncing = true;
    try {
      const query = syncQuery(on, syncError(shown, wanted(), new Set([...unplayable, ...retrying]), failed), looper);
      const got = await api('sync/' + encodeURIComponent(device.device_id) + '?' + query, null, (res) => res.json().then((body) => ({ status: res.status, body })));
      if (gone(got.status, got.body)) {
        // The device is gone from the console: back to the sign-in screen. What is stored stays;
        // the next device's first switch deletes what it does not use.
        localStorage.removeItem('looper.device');
        localStorage.removeItem('looper.manifest');
        await leave();
      }
      if (got.status !== 200) return; // any other failure plays on
      for (const cmd of got.body.commands || []) await run(cmd);
      if (!refreshed && navigator.serviceWorker) { // once per page life: see the message listener in play-sw.js
        refreshed = true;
        navigator.serviceWorker.ready.then((reg) => reg.active.postMessage('refresh')).catch(() => {});
      }
      adopt(got.body);
    } catch (e) {
      // no network, or an answer that is not the console's: it plays on
    } finally {
      syncing = false;
      if (syncAgain) {
        syncAgain = false;
        sync();
      }
    }
  }

  // ---- the screenshot --------------------------------------------------------------------------------

  let shotEvery = 60; // seconds: screenshot_interval_seconds of the last sync answer

  // The idle screen as the window lays it out, scaled to the canvas: the logo, then each line of text
  // in its own font, centred where it is centred and left where it starts.
  function drawIdle(ctx) {
    const k = ctx.canvas.width / innerWidth;
    ctx.setTransform(k, 0, 0, k, 0, (ctx.canvas.height - innerHeight * k) / 2);
    const box = (el) => el.getBoundingClientRect();
    const r = box(mast.querySelector('svg'));
    if (logo.naturalWidth) ctx.drawImage(logo, r.left, r.top, r.width, r.height);
    ctx.textBaseline = 'middle';
    idle.querySelectorAll('.eyebrow, .wordmark, #play-idle > div, #play-idle > p').forEach((el) => {
      const css = getComputedStyle(el), b = box(el), centred = css.textAlign === 'center';
      ctx.font = css.fontWeight + ' ' + css.fontSize + ' ' + css.fontFamily;
      ctx.fillStyle = css.color;
      ctx.textAlign = centred ? 'center' : 'left';
      ctx.fillText(el.textContent, centred ? b.left + b.width / 2 : b.left, b.top + b.height / 2, b.width);
    });
  }

  // 960 wide, as tall as the picture's own shape makes it; 960 by 540 when idle. A shot that falls
  // in the half second before a swap is put off by 600 ms, once, so it is never work in the way of
  // the frame the swap belongs in.
  function shoot(putOff) {
    if (armed && !putOff) {
      setTimeout(shoot, 600, true);
      return;
    }
    setTimeout(shoot, Math.max(15, shotEvery) * 1000);
    const el = on && (on.picture ? img : on.s.v);
    const w = el ? el.videoWidth || el.naturalWidth : 0, h = el ? el.videoHeight || el.naturalHeight : 0;
    const canvas = Object.assign(document.createElement('canvas'), { width: 960, height: w && h ? Math.round(960 * h / w) : 540 });
    const ctx = canvas.getContext('2d');
    ctx.fillRect(0, 0, canvas.width, canvas.height); // black
    if (w && h) ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
    else if (!idle.hidden) drawIdle(ctx);
    canvas.toBlob((blob) => {
      if (!blob) return;
      const form = new FormData();
      form.append('file', blob, 'screenshot.jpg'); // the browser writes the Content-Type, with its boundary
      api('screenshots/' + encodeURIComponent(device.device_id), { method: 'POST', body: form }, (res) => res.status).catch(() => {});
    }, 'image/jpeg', 0.8);
  }

  // ---- playing: a device is stored -------------------------------------------------------------------

  function playing() {
    stage.hidden = false;
    idleName.textContent = nameNow();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    if (!looper) {
      // The screen stays awake from the start: that needs no click. One click gives sound and full
      // screen. Leaving full screen (Esc) brings the button back; the sound stays. After a reload
      // with no click it plays silent.
      const awake = () => {
        if (navigator.wakeLock && document.visibilityState === 'visible') navigator.wakeLock.request('screen').catch(() => {});
      };
      awake();
      document.addEventListener('visibilitychange', awake); // the browser lets go of the lock whenever the page is hidden
      startButton.addEventListener('click', () => {
        soundOn();
        if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
        awake(); // in case the first was refused
        startButton.hidden = true;
      });
      document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) startButton.hidden = false; });
    }
    // What is stored plays before any sync has answered; an item whose file is not stored is passed over.
    store('readonly', (s) => s.getAllKeys()).then((keys) => {
      keys.forEach((key) => { if (String(key).endsWith(':ok')) ok.add(String(key).slice(0, -3)); });
    }).catch(() => {}).then(() => {
      advance(-1, true);
      return Promise.race([begun, sleep(10000)]);
    }).then(() => {
      sync();
      setInterval(sync, 30000);
    });
    setTimeout(shoot, 60000);
  }

  if (device && device.device_id && device.token) playing(); else setup();
})();
