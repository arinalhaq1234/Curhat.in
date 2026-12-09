// Jalur native memakai handler dan penggabungan AAC sebenarnya, dengan recorder/file simulasi.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const file = path.join(root, 'src/app/curhat-audio.tsx');
const source = fs.readFileSync(file, 'utf8');
const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const compile = value => ts.transpileModule(value, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function initializer(name, context) {
  let expression;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) expression = node.initializer.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast); assert(expression, name);
  vm.runInNewContext(compile('this.value = ' + expression), context);
  return context.value;
}
const files = new Map();
class File {
  constructor(...parts) { this.uri = parts.join('/'); }
  get exists() { return files.has(this.uri); }
  get size() { return files.get(this.uri)?.length ?? 0; }
  async bytes() { return files.get(this.uri); }
  write(bytes) { files.set(this.uri, new Uint8Array(bytes)); }
}
const moduleValue = { exports: {} };
vm.runInNewContext(compile(fs.readFileSync(path.join(root, 'src/services/audioSegments.ts'), 'utf8')), {
  module: moduleValue, exports: moduleValue.exports, Error,
  require(name) { assert.equal(name, 'expo-file-system'); return { File, Paths: { document: 'document' } }; },
});
const { combineSavedAudio } = moduleValue.exports;
const shortAudio = new Uint8Array(431 * 8);
for (let i = 0; i < 431; i++) shortAudio.set([255, 241, 80, 64, 1, 31, 252, i % 255], i * 8);
function context() {
  files.clear(); files.set('paused.aac', shortAudio);
  const events = [], drafts = [], routes = [];
  const ctx = {
    Error, console: { log() {} }, File, Platform: { OS: 'android' },
    MAX_DURATION_MS: 600000, MIN_DURATION_MS: 180000, MAX_FILE_SIZE: 15000000,
    hasActiveRecording: true, isPaused: true, loading: false, submitting: false,
    recordingUri: null, recordedDuration: 0, currentDuration: 10000, finalDuration: 0, fileSize: null,
    focusedRef: { current: true }, leavingRef: { current: false },
    processingRef: { current: false }, stoppingRef: { current: false }, submittingRef: { current: false },
    phaseRef: { current: 'paused' }, latestDurationRef: { current: 10000 },
    recordingOffsetRef: { current: 0 }, previousSegmentsRef: { current: [] }, ownerRef: { current: 'user-a' },
    clearPreview: async () => {}, pauseRecording: async () => { throw Error('Sudah dijeda'); },
    pausePlayer: async () => { events.push('pause-player'); },
    setAudioModeAsync: async () => {},
    runPlayer: async () => true, combineSavedAudio,
    readDraft: () => drafts.at(-1) ?? null,
    writeDraft(owner, draft) {
      if (ctx.failWrite) throw Error('Penyimpanan draft gagal');
      assert.equal(owner, 'user-a'); assert.equal(draft.kind, 'audio');
      events.push('draft'); drafts.push(draft);
    },
    router: { replace(route) { events.push('navigate'); routes.push(route); }, back() { throw Error('Tidak ada riwayat navigasi'); } },
    audioRecorder: {
      uri: 'paused.aac', getStatus: () => ({ canRecord: true, isRecording: false, durationMillis: 10000 }),
      stop: async () => { events.push('stop'); if (ctx.holdStop) await ctx.holdStop; },
    },
  };
  for (const name of ['Loading', 'HasActiveRecording', 'IsPaused', 'RecordingUri', 'RecordedDuration', 'FileSize', 'Error']) {
    ctx['set' + name] = value => { ctx[name[0].toLowerCase() + name.slice(1)] = value; };
  }
  ctx.stopRecording = initializer('stopRecording', ctx);
  ctx.handleBack = initializer('handleBack', ctx);
  ctx.handleBackRef = { current: ctx.handleBack };
  return { ctx, events, drafts, routes };
}
let disabledExpression, hardwareExpression;
function inspect(node) {
  if (ts.isJsxOpeningElement(node) && node.tagName.getText(ast) === 'Pressable') {
    const attributes = node.attributes.properties;
    const label = attributes.find(attribute => attribute.name?.getText(ast) === 'accessibilityLabel');
    if (label?.initializer?.text === 'Kembali') {
      disabledExpression = attributes.find(attribute => attribute.name?.getText(ast) === 'disabled').initializer.expression.getText(ast);
    }
  }
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'BackHandler.addEventListener') hardwareExpression = node.arguments[1].getText(ast);
  ts.forEachChild(node, inspect);
}
inspect(ast); assert(disabledExpression); assert(hardwareExpression);
function disabled(ctx) { vm.runInNewContext(compile('this.disabled = ' + disabledExpression), ctx); return ctx.disabled; }
function hardware(ctx) { vm.runInNewContext(compile('this.hardware = ' + hardwareExpression), ctx); return ctx.hardware; }

