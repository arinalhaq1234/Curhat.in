// Test-only: npm install --prefix <temporary-test-directory> fake-indexeddb
// Set FAKE_INDEXEDDB_PATH to that package path. No production dependency is added.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const idb = require(process.env.FAKE_INDEXEDDB_PATH || 'fake-indexeddb');
const root = path.resolve(__dirname, '..');
let now = 0, denied = false, stopped = 0, permissions = 0;
class Recorder extends EventTarget {
  static isTypeSupported(type) { return type.startsWith('audio/webm'); }
  constructor(stream, options) { super(); this.mimeType = options.mimeType; this.state = 'inactive'; this.blob = new Blob(['test-audio'], { type: options.mimeType }); }
  start() { this.state = 'recording'; }
  emit() { this.ondataavailable?.({ data: this.blob }); }
  stop() { this.state = 'inactive'; queueMicrotask(() => { this.emit(); this.onstop?.(); this.dispatchEvent(new Event('stop')); }); }
}
function load(file, imports = {}, globals = {}) {
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(code, { module, exports: module.exports, Blob, FormData, Event, indexedDB: idb.indexedDB, MediaRecorder: Recorder, performance: { now: () => now }, navigator: { mediaDevices: { getUserMedia: async () => { permissions++; if (denied) { const error = new Error('denied'); error.name = 'NotAllowedError'; throw error; } return { getTracks: () => [{ stop: () => stopped++ }] }; } } }, console, ...globals, require: name => { if (name in imports) return imports[name]; throw new Error(name); } });
  return module.exports;
}
const draftEvents = load('src/services/browserDraftEvents.ts');
const service = load('src/services/browserRecording.ts', { './browserDraftEvents': draftEvents });
const draft = owner => ({ owner, id: 'draft-' + owner, parts: [], updatedAt: Date.now() });
(async () => {
  let checks = 0, changes = 0, failures = [];
  assert.equal(await service.loadBrowserDraft('user-a'), undefined); checks++;
  const recording = new service.BrowserRecording(draft('user-a'), () => changes++, message => failures.push(message));
  await recording.start(); now = 1200; recording.recorder.emit(); await recording.pause();
  const first = await service.loadBrowserDraft('user-a');
  assert.equal(first.parts.length, 1); assert(first.parts[0].blob instanceof Blob); assert.equal(first.parts[0].duration, 1200); assert(stopped > 0); checks++;
  assert.equal(await service.loadBrowserDraft('user-b'), undefined); checks++;
  const original = await first.parts[0].blob.text();
  const continued = new service.BrowserRecording(first, () => changes++, message => failures.push(message));
  const oldId = first.id; now = 2000; await continued.start(); now = 3300; await continued.pause();
  const combined = await service.loadBrowserDraft('user-a');
  assert.equal(combined.parts.length, 2); assert.equal(await combined.parts[0].blob.text(), original); assert.equal(service.browserDuration(combined), 2500); assert.notEqual(combined.id, oldId); checks++;
  await continued.start(); now = 4400; continued.recorder.emit(); continued.dispose(); await continued.pause();
  const recovered = await service.loadBrowserDraft('user-a'); assert.equal(recovered.parts.length, 3); assert(recovered.parts.every(part => part.blob.size)); checks++;
  denied = true;
  const permission = new service.BrowserRecording(draft('denied'), () => {}, message => failures.push(message));
  await assert.rejects(permission.start(), /Izin mikrofon ditolak/); denied = false; checks++;
  const tooLong = new service.BrowserRecording({ ...draft('limit'), parts: [{ blob: new Blob(['x']), duration: 600000 }] }, () => {}, () => {});
  const before = permissions; await assert.rejects(tooLong.start(), /Batas rekaman/); assert.equal(permissions, before); checks++;
  const tooMany = new service.BrowserRecording({ ...draft('parts-limit'), parts: Array.from({ length: 32 }, () => ({ blob: new Blob(['x']), duration: 1 })) }, () => {}, () => {});
  await assert.rejects(tooMany.start(), /32 sambungan/); checks++;
  let captured, cached = 0;
  class ApiError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
  const upload = load('src/services/browserAudioUpload.ts', { '@/constants/api': { API_URL: 'https://test.invalid' }, './api': { ApiError }, './readCache': { clearReadCache: () => cached++ } }, { fetch: async (url, options) => { captured = options; return { ok: false, status: 503, text: async () => JSON.stringify({ success: false, code: 'AI_BUSY', message: 'AI sibuk' }) }; } });
  await assert.rejects(upload.sendBrowserAudio(combined, 'test-token', 'draft.m4a'), error => error.code === 'AI_BUSY' && error.status === 503);
  assert.equal(captured.body.getAll('audio').length, 2); assert.equal(captured.body.get('browser_recording'), '1'); assert.equal(captured.body.get('recording_name'), 'draft.m4a'); assert.equal(captured.headers.Authorization, 'Bearer test-token'); assert.equal(cached, 0); checks++;
  assert.equal((await service.loadBrowserDraft('user-a')).parts.length, 3);
  await service.saveBrowserDraft(draft('user-b')); await service.deleteBrowserDraft('user-a'); assert.equal(await service.loadBrowserDraft('user-a'), undefined); assert.equal((await service.loadBrowserDraft('user-b')).owner, 'user-b'); checks++;
  assert(changes > 0); assert.deepEqual(failures, []);
  console.log(`${checks} browser recording checks passed: IndexedDB blobs, pause/recovery/continue, account isolation, microphone errors, limits, multipart, and retry preservation.`);
})().catch(error => { console.error(error); process.exitCode = 1; });
