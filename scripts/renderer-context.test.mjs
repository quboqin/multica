import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import ts from 'typescript';
import { createRequire } from 'node:module';

const source = readFileSync(new URL('../e2e/desktop/renderer-context.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
const { observeRendererContext, rendererProbeMode } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
const { safeRendererEvent } = createRequire(import.meta.url)('../e2e/desktop/renderer-progress.cjs');

function fixture({ pagePending = false, cdpFailure = false, mode } = {}) {
  const page = new EventEmitter(), cdp = new EventEmitter(), calls = [], events = [];
  let rejectPage;
  page.context = () => ({ newCDPSession: async () => { if (cdpFailure) throw new Error('private transport secret'); return cdp; } });
  page.evaluate = async (fn) => {
    assert.equal(fn(), 1);
    if (pagePending) return new Promise((_, reject) => { rejectPage = reject; });
    return 1;
  };
  cdp.send = async (method, args) => {
    calls.push({ method, args });
    if (method === 'Runtime.enable') {
      cdp.emit('Runtime.executionContextCreated', { context: { id: 7, auxData: { frameId: 'private-main-frame', isDefault: true } } });
      cdp.emit('Runtime.executionContextCreated', { context: { id: 8, auxData: { frameId: 'private-sub-frame', isDefault: true } } });
      cdp.emit('Runtime.executionContextCreated', { context: { id: 9, auxData: { frameId: 'private-main-frame', isDefault: false } } });
    }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'private-main-frame', url: 'secret' } } };
    if (method === 'Runtime.evaluate') return { result: { type: 'number', value: 1 } };
    return {};
  };
  cdp.detach = async () => {};
  const observer = observeRendererContext(page, (event, fields) => events.push(safeRendererEvent(event, fields)), mode);
  return { observer, page, cdp, calls, events, close() { page.emit('close'); rejectPage?.(new Error('token=secret')); } };
}

test('both modes dispatch original authentication immediately; only A issues a preceding Page constant', async () => {
  const observations = [];
  for (const mode of ['page-first', 'no-page-probe']) {
    const f = fixture({ pagePending: true, mode });
    let authenticationCalls = 0;
    const result = f.observer.authenticate(() => {
      authenticationCalls++;
      return Promise.resolve({ readyState: 'complete', mainWorldReady: true, token: 'secret' });
    });
    assert.equal(authenticationCalls, 1);
    assert.equal((await result).readyState, 'complete');
    await setImmediate();
    assert.equal(f.events.filter(e => e.event === 'page-probe-dispatched').length, mode === 'page-first' ? 1 : 0);
    assert.equal(f.events.filter(e => e.event === 'page-probe-response').length, 0);
    const called = f.events.find(e => e.event === 'evaluate-called');
    const completed = f.events.find(e => e.event === 'evaluate-completed');
    assert.equal(completed.authId, called.authId);
    assert.equal(completed.pageOrdinal, called.pageOrdinal);
    assert.equal(completed.mode, mode);
    observations.push(f.calls);
    f.close(); await f.observer.stop();
    assert.equal(f.events.at(-1).event, 'observation-stop-end');
    assert.equal(JSON.stringify(f.events).includes('secret'), false);
  }
  assert.deepEqual(observations[0], observations[1]);
});

test('authentication rejection preserves the exact error and exports only an observed category', async () => {
  for (const state of ['open', 'close', 'crash']) {
    const f = fixture({ mode: 'no-page-probe' });
    const error = new Error('token=secret expression=private');
    let reject;
    const result = f.observer.authenticate(() => new Promise((_, fail) => { reject = fail; }));
    if (state !== 'open') f.page.emit(state);
    reject(error);
    await assert.rejects(result, e => e === error);
    const rejected = f.events.find(e => e.event === 'evaluate-rejected');
    assert.equal(rejected.rejection, state === 'open' ? 'unknown' : state === 'close' ? 'page-closed' : 'page-crashed');
    assert.equal(rejected.authId, f.events.find(e => e.event === 'evaluate-called').authId);
    assert.equal(JSON.stringify(f.events).includes('secret'), false);
    f.close(); await f.observer.stop();
  }
});