(async () => {
  let checks = 0;
  let test = context();
  assert.equal(disabled(test.ctx), false); checks++;
  test.ctx.isPaused = false; test.ctx.phaseRef.current = 'recording';
  assert.equal(disabled(test.ctx), true);
  await test.ctx.handleBack(); assert.equal(test.routes.length, 0); checks++;
  test = context();
  test.ctx.canSendPausedRecording = initializer('canSendPausedRecording', test.ctx);
  assert.equal(initializer('isValidRecording', test.ctx), false);
  await test.ctx.handleBack();
  assert.deepEqual(test.routes, ['/home']);
  assert(test.drafts.at(-1).duration > 9000 && test.drafts.at(-1).duration < 180000);
  assert(test.events.indexOf('stop') < test.events.indexOf('draft'));
  assert(test.events.indexOf('draft') < test.events.indexOf('navigate'));
  assert(files.has(test.drafts.at(-1).uri)); checks++;
  const recovered = await combineSavedAudio([{ uri: test.drafts.at(-1).uri, duration: test.drafts.at(-1).duration }]);
  assert(recovered.duration > 9000 && recovered.duration < 180000);
  assert.deepEqual(Buffer.from(files.get(recovered.uri)), Buffer.from(shortAudio)); checks++;
  for (const field of ['loading', 'processingRef', 'stoppingRef', 'submittingRef']) {
    test = context();
    if (field === 'loading') test.ctx.loading = true;
    else test.ctx[field].current = true;
    await test.ctx.handleBack(); assert.equal(test.routes.length, 0); assert.equal(test.drafts.length, 0);
  }
  checks++;
  test = context(); test.ctx.failWrite = true;
  await test.ctx.handleBack();
  assert.equal(test.routes.length, 0); assert.match(test.ctx.error, /Penyimpanan draft gagal/);
  assert.equal(test.ctx.leavingRef.current, false); assert(files.has('paused.aac')); checks++;
  test = context(); test.ctx.hasActiveRecording = false; test.ctx.phaseRef.current = 'finished';
  test.ctx.recordingUri = 'paused.aac'; test.ctx.recordedDuration = 10000;
  test.drafts.push({ kind: 'audio', uri: 'paused.aac', baseline: [9] });
  await test.ctx.handleBack();
  assert.deepEqual(test.routes, ['/home']); assert.equal(test.drafts.at(-1).baseline[0], 9); checks++;
  test = context();
  let finish;
  test.ctx.holdStop = new Promise(resolve => { finish = resolve; });
  const first = test.ctx.handleBack(); await new Promise(resolve => setImmediate(resolve));
  await test.ctx.handleBack(); assert.equal(test.routes.length, 0);
  finish(); await first;
  assert.deepEqual(test.routes, ['/home']); assert.equal(test.events.filter(event => event === 'stop').length, 1); checks++;
  test = context();
  assert.equal(hardware(test.ctx)(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(test.routes, ['/home']); checks++;
  test = context(); test.ctx.focusedRef.current = false;
  assert.equal(hardware(test.ctx)(), false); assert.equal(test.routes.length, 0); checks++;
  test = context(); test.ctx.hasActiveRecording = false; test.ctx.phaseRef.current = 'idle';
  await test.ctx.handleBack(); assert.deepEqual(test.routes, ['/home']); assert.equal(test.drafts.length, 0); checks++;
  test = context(); test.ctx.hasActiveRecording = false; test.ctx.phaseRef.current = 'finished';
  test.ctx.recordingUri = 'missing.aac';
  await test.ctx.handleBack(); assert.equal(test.routes.length, 0); assert.match(test.ctx.error, /tersimpan/); checks++;
  console.log(`${checks} native audio Back checks passed: paused short draft, save/recovery, Home navigation, Android Back, busy guards, and storage failure.`);
})().catch(error => { console.error(error); process.exitCode = 1; });
