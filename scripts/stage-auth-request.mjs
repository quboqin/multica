import { setTimeout as delay } from 'node:timers/promises';

/** Only Stage preparation opts in; ordinary tests retain their fail-fast behavior. */
export async function stageAuthRequest(request, onWait, wait = delay, observe = () => {}) {
  for (let retries = 0; ; retries++) {
    const response = await request();
    const header = response.headers.get('retry-after');
    const digits = header !== null && /^\d{1,3}$/.test(header);
    observe({ event: 'response', at: new Date().toISOString(), attempt: retries + 1, status: response.status,
      retryAfter: digits ? header : null, retryAfterKind: header === null ? 'missing' : digits ? 'seconds' : 'unrecorded',
      parsedSeconds: digits ? Number(header) : null });
    if (response.status !== 429 || retries === 2) return response;
    const value = response.headers.get('retry-after');
    if (!value || !/^\d+$/.test(value)) return response;
    const seconds = Number(value);
    if (seconds < 1 || seconds > 60) return response;
    await response.arrayBuffer();
    onWait(seconds * 1000);
    const started = performance.now();
    observe({ event: 'wait-begin', at: new Date().toISOString(), attempt: retries + 1, waitMs: seconds * 1000 });
    await wait(seconds * 1000);
    observe({ event: 'wait-end', at: new Date().toISOString(), attempt: retries + 1, elapsedMs: performance.now() - started });
  }
}
