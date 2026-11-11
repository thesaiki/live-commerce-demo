#!/usr/bin/env node
// Usage: node smoke-hls.mjs <baseUrl> [--no-hold-check]   (e.g. https://localhost)
// --no-hold-check skips the assertion that the blocking reload was held >= 100 ms.
const base = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!base) {
  console.error('usage: smoke-hls.mjs <baseUrl> [--no-hold-check]');
  process.exit(1);
}

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

function assert(cond, msg) {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}

try {
  const masterUrl = new URL('/live/app/stream/abr.m3u8', base);
  const master = await get(masterUrl);
  const lines = master.split('\n').map((l) => l.trim());
  const variants = [];
  lines.forEach((l, i) => {
    if (l.startsWith('#EXT-X-STREAM-INF')) {
      const uri = lines.slice(i + 1).find((x) => x && !x.startsWith('#'));
      variants.push({ info: l, uri });
    }
  });
  variants.forEach((v) => console.log(`variant: ${v.info} -> ${v.uri}`));
  assert(variants.length === 3, `expected 3 variants, got ${variants.length}`);

  const media = await get(new URL(variants[0].uri, masterUrl));
  const part = media.match(/#EXT-X-PART:[^\n]*DURATION=([0-9.]+)/);
  assert(part, 'no #EXT-X-PART with DURATION');
  const dur = parseFloat(part[1]);
  assert(Math.abs(dur - 0.5) <= 0.05, `part duration ${dur} not 0.5 +/- 0.05`);
  const sc = media.match(/#EXT-X-SERVER-CONTROL:[^\n]*/);
  assert(sc && /CAN-BLOCK-RELOAD=YES/.test(sc[0]), 'no CAN-BLOCK-RELOAD=YES in SERVER-CONTROL');
  console.log(`part duration ${dur}; ${sc[0]}`);

  // Blocking playlist reload: request a FUTURE part (the one after the newest part in the playlist),
  // preserving the existing query (session). A correct origin holds the request until the part exists;
  // a CDN answering from a stale cache returns instantly (or without the part).
  const mediaUrl = new URL(variants[0].uri, masterUrl);
  const noHoldCheck = process.argv.includes('--no-hold-check');
  const MIN_HOLD_MS = 100;
  const ATTEMPTS = noHoldCheck ? 1 : 3; // the wait is uniform in 0..part-target; retry if the part was imminent

  // Returns the {msn, part} that follows the last #EXT-X-PART in a media playlist.
  function nextPart(text) {
    const lns = text.split('\n').map((l) => l.trim());
    const partTarget = parseFloat((text.match(/#EXT-X-PART-INF:[^\n]*PART-TARGET=([0-9.]+)/) || [])[1]);
    assert(partTarget > 0, 'no PART-TARGET in #EXT-X-PART-INF');
    let lastIdx = -1;
    lns.forEach((l, i) => {
      if (l.startsWith('#EXT-X-PART:')) lastIdx = i;
    });
    assert(lastIdx >= 0, 'no #EXT-X-PART in playlist');
    const m = lns[lastIdx].match(/URI="[^"]*part_\d+_(\d+)_(\d+)_/);
    assert(m, `cannot parse msn/part from ${lns[lastIdx]}`);
    const lastMsn = parseInt(m[1], 10);
    const lastPart = parseInt(m[2], 10);
    // Prefer the server's own hint: the preload hint is by definition the next part.
    const hint = text.match(/#EXT-X-PRELOAD-HINT:[^\n]*TYPE=PART[^\n]*URI="[^"]*part_\d+_(\d+)_(\d+)_/);
    if (hint) return { msn: parseInt(hint[1], 10), part: parseInt(hint[2], 10) };
    // Fallback: segment complete if an #EXTINF follows the last part, or lastPart+1 reaches the
    // parts-per-segment count observed on an earlier complete segment.
    if (lns.slice(lastIdx + 1).some((l) => l.startsWith('#EXTINF:'))) return { msn: lastMsn + 1, part: 0 };
    const counts = new Map();
    for (const l of lns) {
      const pm = l.startsWith('#EXT-X-PART:') && l.match(/URI="[^"]*part_\d+_(\d+)_(\d+)_/);
      if (pm && parseInt(pm[1], 10) !== lastMsn) counts.set(pm[1], (counts.get(pm[1]) || 0) + 1);
    }
    const partsPerSeg = counts.size ? Math.max(...counts.values()) : Infinity;
    return lastPart + 1 >= partsPerSeg ? { msn: lastMsn + 1, part: 0 } : { msn: lastMsn, part: lastPart + 1 };
  }

  let held = 0;
  let target;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const fresh = attempt === 1 ? media : await get(mediaUrl);
    target = nextPart(fresh);
    const reloadUrl = new URL(mediaUrl);
    reloadUrl.searchParams.set('_HLS_msn', String(target.msn));
    reloadUrl.searchParams.set('_HLS_part', String(target.part));
    const t0 = performance.now();
    const blocked = await get(reloadUrl); // non-200 throws
    held = Math.round(performance.now() - t0);
    assert(
      new RegExp(`part_\\d+_${target.msn}_${target.part}_`).test(blocked),
      `blocking reload (msn=${target.msn}, part=${target.part}) response does not contain the requested part`,
    );
    if (noHoldCheck || held >= MIN_HOLD_MS) break;
    console.log(`attempt ${attempt}: answered in ${held} ms (< ${MIN_HOLD_MS} ms), retrying with a fresh playlist`);
  }
  console.log(`blocking reload msn=${target.msn} part=${target.part} returned HTTP 200 with part; held ${held} ms`);
  if (!noHoldCheck) {
    assert(held >= MIN_HOLD_MS, `blocking reload was not held (answered in ${held} ms < ${MIN_HOLD_MS} ms): stale cache?`);
  }
  console.log('smoke-hls OK');
} catch (err) {
  console.error(`smoke-hls FAILED: ${err.message}`);
  process.exit(1);
}
