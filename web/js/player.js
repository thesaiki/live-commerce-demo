// Shared LL-HLS player used by buyer.html and seller.html.
const RETRY_MS = 3000;
const LATENCY_MS = 1000;

export function hlsBase() {
  return window.LIVE_HLS_BASE || '/live';
}

export function hlsUrl() {
  return `${hlsBase()}/app/stream/abr.m3u8`;
}

export function webrtcUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/live/app/stream/webrtc`;
}

/**
 * Attach an hls.js player (global `Hls`) to videoEl. Retries every 3 s while offline.
 * @returns {{ destroy(): void }}
 */
export function attachHls(videoEl, url, { onLatency, onLevel, onOffline } = {}) {
  let hls = null;
  let retryTimer = null;
  let destroyed = false;
  let offline = null;

  const setOffline = (value) => {
    if (offline === value) return;
    offline = value;
    if (onOffline) onOffline(value);
  };

  const latencyTimer = setInterval(() => {
    if (!onLatency) return;
    const latency = hls ? hls.latency : NaN;
    onLatency(Number.isFinite(latency) ? latency : null);
  }, LATENCY_MS);

  function scheduleRetry() {
    if (destroyed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      start();
    }, RETRY_MS);
  }

  function goOffline() {
    setOffline(true);
    if (hls) {
      hls.destroy();
      hls = null;
    }
    if (onLatency) onLatency(null);
    if (onLevel) onLevel(null);
    scheduleRetry();
  }

  function start() {
    if (destroyed) return;
    if (!window.Hls || !window.Hls.isSupported()) {
      if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
        startNative();
      } else {
        console.error('HLS playback is not supported in this browser');
        setOffline(true);
      }
      return;
    }
    const Hls = window.Hls;
    hls = new Hls({ lowLatencyMode: true, backBufferLength: 30 });
    hls.on(Hls.Events.ERROR, (_evt, data) => {
      if (data.fatal && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        goOffline();
      } else if (data.fatal && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        hls.recoverMediaError();
      } else if (data.fatal) {
        console.error('hls.js fatal error', data.details);
        goOffline();
      }
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      setOffline(false);
      videoEl.play().catch(() => {});
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, (_evt, data) => {
      const level = hls.levels[data.level];
      if (onLevel && level) onLevel(level.height ? `${level.height}p` : `${Math.round(level.bitrate / 1000)} kbps`);
    });
    hls.loadSource(url);
    hls.attachMedia(videoEl);
  }

  function startNative() {
    videoEl.src = url;
    videoEl.onloadedmetadata = () => {
      setOffline(false);
      videoEl.play().catch(() => {});
    };
    videoEl.onerror = () => {
      setOffline(true);
      scheduleRetry();
    };
  }

  start();

  return {
    destroy() {
      destroyed = true;
      clearInterval(latencyTimer);
      clearTimeout(retryTimer);
      if (hls) hls.destroy();
      hls = null;
    },
  };
}
