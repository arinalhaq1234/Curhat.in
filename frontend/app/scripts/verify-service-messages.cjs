// Uji jalur API -> kode backend -> pesan pengguna, tanpa layanan AI sungguhan.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const source = fs.readFileSync(path.join(__dirname, '../src/services/api.ts'), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
let response;
const moduleValue = { exports: {} };
vm.runInNewContext(compiled, {
  module: moduleValue, exports: moduleValue.exports,
  fetch: async () => response,
  require(name) {
    const imports = {
      '@/constants/api': { API_URL: 'https://example.invalid' },
      'expo-file-system': { File: class {} },
      'expo/fetch': { fetch: async () => response },
      './readCache': {},
    };
    if (!(name in imports)) throw Error(name);
    return imports[name];
  },
});
const { apiRequest, ApiError, formatCurhatFailure } = moduleValue.exports;
(async () => {
  let checks = 0;
  const cases = [
    ['AI_DAILY_QUOTA', /Kuota harian/, /Tunggu beberapa saat/],
    ['AI_QUOTA_EXCEEDED', /Kuota penggunaan/, /harian|Tunggu beberapa saat/],
    ['AI_RATE_LIMIT', /waktu singkat/, /kuota|harian/],
    ['AI_USAGE_LIMIT', /belum memberikan detail/, /Kuota harian/],
    ['AI_BUSY', /AI sedang sibuk/, /kuota|limit/],
    ['AI_TIMEOUT', /Layanan AI belum memberikan hasil/, /kuota|sibuk/],
    ['AI_CONNECTION', /Server Curhat.in belum dapat terhubung ke layanan AI/, /Periksa koneksi internet/],
  ];
  for (const [code, expected, forbidden] of cases) {
    response = { ok: false, status: 503, text: async () => JSON.stringify({ code, message: 'safe' }) };
    let error;
    try { await apiRequest('/api/curhat/text/'); } catch (e) { error = e; }
    assert(error instanceof ApiError);
    assert.equal(error.code, code);
    for (const audio of [false, true]) {
      const text = formatCurhatFailure(error.message, error.status, audio, error.code);
      assert.match(text, expected);
      assert.doesNotMatch(text, forbidden);
      assert.match(text, audio ? /Rekamanmu tetap tersimpan/ : /Ceritamu tetap tersimpan/);
    }
    checks++;
  }
  for (const status of [504, 524]) {
    response = { ok: false, status, text: async () => '<html>Gateway timeout PRIVATE</html>' };
    let error;
    try { await apiRequest('/api/curhat/text/'); } catch (e) { error = e; }
    const text = formatCurhatFailure(error.message, error.status, false, error.code);
    assert.match(text, /Server Curhat.in belum memberikan respons/);
    assert.match(text, /belum dapat dipastikan/);
    assert.doesNotMatch(text, /kuota|sibuk|PRIVATE|<html>/);
    checks++;
  }
  for (const message of ['Service unavailable', 'quota_exceeded PRIVATE', 'safe']) {
    const text = formatCurhatFailure(message, 503, false);
    assert.match(text, /belum dapat dipastikan/);
    assert.doesNotMatch(text, /kuota|sibuk|PRIVATE/);
    checks++;
  }
  const limited = formatCurhatFailure('Too many requests', 429, false);
  assert.match(limited, /Jenis batasnya belum dapat dipastikan/);
  assert.doesNotMatch(limited, /kuota|layanan AI/);
  checks++;
  console.log(`${checks} service message checks passed.`);
})().catch(error => { console.error(error); process.exitCode = 1; });
