import { File, Paths } from 'expo-file-system';

export type AudioSegment = { uri: string; duration: number };
const MAX_AUDIO_BYTES = 15_000_000;
const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000,
  22050, 16000, 12000, 11025, 8000, 7350];

// AAC ADTS dapat disambung pada batas frame, tanpa mengubah suara/codec.
// Potongan terakhir yang terputus saat proses aplikasi mati tidak ikut dikirim.
export function joinAacSegments(parts: Uint8Array[]) {
  const frames: Uint8Array[] = [];
  let config = '', sampleRate = 0, frameCount = 0, totalBytes = 0;
  for (const part of parts) {
    let offset = 0;
    while (offset < part.length) {
      if (offset + 7 > part.length) break;
      if (part[offset] !== 0xff || (part[offset + 1] & 0xf6) !== 0xf0) {
        throw new Error('Bagian rekaman AAC tidak valid. Rekaman asli tetap tersimpan.');
      }
      const headerSize = (part[offset + 1] & 1) ? 7 : 9;
      const size = ((part[offset + 3] & 3) << 11) | (part[offset + 4] << 3) | (part[offset + 5] >> 5);
      const index = (part[offset + 2] >> 2) & 15;
      const channels = ((part[offset + 2] & 1) << 2) | (part[offset + 3] >> 6);
      const profile = part[offset + 2] >> 6;
      const currentConfig = `${index}:${channels}:${profile}`;
      if (size <= headerSize || !SAMPLE_RATES[index] || channels < 1 || channels > 2 ||
          (part[offset + 6] & 3) !== 0 || (config && config !== currentConfig)) {
        throw new Error('Format bagian rekaman berbeda. Rekaman asli tetap tersimpan.');
      }
      if (offset + size > part.length) break;
      config = currentConfig;
      sampleRate = SAMPLE_RATES[index];
      frames.push(part.subarray(offset, offset + size));
      totalBytes += size;
      frameCount++;
      offset += size;
      if (totalBytes > MAX_AUDIO_BYTES) throw new Error('Total rekaman melebihi 15 MB. Rekaman asli tetap tersimpan.');
    }
  }
  if (!frameCount) throw new Error('Belum ada bagian rekaman lengkap yang dapat dipulihkan.');
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const frame of frames) { bytes.set(frame, offset); offset += frame.length; }
  return { bytes, duration: frameCount * 1024 * 1000 / sampleRate };
}

export async function combineSavedAudio(segments: AudioSegment[]) {
  if (!segments.length) throw new Error('Bagian rekaman tidak ditemukan.');
  const files = segments.map(segment => new File(segment.uri));
  if (files.some(file => !file.exists)) throw new Error('Salah satu bagian rekaman tidak ditemukan.');
  if (files.reduce((size, file) => size + file.size, 0) > MAX_AUDIO_BYTES) {
    throw new Error('Total rekaman melebihi 15 MB. Rekaman asli tetap tersimpan.');
  }
  if (segments.length === 1 && !/\.aac$/i.test(segments[0].uri)) {
    return { uri: segments[0].uri, duration: segments[0].duration, size: files[0].size };
  }
  if (segments.some(segment => !/\.aac$/i.test(segment.uri))) {
    throw new Error('Rekaman lama ini belum mendukung sambungan. Rekaman asli tetap dapat diputar.');
  }
  const parts = [];
  for (const file of files) parts.push(await file.bytes());
  const joined = joinAacSegments(parts);
  if (segments.length === 1 && joined.bytes.length === parts[0].length) {
    return { uri: segments[0].uri, duration: joined.duration, size: joined.bytes.length };
  }
  const output = new File(Paths.document, `curhat-sambungan-${Date.now()}-${Math.random().toString(36).slice(2)}.aac`);
  // Sumber tidak dihapus: draft lama tetap dapat dipulihkan jika penyimpanan gagal.
  output.write(joined.bytes);
  return { uri: output.uri, duration: joined.duration, size: joined.bytes.length };
}
