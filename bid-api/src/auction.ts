export type Lot = {
  id: string;
  title: string;
  startPrice: number;
  minIncrement: number;
  highBid: number | null;
  highBidder: string | null;
  endsAt: number | null;
};

export type AuctionState = { live: boolean; currentLotId: string | null; lots: Lot[] };

export type BidInput = {
  lotId: string;
  amount: unknown;
  bidder: string;
  idempotencyKey: string;
  now: number;
};

export type BidErrorCode = 'OUTBID' | 'DUPLICATE' | 'LOT_CLOSED' | 'NO_SUCH_LOT' | 'INVALID';
export type BidResult = { ok: true; lot: Lot } | { ok: false; code: BidErrorCode };

const MAX_AMOUNT = 1_000_000;
const MAX_KEYS = 10_000;

function isValidAmount(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isInteger(amount) && amount >= 1 && amount <= MAX_AMOUNT;
}

export class Auction {
  private lots: Lot[] = [];
  private currentLotId: string | null = null;
  private live = false;
  private seq = 0;
  private keys = new Map<string, true>();

  addLot(input: { title: string; startPrice: number; minIncrement: number }): Lot {
    this.seq += 1;
    const lot: Lot = {
      id: `lot-${this.seq}`,
      title: input.title,
      startPrice: input.startPrice,
      minIncrement: input.minIncrement,
      highBid: null,
      highBidder: null,
      endsAt: null,
    };
    this.lots.push(lot);
    this.currentLotId = lot.id;
    return { ...lot };
  }

  startTimer(lotId: string, seconds: number, now: number): Lot | null {
    const lot = this.lots.find((l) => l.id === lotId);
    if (!lot) return null;
    lot.endsAt = now + seconds * 1000;
    return { ...lot };
  }

  placeBid(input: BidInput): BidResult {
    const { lotId, amount, bidder, idempotencyKey, now } = input;
    if (!isValidAmount(amount)) return { ok: false, code: 'INVALID' };
    const lot = this.lots.find((l) => l.id === lotId);
    if (!lot) return { ok: false, code: 'NO_SUCH_LOT' };
    if (this.keys.has(idempotencyKey)) return { ok: false, code: 'DUPLICATE' };
    if (lot.endsAt === null || now >= lot.endsAt) return { ok: false, code: 'LOT_CLOSED' };
    const minimum = lot.highBid === null ? lot.startPrice : lot.highBid + lot.minIncrement;
    if (amount < minimum) return { ok: false, code: 'OUTBID' };

    this.keys.set(idempotencyKey, true);
    if (this.keys.size > MAX_KEYS) {
      const oldest = this.keys.keys().next();
      if (!oldest.done) this.keys.delete(oldest.value);
    }
    lot.highBid = amount;
    lot.highBidder = bidder;
    return { ok: true, lot: { ...lot } };
  }

  setLive(live: boolean): void {
    this.live = live;
  }

  state(): AuctionState {
    return { live: this.live, currentLotId: this.currentLotId, lots: this.lots.map((l) => ({ ...l })) };
  }
}
