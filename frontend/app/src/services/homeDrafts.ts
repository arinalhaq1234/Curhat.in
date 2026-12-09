import { readDraft, type Draft } from './drafts';

// Perilaku penyimpanan APK dipertahankan; versi web membaca Blob secara asinkron.
export async function loadHomeDrafts(owner: string): Promise<{ drafts: Draft[]; error?: string }> {
  try {
    const drafts = [readDraft(owner, 'text'), readDraft(owner, 'audio')]
      .filter((draft): draft is Draft => !!draft && (draft.kind === 'audio' ? !!draft.uri : !!draft.text?.trim()));
    return { drafts };
  } catch {
    return { drafts: [], error: 'Draft belum dapat dimuat dari perangkat ini. Coba buka kembali halaman curhat.' };
  }
}

export function watchHomeDrafts(_owner: string, _refresh: () => void) {
  return () => {};
}
