#!/usr/bin/env node
// Usage: node smoke-hls.mjs <baseUrl>   (e.g. https://localhost)
const base = process.argv[2];
if (!base) {
  console.error('usage: smoke-hls.mjs <baseUrl>');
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

  // Blocking playlist reload: ask for the next media sequence, part 0 (preserving the session param).
  const mediaUrl = new URL(variants[0].uri, masterUrl);
  const msn = parseInt((media.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1], 10);
  assert(Number.isInteger(msn), 'no #EXT-X-MEDIA-SEQUENCE');
  const nextMsn = msn + (media.match(/#EXTINF:/g) || []).length;
  mediaUrl.searchParams.set('_HLS_msn', String(nextMsn));
  mediaUrl.searchParams.set('_HLS_part', '0');
  const t0 = performance.now();
  const blocked = await get(mediaUrl);
  const ms = Math.round(performance.now() - t0);
  const partRe = new RegExp(`part_\\d+_${nextMsn}_0_`);
  assert(partRe.test(blocked), `blocking reload (msn=${nextMsn}, part=0) response has no matching part URI`);
  console.log(`blocking reload msn=${nextMsn} part=0 OK in ${ms} ms`);
  console.log('smoke-hls OK');
} catch (err) {
  console.error(`smoke-hls FAILED: ${err.message}`);
  process.exit(1);
}
