import { describe, expect, it, vi } from 'vitest';
import { JetStreamApiError } from '@nats-io/jetstream';
import { nanos } from '@nats-io/transport-node';
import { ensureStream, isStreamNotFound, streamConfig } from '../src/bus.js';

const cfg = { name: 'DEMO', subjects: ['a.>'] };
const notFound = () => new JetStreamApiError({ code: 404, err_code: 10059, description: 'stream not found' });

describe('ensureStream', () => {
  it('adds the stream when update says it does not exist', async () => {
    const add = vi.fn(async () => ({}));
    await ensureStream({ streams: { update: async () => { throw notFound(); }, add } }, cfg);
    expect(add).toHaveBeenCalledOnce();
  });
  it('does not add when update succeeds', async () => {
    const add = vi.fn(async () => ({}));
    await ensureStream({ streams: { update: async () => ({}), add } }, cfg);
    expect(add).not.toHaveBeenCalled();
  });
  it('rethrows any other error without adding', async () => {
    const add = vi.fn(async () => ({}));
    const boom = new Error('timeout');
    await expect(ensureStream({ streams: { update: async () => { throw boom; }, add } }, cfg)).rejects.toBe(boom);
    const other = new JetStreamApiError({ code: 400, err_code: 10052, description: 'invalid config' });
    await expect(ensureStream({ streams: { update: async () => { throw other; }, add } }, cfg)).rejects.toBe(other);
    expect(add).not.toHaveBeenCalled();
  });
  it('isStreamNotFound rejects plain errors', () => {
    expect(isStreamNotFound(new Error('stream not found'))).toBe(false);
    expect(isStreamNotFound(notFound())).toBe(true);
  });
  it('stream config bounds retention: 24h max_age (ns) and 512MiB max_bytes, applied via update', async () => {
    const full = streamConfig();
    expect(full.max_age).toBe(nanos(24 * 60 * 60 * 1000));
    expect(full.max_age).toBe(86_400_000_000_000);
    expect(full.max_bytes).toBe(512 * 1024 * 1024);
    const update = vi.fn(async () => ({}));
    await ensureStream({ streams: { update, add: async () => ({}) } }, full);
    expect(update).toHaveBeenCalledWith('DEMO', expect.objectContaining({ max_age: 86_400_000_000_000, max_bytes: 536_870_912 }));
  });
});
