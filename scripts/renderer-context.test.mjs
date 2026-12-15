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

test('Electron marker listener is ready before any async binding and only saves fixed checkpoints', async t => {
  const { observeRenderers } = createRequire(import.meta.url)('../e2e/desktop/renderer-progress.cjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'renderer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = new EventEmitter();
  app.getAppMetrics = () => [];
  observeRenderers(app, dir);
  t.after(() => app.emit('will-quit'));
  const contents = Object.assign(new EventEmitter(), {
    id: 3, isDestroyed: () => false, getOSProcessId: () => 42,
    isLoadingMainFrame: () => true, getURL: () => 'file:///private-id',
  });
  app.emit('web-contents-created', {}, contents);
  const read = () => readFileSync(join(dir, 'auth-markers.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(read().map(x => x.event), ['marker-ready']);
  for (const text of ['secret', 'multica-e2e:session-entered', 'multica-e2e:storage-written', 'multica-e2e:session-returning']) {
    contents.emit('console-message', {}, 1, text, 1, 'private-id');
  }
  const markers = read();
  assert.deepEqual(markers.map(x => x.event), ['marker-ready', 'marker-entered', 'marker-written', 'marker-returning']);
  assert.ok(markers.every(x => x.authId === 1 && x.webContentsId === 3 && Number.isFinite(x.monotonicMs)));
  assert.doesNotMatch(JSON.stringify(markers), /secret|private-id/);
});

test('passive driver pairs main-world generations, isolates probes and never exports payloads', async () => {
  const { observeDriver } = createRequire(import.meta.url)('../e2e/desktop/driver-observer.cjs');
  const events = [];
  class CRConnection {
    next = 0;
    constructor() { this.receive = this._onMessage.bind(this); }
    _rawSend() { return ++this.next; }
    _onMessage() { return 42; }
  }
  class FrameManager { frameAttached(frame) { return frame; } }
  class Frame {
    _id = 'private-frame';
    _contextData = new Map();
    _setContext(world, context) {
      if (!context) {
        let resolve;
        const contextPromise = new Promise(done => { resolve = done; });
        this._contextData.set(world, { contextPromise, resolve });
      } else {
        const data = this._contextData.get(world);
        data.context = context;
        data.resolve(context);
      }
    }
    _context(world) { return this._contextData.get(world).contextPromise; }
  }
  const original = CRConnection.prototype._onMessage;
  const observer = observeDriver((name, fields) => events.push(safeRendererEvent(name, fields)), { CRConnection, Frame, FrameManager });
  const channel = 'private-session', driver = new CRConnection(), other = new CRConnection();
  const frame = new Frame();
  frame._page = { delegate: { _mainFrameSession: { _client: { _connection: driver, _sessionId: channel } } } };
  const receive = (method, params) => driver.receive({ sessionId: channel, method, params });
  receive('Target.attachedToTarget', { sessionId: channel, targetInfo: { type: 'page' } });
  receive('Page.frameNavigated', { frame: { id: frame._id, url: 'private-url' } });
  frame._setContext('main', null);
  new FrameManager().frameAttached(frame);
  receive('Runtime.executionContextCreated', { context: { id: 7, auxData: { frameId: frame._id, isDefault: true } } });
  frame._setContext('main', { delegate: { _contextId: 7 } });
  receive('Runtime.executionContextsCleared', {});
  frame._setContext('main', null);
  const run = origin => observer.run(origin, async () => {
    await frame._context('main');
    return driver._rawSend(channel, 'Runtime.callFunctionOn', { arguments: ['private-token'] });
  });
  const probe = run('page-probe'), auth = run('auth');
  assert.deepEqual(events.filter(e => e.event === 'driver-wait').map(e => e.waitOrdinal), [2, 2]);
  assert.equal(events.some(e => e.event === 'driver-sent'), false);
  frame._setContext('main', { delegate: { _contextId: 8 } });
  const [probeId, authId] = await Promise.all([probe, auth]);
  other.receive({ id: authId, error: { message: 'private-error' } });
  assert.equal(driver.receive({ id: authId, result: { result: 'private-value' } }), 42);
  driver.receive({ id: probeId, result: { exceptionDetails: 'private-details' } });
  assert.deepEqual(events.filter(e => e.event === 'driver-received').map(e =>
    [e.origin, e.connectionOrdinal, e.frameOrdinal, e.waitOrdinal, e.contextId, e.requestId, e.category]),
  [['auth', 1, 1, 2, 8, authId, 'response'], ['page-probe', 1, 1, 2, 8, probeId, 'exception']]);
  assert.equal(events.filter(e => e.event === 'driver-awake').length, 2);
  assert.doesNotMatch(JSON.stringify(events), /private-/);
  observer.stop();
  assert.equal(CRConnection.prototype._onMessage, original);
  const count = events.length;
  receive('Runtime.executionContextsCleared', {});
  assert.equal(events.length, count);
});

test('main initialization preserves return values, redacts failures and proves dummy creation', async () => {
  const { observeDriver } = createRequire(import.meta.url)('../e2e/desktop/driver-observer.cjs');
  class CRPage {}
  class CRConnection { _rawSend() { return 1; } _onMessage() {} }
  class Frame { _setContext() {} _context() {} }
  class FrameManager { frameAttached() {} }
  const events = [];
  const observer = observeDriver((name, fields) => events.push(safeRendererEvent(name, fields)),
    { CRPage, CRConnection, Frame, FrameManager });
  const connection = new CRConnection();
  const launch = (failure, existing, enabled = true) => {
    events.length = 0;
    const response = Promise.resolve('private-result');
    const client = { _sessionId: 'private-session', _connection: connection, send: () => response };
    const page = {
      browserContext: { _options: { recordVideo: enabled && { dir: 'private-dir' } } },
      screencast: { launchVideoRecorder() {
        if (failure) throw failure;
        return enabled ? { outputFile: 'private-file' } : undefined;
      } },
      frameManager: { _mainFrame: existing },
      reportAsNew(_, error) { this._markInitialized(error); return error; },
      _markInitialized(error) {
        if (error) this.frameManager._mainFrame ??= { _id: '<dummy>' };
      },
    };
    const session = { _page: page, _client: client, _initialize() {
      page.screencast.launchVideoRecorder();
      return client.send('Page.enable');
    } };
    const target = new CRPage();
    target._mainFrameSession = session;
    assert.equal(target._mainFrameSession, session);
    assert.ok(Object.keys(target).includes('_mainFrameSession'));
    if (failure) assert.throws(() => session._initialize(true), error => error === failure);
    else {
      assert.equal(session._initialize(true), response);
      assert.equal(client.send('Page.enable'), response);
    }
    assert.equal(page.reportAsNew(undefined, failure), failure);
    assert.ok(events.every(e => e.connectionOrdinal === 1 && (e.event === "driver-connection" || e.channelOrdinal === 1)));
    assert.doesNotMatch(JSON.stringify(events), /private-|<dummy>|Executable/);
    return session;
  };
  let session;
  try {
    launch(new Error("Executable doesn't exist at private-path"));
    assert.deepEqual(events.map(e => e.event), ['driver-connection', 'driver-init', 'driver-video-enter',
      'driver-video-error', 'driver-init-error', 'driver-placeholder']);
    assert.equal(events[1].videoApplicable, true);
    assert.deepEqual(events.slice(3, 5).map(e => e.errorClass), ['missing-executable', 'missing-executable']);
    assert.equal(events.at(-1).placeholderCreated, true);
    launch(Object.assign(new Error('private-error'), { name: 'private-name' }), { _id: 'private-frame' });
    assert.equal(events.at(-2).errorClass, 'other');
    assert.equal(events.at(-1).placeholderCreated, false);
    launch(undefined, undefined, false);
    assert.equal(events[0].videoApplicable, false);
    assert.equal(events[2].videoPrepared, false);
    session = launch();
    assert.deepEqual(events.map(e => e.event), ['driver-init', 'driver-video-enter', 'driver-video-return',
      'driver-enable-call', 'driver-enable-return', 'driver-init-success', 'driver-placeholder']);
    assert.equal(events[2].videoPrepared, true);
    assert.equal(events.at(-1).placeholderCreated, false);
    assert.deepEqual(safeRendererEvent('driver-init-error', { errorClass: 'private-type', message: 'secret' }),
      { event: 'driver-init-error' });
  } finally { observer.stop(); }
  assert.ok(!('_mainFrameSession' in CRPage.prototype));
  const count = events.length;
  await session._initialize(true);
  assert.equal(events.length, count);
});
