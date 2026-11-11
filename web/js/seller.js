import { attachHls, hlsUrl } from './player.js';
import { publishWhip } from './whip.js';
import './seller-auction.js';

const $ = (id) => document.getElementById(id);
const stateEl = $('state');
const errorEl = $('error');
const camSel = $('cam');
const micSel = $('mic');
const goBtn = $('go');
const stopBtn = $('stop');
const localVideo = $('local');

const host = location.hostname;
const srtUrl = `srt://${host}:9999?streamid=default%2Fapp%2Fstream`;
const rtmpUrl = `rtmp://${host}:1935/app/stream`;
for (const [id, text] of [['srt-url', srtUrl], ['srt-url2', srtUrl], ['rtmp-url', rtmpUrl], ['rtmp-url2', rtmpUrl]]) {
  $(id).textContent = text;
}

function setState(state) {
  stateEl.textContent = state;
  stateEl.className = `pill ${state}`;
}

// "Buyers see": same pull path as buyer.html.
attachHls($('remote'), hlsUrl(), {
  onLatency: (s) => { $('latency').textContent = s === null ? 'Latency --' : `Latency ${s.toFixed(1)} s`; },
  onLevel: (label) => { $('level').textContent = label || '--'; },
  onOffline: (off) => { $('offline').hidden = !off; },
});

async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const fill = (sel, kind) => {
    const current = sel.value;
    sel.replaceChildren();
    devices.filter((d) => d.kind === kind).forEach((d, i) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `${kind === 'videoinput' ? 'Camera' : 'Microphone'} ${i + 1}`;
      sel.append(opt);
    });
    if (current) sel.value = current;
  };
  fill(camSel, 'videoinput');
  fill(micSel, 'audioinput');
}

if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
  listDevices().catch((err) => console.warn('enumerateDevices failed', err));
} else {
  errorEl.textContent = 'Camera access needs HTTPS (or localhost).';
  goBtn.disabled = true;
}

let session = null;
let localStream = null;
let statsTimer = null;

function stopStats() {
  clearInterval(statsTimer);
  statsTimer = null;
  $('sending').textContent = '--';
}

function startStats(pc) {
  let lastBytes = 0;
  let lastTs = 0;
  statsTimer = setInterval(async () => {
    try {
      const report = await pc.getStats();
      report.forEach((s) => {
        if (s.type !== 'outbound-rtp' || s.kind !== 'video') return;
        const kbps = lastTs ? Math.round(((s.bytesSent - lastBytes) * 8) / (s.timestamp - lastTs)) : 0;
        lastBytes = s.bytesSent;
        lastTs = s.timestamp;
        const res = s.frameWidth ? `${s.frameWidth}x${s.frameHeight}` : '--';
        $('sending').textContent = `${res} @ ${kbps} kbps`;
      });
    } catch (err) {
      console.warn('getStats failed', err);
    }
  }, 1000);
}

function reportCapture(stream) {
  const track = stream.getVideoTracks()[0];
  const st = track ? track.getSettings() : {};
  if (st.width && st.height) {
    $('sending').textContent = `${st.width}x${st.height}`;
    $('orientation-hint').textContent = st.width > st.height
      ? 'Camera is sending landscape \u2014 hold the phone upright for full-screen portrait.'
      : '';
  }
}

function releaseLocal() {
  stopStats();
  $('orientation-hint').textContent = '';
  if (localStream) localStream.getTracks().forEach((t) => t.stop());
  localStream = null;
  localVideo.srcObject = null;
  $('obs-help').hidden = false;
}

goBtn.addEventListener('click', async () => {
  errorEl.textContent = '';
  goBtn.disabled = true;
  setState('connecting');
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: {
        ...(camSel.value ? { deviceId: { exact: camSel.value } } : { facingMode: 'user' }),
        width: { ideal: 720 }, height: { ideal: 1280 },
        aspectRatio: { ideal: 9 / 16 }, frameRate: { ideal: 30 },
      },
      audio: micSel.value ? { deviceId: { exact: micSel.value } } : true,
    });
    listDevices().catch(() => {});
    reportCapture(localStream);
    localVideo.srcObject = localStream;
    $('obs-help').hidden = true;
    const whipUrl = `${location.origin}/live/app/stream?direction=whip${$('tcp').checked ? '&transport=tcp' : ''}`;
    session = await publishWhip(localStream, whipUrl);
    session.pc.addEventListener('connectionstatechange', () => {
      const cs = session && session.pc.connectionState;
      if (cs === 'connected') setState('live');
      else if (cs === 'failed') setState('failed');
    });
    setState(session.pc.connectionState === 'connected' ? 'live' : 'connecting');
    startStats(session.pc);
    stopBtn.disabled = false;
  } catch (err) {
    console.error('Go live failed', err);
    errorEl.textContent = /HTTP 500/.test(err.message)
      ? 'Stream already in use by another publisher (OBS/SRT/another tab?). Stop it and try again.'
      : `Could not go live: ${err.message}`;
    setState('failed');
    releaseLocal();
    goBtn.disabled = false;
  }
});

stopBtn.addEventListener('click', async () => {
  stopBtn.disabled = true;
  if (session) await session.stop();
  session = null;
  releaseLocal();
  setState('idle');
  goBtn.disabled = false;
});
