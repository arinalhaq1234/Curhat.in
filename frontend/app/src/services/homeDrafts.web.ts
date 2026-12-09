import { readDraft, type Draft } from './drafts';
import { browserDuration, loadBrowserDraft } from './browserRecording';
import { watchDraftChanges } from './browserDraftEvents';

export async function loadHomeDrafts(owner: string): Promise<{ drafts: Draft[]; error?: string }> {
  const drafts: Draft[] = [];
  let metadata: Draft | null = null;
  let error: string | undefined;
  try {
    const text = readDraft(owner, 'text');
    if (text?.text?.trim()) drafts.push(text);
    metadata = readDraft(owner, 'audio');
  } catch {
    error = 'Draft teks belum dapat dimuat. Periksa izin penyimpanan situs, lalu buka kembali halaman curhat.';
  }
  try {
    const audio = await loadBrowserDraft(owner);
    if (audio?.owner === owner && audio.parts.some(part => part.blob.size > 0)) {
      drafts.push({
        ...(metadata?.uri === audio.id ? metadata : {}),
        kind: 'audio', uri: audio.id, duration: browserDuration(audio), revision: audio.updatedAt,
      });
    }
  } catch {
    error = 'Draft rekaman belum dapat dimuat. Periksa izin penyimpanan situs, lalu buka kembali Curhat Suara.';
  }
  return { drafts, error };
}

export const watchHomeDrafts = watchDraftChanges;
