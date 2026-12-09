// Jalankan dengan Node dari frontend/app; tidak memerlukan API atau akun pengguna.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function load(file, imports, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(compile(fs.readFileSync(path.join(root, file), 'utf8')), {
    module, exports: module.exports, Blob, Event, CustomEvent, ...globals,
    require(name) { if (name in imports) return imports[name]; throw Error(name); },
  });
  return module.exports;
}
const values = new Map();
const store = {
  getItem: key => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, value),
  removeItem: key => values.delete(key),
};
const windowValue = new EventTarget();
windowValue.localStorage = store;
const documentValue = new EventTarget();
documentValue.visibilityState = 'visible';
const globals = { window: windowValue, document: documentValue };
const events = load('src/services/browserDraftEvents.ts', {}, globals);
const storage = load('src/services/drafts.web.ts', {
  './session': {}, './api': {}, './browserDraftEvents': events,
}, globals);
const recordings = new Map();
let audioUnavailable = false;
const homeDrafts = load('src/services/homeDrafts.web.ts', {
  './drafts': storage, './browserDraftEvents': events,
  './browserRecording': {
    loadBrowserDraft: async owner => {
      if (audioUnavailable) throw Error('storage unavailable');
      return recordings.get(owner);
    },
    browserDuration: draft => draft.parts.reduce((sum, part) => sum + part.duration, 0),
  },
});
const audio = owner => ({ owner, id: 'audio-' + owner, updatedAt: 1,
  parts: [{ blob: new Blob(['audio']), duration: 20000 }] });
const settle = () => new Promise(resolve => setImmediate(resolve));

(async () => {
  let checks = 0;
  assert.equal((await homeDrafts.loadHomeDrafts('a')).drafts.length, 0); checks++;
  storage.writeDraft('a', { kind: 'text', text: 'Cerita belum dikirim' });
  assert.equal((await homeDrafts.loadHomeDrafts('a')).drafts[0].text, 'Cerita belum dikirim'); checks++;
  recordings.set('a', audio('a'));
  let saved = await homeDrafts.loadHomeDrafts('a');
  assert.equal(saved.drafts.length, 2);
  assert.equal(saved.drafts[1].uri, 'audio-a');
  assert.equal(saved.drafts[1].duration, 20000); checks++;
  assert.equal((await homeDrafts.loadHomeDrafts('b')).drafts.length, 0); checks++;
  storage.writeDraft('a', { kind: 'audio', uri: 'old-audio', baseline: [1] });
  assert.equal((await homeDrafts.loadHomeDrafts('a')).drafts[1].baseline, undefined); checks++;
  storage.writeDraft('a', { kind: 'audio', uri: 'audio-a', baseline: [1] });
  assert.equal((await homeDrafts.loadHomeDrafts('a')).drafts[1].baseline[0], 1); checks++;
  recordings.delete('a');
  assert.equal((await homeDrafts.loadHomeDrafts('a')).drafts.length, 1); checks++;
  storage.writeDraft('a', { kind: 'text', text: '   ' });
  assert.equal((await homeDrafts.loadHomeDrafts('a')).drafts.length, 0); checks++;
  recordings.set('a', { ...audio('a'), parts: [] });
  assert.equal((await homeDrafts.loadHomeDrafts('a')).drafts.length, 0); checks++;
  storage.writeDraft('a', { kind: 'text', text: 'Draft teks tetap terlihat' });
  audioUnavailable = true;
  saved = await homeDrafts.loadHomeDrafts('a');
  assert.equal(saved.drafts.length, 1); assert.match(saved.error, /rekaman belum dapat dimuat/);
  audioUnavailable = false; checks++;
  let notices = 0;
  const stop = homeDrafts.watchHomeDrafts('a', () => notices++);
  events.notifyDraftChange('b'); assert.equal(notices, 0);
  storage.writeDraft('a', { kind: 'text', text: 'Berubah' }); assert.equal(notices, 1);
  storage.removeDraft('a', 'text'); assert.equal(notices, 2);
  stop(); events.notifyDraftChange('a'); assert.equal(notices, 2); checks++;
  const stopResume = homeDrafts.watchHomeDrafts('a', () => notices++);
  windowValue.dispatchEvent(new Event('pageshow'));
  windowValue.dispatchEvent(new Event('focus'));
  assert.equal(notices, 4);
  const storageEvent = new Event('storage');
  Object.defineProperty(storageEvent, 'key', { value: 'curhat-drafts:b:text:0' });
  windowValue.dispatchEvent(storageEvent); assert.equal(notices, 4);
  documentValue.dispatchEvent(new Event('visibilitychange')); assert.equal(notices, 5);
  stopResume(); checks++;

  // Jalankan efek fokus Home yang sebenarnya, termasuk pemberitahuan commit terlambat.
  const file = 'src/app/home.tsx';
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useFocusEffect') expression = node.arguments[0].getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast); assert(expression);
  let current = [], error = '', historyLoads = 0;
  const ctx = {
    useCallback: callback => callback, draftOwner: async () => 'a',
    loadHomeDrafts: homeDrafts.loadHomeDrafts, watchHomeDrafts: homeDrafts.watchHomeDrafts,
    setDrafts: drafts => { current = drafts; }, setDraftError: message => { error = message; },
    loadLatestHistory: () => historyLoads++, requestIdRef: { current: 0 }, openingRef: { current: false },
  };
  vm.runInNewContext(compile('this.effect = ' + expression), ctx);
  let cleanup = ctx.effect(); await settle();
  assert.equal(current.length, 0); assert.equal(historyLoads, 1); checks++;
  // Home sudah muncul sebelum bagian terakhir rekaman selesai ditulis.
  recordings.set('a', audio('a')); events.notifyDraftChange('a'); await settle();
  assert.equal(current[0].kind, 'audio'); assert.equal(error, ''); checks++;
  storage.writeDraft('a', { kind: 'text', text: 'Teks saat kembali ke Home' }); await settle();
  assert.equal(current.length, 2); checks++;
  recordings.delete('a'); events.notifyDraftChange('a'); await settle();
  assert.equal(current.length, 1);
  storage.removeDraft('a', 'text'); await settle(); assert.equal(current.length, 0); checks++;
  // Listener dibersihkan saat keluar; data akun lama yang terlambat tidak tampil.
  cleanup();
  let finish;
  ctx.loadHomeDrafts = () => new Promise(resolve => { finish = resolve; });
  cleanup = ctx.effect(); await settle(); cleanup();
  finish({ drafts: [{ kind: 'text', text: 'AKUN LAMA' }] }); await settle();
  assert.equal(current.length, 0); checks++;
  const pending = [];
  ctx.loadHomeDrafts = () => new Promise(resolve => pending.push(resolve));
  cleanup = ctx.effect(); await settle();
  events.notifyDraftChange('a'); await settle();
  pending[1]({ drafts: [{ kind: 'audio', uri: 'terbaru' }] }); await settle();
  pending[0]({ drafts: [{ kind: 'audio', uri: 'lama' }] }); await settle();
  assert.equal(current[0].uri, 'terbaru'); cleanup(); checks++;
  const native = load('src/services/homeDrafts.ts', {
    './drafts': { readDraft: (_owner, kind) => kind === 'audio' ? { kind, uri: 'native.aac' } : null },
  });
  assert.equal((await native.loadHomeDrafts('a')).drafts[0].uri, 'native.aac'); checks++;
  console.log(`${checks} Home draft checks passed: text/audio cards, updates after Back, deletion, storage failure, and account isolation.`);
})().catch(error => { console.error(error); process.exitCode = 1; });
