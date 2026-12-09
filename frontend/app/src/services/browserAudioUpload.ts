import { API_URL } from '@/constants/api';
import { ApiError } from './api';
import { clearReadCache } from './readCache';
import type { BrowserDraft } from './browserRecording';

export async function sendBrowserAudio(draft: BrowserDraft, token: string, name: string) {
  if (!API_URL) throw new Error('Alamat backend belum dikonfigurasi.');
  const form = new FormData();
  form.append('browser_recording', '1');
  form.append('recording_name', name);
  for (const [index, part] of draft.parts.entries()) {
    const ext = part.blob.type.split(';')[0] === 'audio/webm' ? 'webm' : 'm4a';
    form.append('audio', part.blob, `bagian-${index}.${ext}`);
  }
  const response = await fetch(`${API_URL}/api/curhat/audio/`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form,
  });
  let data: any;
  try { data = JSON.parse(await response.text()); }
  catch { throw new ApiError('Server memberikan respons yang belum dapat dibaca.', response.status || 502, response.ok ? 'AI_INVALID_RESPONSE' : undefined); }
  if (!response.ok || data?.success === false) {
    throw new ApiError(data?.message || data?.detail || 'Analisis rekaman belum berhasil.', response.status, data?.code);
  }
  clearReadCache();
  return data;
}