test('probe mode is explicit and malformed inputs cannot silently select a different experiment', () => {
  assert.equal(rendererProbeMode(undefined), 'page-first');
  assert.equal(rendererProbeMode('page-first'), 'page-first');
  assert.equal(rendererProbeMode('no-page-probe'), 'no-page-probe');
  assert.throws(() => rendererProbeMode('secret'));
});

test('a stalled Playwright probe does not gate CDP probes or authenticated injection', async () => {
  const f = fixture({ pagePending: true });
  assert.equal(f.observer.injectionStarted(), undefined);
  await setImmediate();
  assert.equal(f.events.filter(e => e.event === 'page-probe-response').length, 0);
  assert.deepEqual(f.calls.filter(c => c.method === 'Runtime.evaluate'), [{
    method: 'Runtime.evaluate', args: { expression: '1', contextId: 7, returnByValue: true },
  }]);
  const sent = f.events.find(e => e.event === 'cdp-probe-dispatched');
  const received = f.events.find(e => e.event === 'cdp-probe-response');
  assert.equal(received.probeId, sent.probeId);
  assert.equal(received.probeMatched, true);
  f.close(); await f.observer.stop();
  assert.equal(f.events.filter(e => e.event === 'page-probe-rejected').length, 1);
  assert.equal(JSON.stringify(f.events).includes('secret'), false);
});

test('callback acknowledgements identify the original world without storage, token or frame URL data', async () => {
  const f = fixture();
  f.observer.injectionStarted(); await setImmediate();
  for (const payload of ['entered', 'written', 'token=secret']) {
    f.cdp.emit('Runtime.bindingCalled', { name: '__multicaE2ESessionCheckpoint', payload, executionContextId: 7 });
  }
  f.cdp.emit('Runtime.bindingCalled', { name: 'private-other-binding', payload: 'entered', executionContextId: 7 });
  const callbacks = f.events.filter(e => e.event.startsWith('binding-') && e.event !== 'binding-ready');
  assert.deepEqual(callbacks.map(e => e.event), ['binding-entered', 'binding-written']);
  assert.equal(callbacks[0].contextId, 7);
  assert.equal(callbacks[0].mainFrame, true);
  assert.equal(callbacks[0].defaultWorld, true);
  assert.equal(callbacks[0].frameOrdinal, f.events.find(e => e.event === 'main-frame-observed').frameOrdinal);
  assert.equal(JSON.stringify(f.events).includes('private'), false);
  assert.equal(JSON.stringify(f.events).includes('secret'), false);
  f.close(); await f.observer.stop();
});

test('navigation probes are bounded and destroyed contexts are not reused', async () => {
  const f = fixture();
  await setImmediate();
  f.cdp.emit('Runtime.executionContextDestroyed', { executionContextId: 7 });
  f.observer.injectionStarted();
  for (let id = 10; id < 20; id++) f.cdp.emit('Runtime.executionContextCreated', { context: { id, auxData: { frameId: 'private-main-frame', isDefault: true } } });
  f.observer.injectionStarted();
  await setImmediate();
  const probes = f.calls.filter(c => c.method === 'Runtime.evaluate');
  assert.equal(probes.length, 4);
  assert.equal(probes.some(p => p.args.contextId === 7), false);
  assert.equal(f.events.filter(e => e.event === 'page-probe-dispatched').length, 1);
  f.close(); await f.observer.stop();
});

test('CDP attachment failure is diagnostic only and never exports its exception', async () => {
  const f = fixture({ cdpFailure: true });
  f.observer.injectionStarted(); await setImmediate();
  assert.equal(f.events.filter(e => e.event === 'cdp-failed').length, 1);
  assert.equal(f.events.find(e => e.event === 'page-probe-response').probeMatched, true);
  assert.equal(JSON.stringify(f.events).includes('secret'), false);
  f.close(); await f.observer.stop();
});
