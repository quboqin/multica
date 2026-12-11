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

test('authentication evidence retains bounded raw Retry-After and real wait boundaries without response bodies', async () => {
  const events = []; let calls = 0;
  await stageAuthRequest(async () => ++calls === 1 ? limited('01') : new Response('secret-token'), () => {}, async () => {}, event => events.push(event));
  assert.deepEqual(events.map(event => event.event), ['response', 'wait-begin', 'wait-end', 'response']);
  assert.equal(events[0].retryAfter, '01');
  assert.equal(events[0].parsedSeconds, 1);
  assert.equal(events[1].waitMs, 1000);
  assert.equal(events[3].attempt, 2);
  assert.equal(JSON.stringify(events).includes('secret-token'), false);
  for (const event of events) assert.ok(Number.isFinite(Date.parse(event.at)));
  const rejected = [];
  await stageAuthRequest(async () => limited('private-credential'), () => assert.fail('wait'), async () => {}, event => rejected.push(event));
  assert.equal(rejected[0].retryAfter, null);
  assert.equal(rejected[0].retryAfterKind, 'unrecorded');
  assert.equal(JSON.stringify(rejected).includes('private-credential'), false);
});
