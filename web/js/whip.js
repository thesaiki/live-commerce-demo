// WHIP publisher: browser -> OvenMediaEngine through Caddy (/live/...).
const ICE_GATHER_CAP_MS = 2000;

function waitForIce(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, ICE_GATHER_CAP_MS);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

/** Resolve the WHIP Location header; OME omits the /live prefix that Caddy strips. */
export function resolveLocation(location, whipUrl) {
  const resolved = new URL(location, whipUrl);
  const base = new URL(whipUrl, window.location.href);
  if (resolved.origin === base.origin && !resolved.pathname.startsWith('/live/')) {
    resolved.pathname = `/live${resolved.pathname}`;
  }
  return resolved.toString();
}

export async function publishWhip(stream, url, { maxBitrate = 2_500_000 } = {}) {
  const pc = new RTCPeerConnection();
  let sessionUrl = null;
  try {
    for (const track of stream.getTracks()) {
      const transceiver = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
      if (track.kind !== 'video') continue;
      const caps = RTCRtpSender.getCapabilities('video');
      if (caps && transceiver.setCodecPreferences) {
        const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
        const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
        if (h264.length) transceiver.setCodecPreferences([...h264, ...rest]);
      }
      // Safari/Firefox may report no encodings before negotiation; this is best-effort only.
      try {
        const params = transceiver.sender.getParameters();
        if (params.encodings && params.encodings.length) {
          params.encodings[0].maxBitrate = maxBitrate;
          await transceiver.sender.setParameters(params);
        }
      } catch (err) {
        console.warn('setParameters(maxBitrate) skipped', err);
      }
    }

    await pc.setLocalDescription(await pc.createOffer());
    await waitForIce(pc);

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: pc.localDescription.sdp,
    });
    if (res.status !== 201) throw new Error(`WHIP POST failed: HTTP ${res.status}`);
    const loc = res.headers.get('Location');
    if (loc) sessionUrl = resolveLocation(loc, url);
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    } catch (err) {
      // Free app/stream on the server before surfacing the error.
      if (sessionUrl) {
        try {
          await fetch(sessionUrl, { method: 'DELETE' });
        } catch (delErr) {
          console.warn('WHIP DELETE failed', delErr);
        }
      }
      throw err;
    }
  } catch (err) {
    pc.close();
    throw err;
  }

  return {
    pc,
    async stop() {
      if (sessionUrl) {
        try {
          await fetch(sessionUrl, { method: 'DELETE' });
        } catch (err) {
          console.warn('WHIP DELETE failed', err);
        }
      }
      pc.close();
    },
  };
}
