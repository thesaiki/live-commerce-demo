import { describe, expect, it } from 'vitest';
import { Auction } from '../src/auction.js';

function setup() {
  const a = new Auction();
  const lot = a.addLot({ title: 'Card', startPrice: 10, minIncrement: 1 });
  a.startTimer(lot.id, 30, 0);
  return { a, id: lot.id };
}
let n = 0;
const key = () => `key-${++n}`;

describe('Auction.placeBid', () => {
  it('accepts first bid at startPrice', () => {
    const { a, id } = setup();
    const r = a.placeBid({ lotId: id, amount: 10, bidder: 'amy', idempotencyKey: key(), now: 1000 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.lot.highBid).toBe(10);
  });

  it('rejects bid below highBid+minIncrement as OUTBID', () => {
    const { a, id } = setup();
    a.placeBid({ lotId: id, amount: 10, bidder: 'amy', idempotencyKey: key(), now: 1000 });
    expect(a.placeBid({ lotId: id, amount: 10, bidder: 'bob', idempotencyKey: key(), now: 1001 })).toEqual({ ok: false, code: 'OUTBID' });
    expect(a.placeBid({ lotId: id, amount: 11, bidder: 'bob', idempotencyKey: key(), now: 1002 }).ok).toBe(true);
  });

  it('same amount twice in a row: second is OUTBID', () => {
    const { a, id } = setup();
    a.placeBid({ lotId: id, amount: 20, bidder: 'amy', idempotencyKey: key(), now: 1000 });
    const r = a.placeBid({ lotId: id, amount: 20, bidder: 'bob', idempotencyKey: key(), now: 1001 });
    expect(r).toEqual({ ok: false, code: 'OUTBID' });
  });

  it('rejects bid at or after endsAt as LOT_CLOSED', () => {
    const { a, id } = setup();
    expect(a.placeBid({ lotId: id, amount: 10, bidder: 'amy', idempotencyKey: key(), now: 30000 })).toEqual({ ok: false, code: 'LOT_CLOSED' });
    expect(a.placeBid({ lotId: id, amount: 10, bidder: 'amy', idempotencyKey: key(), now: 29999 }).ok).toBe(true);
  });

  it('rejects bid when timer never started as LOT_CLOSED', () => {
    const a = new Auction();
    const lot = a.addLot({ title: 'X', startPrice: 5, minIncrement: 1 });
    expect(a.placeBid({ lotId: lot.id, amount: 5, bidder: 'amy', idempotencyKey: key(), now: 0 })).toEqual({ ok: false, code: 'LOT_CLOSED' });
  });

  it('rejects reused idempotencyKey as DUPLICATE', () => {
    const { a, id } = setup();
    a.placeBid({ lotId: id, amount: 10, bidder: 'amy', idempotencyKey: 'dup', now: 1000 });
    expect(a.placeBid({ lotId: id, amount: 50, bidder: 'amy', idempotencyKey: 'dup', now: 1001 })).toEqual({ ok: false, code: 'DUPLICATE' });
  });

  it('allows retry with same key after a rejected bid', () => {
    const { a, id } = setup();
    a.placeBid({ lotId: id, amount: 10, bidder: 'amy', idempotencyKey: key(), now: 1000 });
    expect(a.placeBid({ lotId: id, amount: 10, bidder: 'bob', idempotencyKey: 'k', now: 1001 })).toEqual({ ok: false, code: 'OUTBID' });
    expect(a.placeBid({ lotId: id, amount: 15, bidder: 'bob', idempotencyKey: 'k', now: 1002 }).ok).toBe(true);
  });

  it('rejects malformed amounts as INVALID', () => {
    const { a, id } = setup();
    for (const amount of ['12', -5, NaN, 10.5, 1_000_001, undefined]) {
      expect(a.placeBid({ lotId: id, amount, bidder: 'amy', idempotencyKey: key(), now: 1000 })).toEqual({ ok: false, code: 'INVALID' });
    }
  });

  it('returns NO_SUCH_LOT for unknown lotId', () => {
    const { a } = setup();
    expect(a.placeBid({ lotId: 'lot-999', amount: 10, bidder: 'amy', idempotencyKey: key(), now: 1000 })).toEqual({ ok: false, code: 'NO_SUCH_LOT' });
  });
});

describe('Auction hardening', () => {
  it('evicts the oldest idempotency key after 10,000 distinct accepted keys', () => {
    const a = new Auction();
    const lot = a.addLot({ title: 'x', startPrice: 1, minIncrement: 1 });
    a.startTimer(lot.id, 1_000_000, 0);
    // fresh lot every 500 bids keeps amounts small
    let amount = 0;
    let l = lot.id;
    for (let i = 0; i <= 10_000; i++) {
      if (i % 500 === 0) {
        const nl = a.addLot({ title: 'x', startPrice: 1, minIncrement: 1 });
        a.startTimer(nl.id, 1_000_000, 0);
        l = nl.id;
        amount = 0;
      }
      amount += 1;
      const r = a.placeBid({ lotId: l, amount, bidder: 'b', idempotencyKey: `k${i}`, now: 1 });
      expect(r.ok).toBe(true);
    }
    // k0 evicted (10,001 accepted keys), k1 still remembered
    expect(a.placeBid({ lotId: l, amount: amount + 1, bidder: 'b', idempotencyKey: 'k1', now: 1 })).toEqual({
      ok: false,
      code: 'DUPLICATE',
    });
    expect(a.placeBid({ lotId: l, amount: amount + 1, bidder: 'b', idempotencyKey: 'k0', now: 1 }).ok).toBe(true);
  });

  it('DUPLICATE takes precedence over LOT_CLOSED', () => {
    const { a, id } = setup();
    const k = key();
    expect(a.placeBid({ lotId: id, amount: 10, bidder: 'b', idempotencyKey: k, now: 1 }).ok).toBe(true);
    const r = a.placeBid({ lotId: id, amount: 50, bidder: 'b', idempotencyKey: k, now: 999_999 });
    expect(r).toEqual({ ok: false, code: 'DUPLICATE' });
  });

  it('startTimer on unknown lot returns null', () => {
    expect(new Auction().startTimer('nope', 10, 0)).toBeNull();
  });

  it('addLot, startTimer and state return copies', () => {
    const a = new Auction();
    const lot = a.addLot({ title: 'Card', startPrice: 10, minIncrement: 1 });
    lot.title = 'mutated';
    lot.startPrice = 999;
    expect(a.state().lots[0]?.title).toBe('Card');
    const st = a.state();
    st.lots[0]!.highBid = 12345;
    st.lots.push({ ...lot });
    st.live = true;
    const fresh = a.state();
    expect(fresh.lots).toHaveLength(1);
    expect(fresh.lots[0]?.highBid).toBeNull();
    expect(fresh.lots[0]?.startPrice).toBe(10);
    expect(fresh.live).toBe(false);
    const t = a.startTimer(lot.id, 10, 0)!;
    t.endsAt = 1;
    expect(a.state().lots[0]?.endsAt).toBe(10_000);
  });
});
