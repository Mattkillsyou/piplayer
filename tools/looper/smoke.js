// The smoke run (--smoke): the bundled H.264 clip plays through twice, with its sound on and with no
// click. main.js waits for `played`: an empty string when it did, else what went wrong.
'use strict';
const video = document.querySelector('video');
let times = 0;
const played = new Promise((resolve) => {
  const play = () => video.play().catch((e) => resolve('play() was refused: ' + e));
  video.onerror = () => resolve('media error ' + video.error.code + ': ' + video.error.message);
  video.onended = () => {
    times += 1;
    if (times < 2) play();
    // a build with no H.264 decoder plays the sound alone and still ends: there must have been pictures
    else resolve(video.getVideoPlaybackQuality().totalVideoFrames > 0 ? '' : 'the clip ended and no picture was shown');
  };
  play();
});
