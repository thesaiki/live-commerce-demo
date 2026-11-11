import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOmeRecorder } from '../src/recorder.js';

afterEach(() => vi.unstubAllGlobals());

async function headersFor(accessToken: string): Promise<Headers> {
  const f = vi.fn(async (_u: unknown, _i?: RequestInit) => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', f);
  await createOmeRecorder({ baseUrl: 'http://ome:8081', accessToken }).start();
  return new Headers(f.mock.calls[0]?.[1]?.headers);
}

describe('createOmeRecorder auth', () => {
  it('sends no Authorization header for an empty token', async () => {
    expect((await headersFor('')).has('authorization')).toBe(false);
  });
  it('sends Basic auth when a token is set', async () => {
    expect((await headersFor('tok')).get('authorization')).toBe(`Basic ${Buffer.from('tok').toString('base64')}`);
  });
});
