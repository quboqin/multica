import { setTimeout as delay } from 'node:timers/promises';

/** Only Stage preparation opts in; ordinary tests retain their fail-fast behavior. */
export async function stageAuthRequest(request, onWait, wait = delay) {
  for (let retries = 0; ; retries++) {
    const response = await request();
    if (response.status !== 429 || retries === 2) return response;
    const value = response.headers.get('retry-after');
    if (!value || !/^\d+$/.test(value)) return response;
    const seconds = Number(value);
    if (seconds < 1 || seconds > 60) return response;
    await response.arrayBuffer();
    onWait(seconds * 1000);
    await wait(seconds * 1000);
  }
}
