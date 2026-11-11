export interface Recorder {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createNoopRecorder(): Recorder {
  return { start: async () => {}, stop: async () => {} };
}

export function createOmeRecorder(opts: { baseUrl: string; accessToken: string }): Recorder {
  const base = opts.baseUrl.replace(/\/+$/, '');
  // No Authorization header at all when the token is empty (an empty Basic credential is never valid).
  const auth = opts.accessToken === '' ? undefined : `Basic ${Buffer.from(opts.accessToken).toString('base64')}`;

  async function call(action: string, body: unknown): Promise<void> {
    const res = await fetch(`${base}/v1/vhosts/default/apps/app:${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`OME ${action} failed: HTTP ${res.status}`);
  }

  return {
    start: () => call('startRecord', { id: 'show', stream: { name: 'stream' } }),
    stop: () => call('stopRecord', { id: 'show' }),
  };
}
