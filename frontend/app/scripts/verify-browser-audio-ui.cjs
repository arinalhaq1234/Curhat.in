// Tes komponen sebenarnya dengan React DOM + DOM simulasi, tanpa mikrofon/API.
// Dependency pengujian saja: npm install --prefix <folder-tes> jsdom
// Set JSDOM_PATH ke path package jsdom di folder tersebut.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { createRoot } = require('react-dom/client');
const { JSDOM } = require(process.env.JSDOM_PATH || 'jsdom');
const { act } = React;
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://curhat.invalid/curhat-audio', pretendToBeVisual: true,
});
global.window = dom.window;
global.document = dom.window.document;
global.IS_REACT_ACT_ENVIRONMENT = true;
let driver;

function View({ children, accessibilityRole }) {
  return React.createElement('div', { role: accessibilityRole }, children);
}
function Text({ children }) { return React.createElement('span', null, children); }
function Pressable({ children, accessibilityLabel, disabled, onPress }) {
  return React.createElement('button', {
    type: 'button', 'aria-label': accessibilityLabel, disabled, onClick: onPress,
  }, children);
}
const native = { View, Text, ScrollView: View, Pressable, ActivityIndicator: () => null,
  StyleSheet: { create: value => value } };
class Recording {
  constructor(draft, changed) {
    this.draft = draft;
    this.changed = changed;
    this.phase = draft.parts.length ? 'paused' : 'idle';
    driver.current = this;
  }
  get duration() { return this.draft.parts.reduce((sum, part) => sum + part.duration, 0); }
  async pause() { driver.events.push('pause'); this.phase = this.draft.parts.length ? 'paused' : 'idle'; this.changed(); }
  async flush() { driver.events.push('flush'); }
  async start() { this.phase = 'recording'; this.changed(); }
  dispose() { driver.events.push('dispose'); }
}
const browser = {
  BrowserRecording: Recording, MAX_BROWSER_DURATION: 600000, MAX_BROWSER_BYTES: 15000000, MAX_BROWSER_PARTS: 32,
  browserDuration: draft => draft.parts.reduce((sum, part) => sum + part.duration, 0),
  browserBytes: draft => draft.parts.reduce((sum, part) => sum + part.blob.size, 0),
  loadBrowserDraft: async owner => driver.saved?.owner === owner ? driver.saved : undefined,
  saveBrowserDraft: async draft => {
    driver.events.push('save');
    if (driver.failSave) throw new Error('Penyimpanan gagal; rekaman belum aman ditutup.');
    if (driver.holdSave) await driver.holdSave;
    driver.saved = draft;
  },
  deleteBrowserDraft: async () => { throw Error('Back tidak boleh menghapus rekaman'); },
};
class ApiError extends Error {}
const imports = {
  react: React, 'react/jsx-runtime': require('react/jsx-runtime'), 'react-native': native,
  'expo-router': {
    useFocusEffect: callback => React.useEffect(callback, [callback]),
    router: {
      back() { throw Error('Tidak ada riwayat browser'); },
      replace(route) { driver.events.push('navigate:' + (typeof route === 'string' ? route : route.pathname)); },
      push() { throw Error('Navigasi hasil tidak diharapkan'); },
    },
  },
  '@expo/vector-icons': { Ionicons: () => null }, './analysis-waiting': { default: () => null },
  '@/services/api': { ApiError, formatCurhatFailure: message => message },
  '@/services/session': { getAccessToken: async () => 'test-token', clearSession: async () => {} },
  '@/services/drafts': {
    draftOwner: async () => 'user-a', readDraft: () => null,
    writeDraft() { throw Error('Pengiriman tidak diharapkan'); },
    removeDraft() { throw Error('Back tidak boleh menghapus draft'); },
  },
  '@/services/browserAudioUpload': { sendBrowserAudio() { throw Error('API tidak boleh dipanggil'); } },
  '@/services/browserRecording': browser,
};
const screen = process.env.AUDIO_SCREEN_PATH || path.join(__dirname, '../src/components/curhat-audio-browser.tsx');
const compiled = ts.transpileModule(fs.readFileSync(screen, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const moduleValue = { exports: {} };
vm.runInNewContext(compiled, {
  module: moduleValue, exports: moduleValue.exports, window: dom.window, document: dom.window.document,
  setInterval, clearInterval, setTimeout, clearTimeout, console, URL, Blob, Error,
  require(name) { if (name in imports) return imports[name]; throw Error(name); },
});
const Screen = moduleValue.exports.default;
let root, host;
const button = label => host.querySelector(`button[aria-label="${label}"]`);
const settle = () => new Promise(resolve => setImmediate(resolve));
async function mount(duration = 61000, saved) {
  driver = { events: [], saved: saved || { owner: 'user-a', id: 'draft-a', updatedAt: 1,
    parts: duration ? [{ blob: new Blob(['recorded-audio']), duration }] : [] } };
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(Screen)); await settle(); });
  driver.events = [];
}
async function unmount() {
  if (root) { await act(async () => root.unmount()); root = null; }
  host?.remove();
}
async function click(label) {
  await act(async () => { button(label).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); await settle(); });
}

