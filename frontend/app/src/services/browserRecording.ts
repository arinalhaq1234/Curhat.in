// Hanya dipakai layar web. Blob audio disimpan di IndexedDB, bukan blob URL.
import { notifyDraftChange } from './browserDraftEvents';

export type BrowserPart = { blob: Blob; duration: number };
export type BrowserDraft = { owner: string; id: string; parts: BrowserPart[]; updatedAt: number };
export const MAX_BROWSER_DURATION = 600_000;
export const MAX_BROWSER_BYTES = 15_000_000;
export const MAX_BROWSER_PARTS = 32;

async function database(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') throw new Error('Penyimpanan rekaman browser tidak tersedia. Aktifkan penyimpanan situs lalu coba lagi.');
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('curhat-audio', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts', { keyPath: 'owner' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('Penyimpanan rekaman browser tidak dapat dibuka. Periksa izin penyimpanan situs.'));
    request.onblocked = () => reject(new Error('Penyimpanan rekaman sedang dipakai tab lain. Tutup tab Curhat.in lain lalu coba lagi.'));
  });
}

async function stored<T>(owner: string, mode: IDBTransactionMode, value?: BrowserDraft | null): Promise<T> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('drafts', mode), store = tx.objectStore('drafts');
    const request = value === undefined ? store.get(owner) : value === null ? store.delete(owner) : store.put(value);
    let result: T;
    request.onsuccess = () => { result = request.result; };
    tx.oncomplete = () => {
      db.close();
      if (mode === 'readwrite') notifyDraftChange(owner);
      resolve(result);
    };
    const failed = () => { db.close(); reject(new Error('Rekaman belum dapat disimpan di browser. Periksa ruang penyimpanan; biarkan halaman ini terbuka.')); };
    tx.onerror = failed;
    tx.onabort = failed;
  });
}

export const loadBrowserDraft = (owner: string) => stored<BrowserDraft | undefined>(owner, 'readonly');
export const saveBrowserDraft = (draft: BrowserDraft) => stored<void>(draft.owner, 'readwrite', draft);
export const deleteBrowserDraft = (owner: string) => stored<void>(owner, 'readwrite', null);
export const browserDuration = (draft: BrowserDraft) => draft.parts.reduce((sum, part) => sum + part.duration, 0);
export const browserBytes = (draft: BrowserDraft) => draft.parts.reduce((sum, part) => sum + part.blob.size, 0);

export class BrowserRecording {
  draft: BrowserDraft;
  recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private prefix: BrowserPart[] = [];
  private queue = Promise.resolve();
  private closing: Promise<void> | null = null;
  private alive = true;
  phase: 'idle' | 'recording' | 'paused' = 'idle';

  constructor(draft: BrowserDraft, private changed: () => void, private failed: (message: string) => void) {
    this.draft = draft;
    if (draft.parts.length) this.phase = 'paused';
  }

  private publish() { if (this.alive) this.changed(); }
  private report(message: string) { if (this.alive) this.failed(message); }

  private persist() {
    const snapshot = { ...this.draft, parts: [...this.draft.parts], updatedAt: Date.now() };
    this.queue = this.queue.then(() => saveBrowserDraft(snapshot)).catch(error => this.report(error.message));
  }

  get duration() {
    const prefixDuration = this.prefix.reduce((sum, part) => sum + part.duration, 0);
    return this.phase === 'recording' ? prefixDuration + Math.max(0, performance.now() - this.startedAt) : browserDuration(this.draft);
  }

  private capture() {
    const blob = new Blob(this.chunks, { type: this.recorder?.mimeType || this.chunks[0]?.type || 'audio/webm' });
    if (!blob.size) return;
    const duration = Math.max(0, performance.now() - this.startedAt);
    this.draft = { ...this.draft, parts: [...this.prefix, { blob, duration }], updatedAt: Date.now() };
    this.persist();
    this.publish();
  }

  async start() {
    if (this.phase === 'recording' || this.closing) return;
    if (browserDuration(this.draft) >= MAX_BROWSER_DURATION || browserBytes(this.draft) >= MAX_BROWSER_BYTES) throw new Error('Batas rekaman tercapai. Silakan kirim rekaman atau rekam ulang.');
    if (this.draft.parts.length >= MAX_BROWSER_PARTS) throw new Error('Batas 32 sambungan tercapai. Silakan kirim rekaman atau rekam ulang.');
    if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) throw new Error('Browser ini belum mendukung perekaman suara. Buka melalui HTTPS menggunakan browser yang mendukung mikrofon.');
    await saveBrowserDraft(this.draft);
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!this.alive) { stream.getTracks().forEach(track => track.stop()); return; }
      const mimeType = ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(type => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error('Format rekaman browser ini belum didukung. Gunakan Chrome, Edge, atau Safari terbaru.');
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 96_000 });
      this.stream = stream;
      this.recorder = recorder;
      this.prefix = [...this.draft.parts];
      this.chunks = [];
      recorder.ondataavailable = event => {
        if (event.data.size) { this.chunks.push(event.data); this.capture(); }
        if (this.duration >= MAX_BROWSER_DURATION || browserBytes(this.draft) >= MAX_BROWSER_BYTES) void this.pause();
      };
      recorder.onerror = () => { this.report('Perekaman dihentikan browser. Bagian yang sudah tersimpan dapat dilanjutkan.'); void this.pause(); };
      recorder.onstop = () => {
        // ondataavailable terakhir selalu mendahului stop.
        this.phase = this.draft.parts.length ? 'paused' : 'idle';
        this.stream?.getTracks().forEach(track => track.stop());
        this.stream = null;
        this.recorder = null;
        this.publish();
      };
      this.startedAt = performance.now();
      recorder.start(1000);
      this.draft = { ...this.draft, id: `browser-${Date.now()}-${Math.random().toString(36).slice(2)}` };
      this.phase = 'recording';
      this.persist();
      this.publish();
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') throw new Error('Izin mikrofon ditolak. Izinkan mikrofon untuk situs ini melalui pengaturan browser.');
      if (name === 'NotFoundError') throw new Error('Mikrofon tidak ditemukan. Hubungkan atau aktifkan mikrofon terlebih dahulu.');
      throw error;
    }
  }

  async pause() {
    if (this.closing) return this.closing;
    const recorder = this.recorder;
    if (!recorder || recorder.state === 'inactive') { await this.queue; return; }
    this.closing = new Promise<void>(resolve => {
      recorder.addEventListener('stop', () => { void this.queue.then(resolve); }, { once: true });
      recorder.stop();
    });
    try { await this.closing; } finally { this.closing = null; }
  }

  async flush() { await this.queue; }
  dispose() {
    this.alive = false;
    void this.pause();
  }
}
