import { attachHls, hlsUrl, webrtcUrl } from './player.js';
import './buyer-auction.js';

const video = document.getElementById('video');
const ovpEl = document.getElementById('ovp');
const latencyEl = document.getElementById('latency');
const levelEl = document.getElementById('level');
const offlineEl = document.getElementById('offline');
const cohostBtn = document.getElementById('cohost');

let hlsPlayer = null;
let ovp = null;

function startHls() {
  hlsPlayer = attachHls(video, hlsUrl(), {
    onLatency: (s) => { latencyEl.textContent = s === null ? 'Latency --' : `Latency ${s.toFixed(1)} s`; },
    onLevel: (label) => { levelEl.textContent = label || '--'; },
    onOffline: (off) => { offlineEl.hidden = !off; },
  });
}

function startWebrtc() {
  if (hlsPlayer) { hlsPlayer.destroy(); hlsPlayer = null; }
  video.pause();
  video.hidden = true;
  offlineEl.hidden = true;
  latencyEl.textContent = 'WebRTC';
  levelEl.textContent = 'co-host';
  ovpEl.hidden = false;
  ovpEl.replaceChildren();
  const target = document.createElement('div');
  target.id = 'ovp-target';
  ovpEl.append(target);
  ovp = window.OvenPlayer.create('ovp-target', {
    autoStart: true,
    mute: true,
    sources: [{ type: 'webrtc', file: webrtcUrl() }],
  });
}

function stopWebrtc() {
  if (ovp) { ovp.remove(); ovp = null; }
  ovpEl.replaceChildren();
  ovpEl.hidden = true;
  video.hidden = false;
  startHls();
}

let cohost = false;
cohostBtn.addEventListener('click', () => {
  cohost = !cohost;
  cohostBtn.textContent = cohost ? 'Back to LL-HLS' : 'Co-host (WebRTC)';
  if (cohost) startWebrtc(); else stopWebrtc();
});

document.getElementById('retry').addEventListener('click', () => {
  if (hlsPlayer) hlsPlayer.destroy();
  startHls();
});

startHls();