(async () => {
  let checks = 0;
  try {
    await mount();
    assert.match(host.querySelector('[role="alert"]').textContent, /minimal 3 menit sebelum dapat dikirim/);
    assert.equal(button('Kirim Rekaman').disabled, true); checks++;
    assert.match(host.textContent, /● 01:01/);
    assert.doesNotMatch(host.textContent, /00:00 \/ 01:01/); checks++;
    assert.equal(button('Kembali').disabled, false); checks++;
    const original = driver.current.draft;
    await click('Kembali');
    assert.deepEqual(driver.events, ['pause', 'flush', 'save', 'navigate:/home']);
    assert.equal(driver.saved, original);
    assert.equal(await driver.saved.parts[0].blob.text(), 'recorded-audio'); checks++;
    const saved = driver.saved;
    await unmount(); await mount(0, saved);
    assert.match(host.querySelector('[role="alert"]').textContent, /minimal 3 menit/);
    assert.equal(driver.current.draft.id, saved.id); checks++;
    await unmount(); await mount(180000);
    assert.equal(host.querySelector('[role="alert"]'), null);
    assert.equal(button('Kirim Rekaman').disabled, false); checks++;
    await unmount(); await mount();
    await act(async () => { driver.current.phase = 'recording'; driver.current.changed(); });
    assert.equal(host.querySelector('[role="alert"]'), null);
    await click('Jeda');
    assert.equal(button('Kembali').disabled, false);
    assert.match(host.querySelector('[role="alert"]').textContent, /minimal 3 menit/); checks++;
    await click('Lanjut');
    assert.equal(host.querySelector('[role="alert"]'), null);
    await click('Jeda');
    assert.match(host.querySelector('[role="alert"]').textContent, /minimal 3 menit/); checks++;
    await unmount(); await mount();
    let finishSave;
    driver.holdSave = new Promise(resolve => { finishSave = resolve; });
    await click('Kembali');
    assert.equal(driver.events.some(event => event.startsWith('navigate:')), false);
    assert.equal(button('Kembali').disabled, true); checks++;
    await act(async () => { finishSave(); await settle(); });
    assert.equal(driver.events.at(-1), 'navigate:/home'); checks++;
    await unmount(); await mount();
    driver.failSave = true;
    await click('Kembali');
    assert.equal(driver.events.some(event => event.startsWith('navigate:')), false);
    assert.match(host.querySelector('[role="alert"]').textContent, /Penyimpanan gagal/);
    assert.equal(button('Kembali').disabled, false);
    assert.equal(driver.saved.parts.length, 1); checks++;
    await unmount(); await mount(0);
    assert.equal(host.querySelector('[role="alert"]'), null);
    await click('Batal');
    assert.equal(driver.events.at(-1), 'navigate:/home'); checks++;
    console.log(`${checks} browser audio UI checks passed: minimum-duration notice, paused Back to Home, save-before-leave, storage failure, and single timer.`);
  } finally {
    await unmount(); dom.window.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
