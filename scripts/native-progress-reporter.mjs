// Source-side reporter: candidate tests and their timeout budgets remain unchanged.
export default class NativeProgressReporter {
  constructor(_options, emit = (event) => console.log(JSON.stringify(event))) {
    this.emit = emit;
    this.steps = new WeakMap();
    this.sequence = 0;
  }
  record(event, fields) { this.emit({ nativeProgress: event, at: new Date().toISOString(), ...fields }); }
  onTestBegin(test) { this.record('test-begin', { file: test.location.file, line: test.location.line }); }
  onStepBegin(_test, _result, step) {
    const id = ++this.sequence;
    this.steps.set(step, id);
    // Titles can contain selected text, credentials, URLs, and assertion values.
    const api = ['electron.launch', 'electron.firstWindow', 'electron.evaluate', 'page.evaluate', 'page.reload', 'browserContext.tracing.start']
      .find((name) => step.title === name || step.title.startsWith(`${name}(`));
    const phase = ['api-fixture', 'binary', 'launch', 'tracing', 'first-window', 'window-size',
      'session-injection', 'reload', 'first-assertion', 'workspace-query', 'test',
      'failure-screenshot', 'trace-stop', 'app-close', 'api-cleanup']
      .find((name) => step.title === `desktop-fixture:${name}`);
    this.record('step-begin', { id, parent: this.steps.get(step.parent), category: step.category, api, phase });
  }
  onStepEnd(_test, _result, step) {
    this.record('step-end', { id: this.steps.get(step), duration: step.duration, failed: Boolean(step.error) });
  }
  onTestEnd(_test, result) { this.record('test-end', { status: result.status, duration: result.duration }); }
  onEnd(result) { this.record('run-end', { status: result.status }); }
}
