import test from 'node:test';
import assert from 'node:assert/strict';
import { stageAuthRequest } from './stage-auth-request.mjs';
const limited = (value = '60') => new Response('', { status: 429, headers: { 'Retry-After': value } });
test('Stage login honors Retry-After before retrying the same real request', async () => {
  const events = []; let calls = 0;
  const response = await stageAuthRequest(async () => { events.push('request'); return ++calls === 1 ? limited() : new Response('{}'); }, ms => events.push(['record', ms]), async ms => events.push(['wait', ms]));
  assert.equal(response.status, 200);
  assert.deepEqual(events, ['request', ['record', 60000], ['wait', 60000], 'request']);
});
test('Stage login never retries other errors or invents a missing/invalid delay', async () => {
  for (const response of [new Response('', {status:403}), limited(''), limited('0'), limited('61'), limited('invalid')]) {
    assert.equal(await stageAuthRequest(async () => response, () => assert.fail('wait'), async () => assert.fail('wait')), response);
  }
});
test('Stage preparation stops after two rate-limited retries', async () => {
  let calls = 0, waits = 0;
  const response = await stageAuthRequest(async () => { calls++; return limited(); }, () => {}, async () => { waits++; });
  assert.equal(response.status, 429); assert.equal(calls, 3); assert.equal(waits, 2);
});
