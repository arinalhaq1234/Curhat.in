import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import AnalysisWaiting from './analysis-waiting';
import { ApiError, formatCurhatFailure } from '@/services/api';
import { draftOwner, readDraft, writeDraft, removeDraft, prepareAnalysis, validAnalysis } from '@/services/drafts';
import { getAccessToken, clearSession } from '@/services/session';
import { sendBrowserAudio } from '@/services/browserAudioUpload';
import { BrowserRecording, BrowserDraft, browserBytes, browserDuration, loadBrowserDraft, saveBrowserDraft, deleteBrowserDraft, MAX_BROWSER_BYTES, MAX_BROWSER_DURATION, MAX_BROWSER_PARTS } from '@/services/browserRecording';

const clock = (value: number) => `${String(Math.floor(value / 60000)).padStart(2, '0')}:${String(Math.floor(value / 1000) % 60).padStart(2, '0')}`;
const blank = (owner: string): BrowserDraft => ({ owner, id: `browser-${Date.now()}-${Math.random().toString(36).slice(2)}`, parts: [], updatedAt: Date.now() });
const MIN_DURATION_MS = 180_000;

function Control({ icon, label, onPress, disabled, main = false }: {
  icon: keyof typeof Ionicons.glyphMap; label: string; onPress: () => void; disabled: boolean; main?: boolean;
}) {
  return <View style={styles.controlItem}>
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} disabled={disabled} style={[styles.control, main && styles.mainControl, disabled && styles.disabled]}>
      <Ionicons name={icon} size={28} color={main ? '#FFFFFF' : '#7D7987'} />
    </Pressable><Text style={styles.controlLabel}>{label}</Text>
  </View>;
}

export default function CurhatAudioBrowser() {
  const controller = useRef<BrowserRecording | null>(null);
  const player = useRef<HTMLAudioElement | null>(null);
  const urls = useRef<string[]>([]);
  const partIndex = useRef(0);
  const focused = useRef(false);
  const busyRef = useRef(false);
  const [view, setView] = useState({ recording: false, hasAudio: false, duration: 0, size: 0, parts: 0 });
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [waitingLong, setWaitingLong] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const refresh = useCallback((current: BrowserRecording) => {
    setView({ recording: current.phase === 'recording', hasAudio: !!current.draft.parts.length,
      duration: current.duration, size: browserBytes(current.draft), parts: current.draft.parts.length });
  }, []);

  const stopPlayer = useCallback(() => {
    player.current?.pause();
    player.current = null;
    urls.current.forEach(uri => URL.revokeObjectURL(uri));
    urls.current = [];
    setPlaying(false);
    setPosition(0);
  }, []);

  useFocusEffect(useCallback(() => {
    let active = true;
    focused.current = true;
    setReady(false);
    setError('');
    setPlaying(false);
    setPosition(0);
    void (async () => {
      let owner: string;
      try { owner = await draftOwner(); }
      catch {
        if (active) router.replace({ pathname: '/login', params: { notice: 'Silakan masuk untuk membuka rekaman akunmu.' } });
        return;
      }
      try {
        const saved = await loadBrowserDraft(owner);
        if (!active) return;
        const draft = saved ?? blank(owner);
        // Periksa izin tulis sebelum mulai; jangan menjanjikan draft tersimpan jika storage ditolak.
        await saveBrowserDraft(draft);
        if (!active) return;
        const current = new BrowserRecording(draft,
          () => { if (active) refresh(current); },
          message => { if (active) setError(message); });
        controller.current = current;
        refresh(current);
        const old = readDraft(owner, 'audio');
        setRetry(old?.uri === draft.id && !!old.baseline);
        if (!saved && old?.uri) {
          setError('Draft rekaman web lama hanya menyimpan alamat sementara, sehingga tidak dapat dipulihkan setelah halaman dimuat ulang. Silakan rekam ulang. Rekaman baru akan disimpan di browser ini.');
        }
        setReady(true);
      } catch (caught) {
        if (active) setError(caught instanceof Error ? caught.message : 'Penyimpanan rekaman browser belum dapat dibuka.');
      }
    })();
    const hide = () => { if (document.visibilityState === 'hidden') void controller.current?.pause(); };
    const leave = () => { void controller.current?.pause(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', leave);
    return () => {
      active = false;
      focused.current = false;
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', leave);
      controller.current?.dispose();
      controller.current = null;
      stopPlayer();
    };
  }, [stopPlayer, refresh]));

  useEffect(() => {
    const timer = setInterval(() => {
      const current = controller.current;
      if (current?.phase === 'recording') {
        refresh(current);
        if (current.duration >= MAX_BROWSER_DURATION - 500) void current.pause();
      }
    }, 200);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (!submitting) return;
    const timer = setTimeout(() => setWaitingLong(true), 120000);
    return () => clearTimeout(timer);
  }, [submitting]);

  const run = async (action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (caught) { if (focused.current) setError(caught instanceof Error ? caught.message : 'Rekaman belum dapat diproses.'); }
    finally { busyRef.current = false; if (focused.current) setBusy(false); }
  };

  const goHome = () => run(async () => {
    stopPlayer();
    const current = controller.current;
    if (current) {
      await current.pause();
      await current.flush();
      if (current.draft.parts.length) await saveBrowserDraft(current.draft);
    }
    if (focused.current) router.replace('/home');
  });

  const record = () => run(async () => {
    stopPlayer();
    const current = controller.current;
    if (!current || !ready) throw new Error('Penyimpanan rekaman belum siap.');
    if (current.phase === 'recording') await current.pause();
    else {
      const token = await getAccessToken();
      if (!token || await draftOwner() !== current.draft.owner) throw new Error('Akun telah berubah. Buka kembali cerita dari Home.');
      await current.start();
      setRetry(false);
    }
  });

  const playback = () => run(async () => {
    const current = controller.current;
    if (!current?.draft.parts.length) return;
    if (playing) { player.current?.pause(); setPlaying(false); return; }
    if (!player.current) {
      urls.current = current.draft.parts.map(part => URL.createObjectURL(part.blob));
      const audio = new Audio(urls.current[0]);
      player.current = audio;
      partIndex.current = 0;
      audio.ontimeupdate = () => {
        const prefix = current.draft.parts.slice(0, partIndex.current).reduce((total, part) => total + part.duration, 0);
        if (focused.current) setPosition(prefix + audio.currentTime * 1000);
      };
      audio.onended = () => {
        const next = partIndex.current + 1;
        if (next < urls.current.length) {
          partIndex.current = next;
          audio.src = urls.current[next];
          void audio.play().catch(() => { setPlaying(false); setError('Pemutaran belum dapat dilanjutkan. Tekan Putar untuk mencoba lagi.'); });
        } else { setPlaying(false); setPosition(browserDuration(current.draft)); }
      };
      audio.onerror = () => { setPlaying(false); setError('Bagian rekaman belum dapat diputar. Draft tetap tersimpan; coba kirim untuk penyiapan audio oleh server.'); };
    }
    const audio = player.current;
    if (audio.ended) { partIndex.current = 0; audio.src = urls.current[0]; }
    await audio.play();
    setPlaying(true);
  });

  const reset = () => run(async () => {
    setDeleteOpen(false);
    const current = controller.current;
    if (!current) return;
    await current.pause();
    await current.flush();
    await deleteBrowserDraft(current.draft.owner);
    removeDraft(current.draft.owner, 'audio');
    stopPlayer();
    current.draft = blank(current.draft.owner);
    current.phase = 'idle';
    setRetry(false);
    refresh(current);
  });

  const submit = () => run(async () => {
    const current = controller.current;
    if (!current || current.phase === 'recording') throw new Error('Tekan Jeda atau Stop terlebih dahulu sebelum mengirim.');
    if (browserDuration(current.draft) < MIN_DURATION_MS) throw new Error('Rekaman minimal 3 menit. Tekan Lanjut untuk meneruskan ceritamu.');
    if (browserDuration(current.draft) > MAX_BROWSER_DURATION) throw new Error('Durasi rekaman melebihi 10 menit. Silakan rekam ulang.');
    if (browserBytes(current.draft) > MAX_BROWSER_BYTES) throw new Error('Ukuran total rekaman melebihi 15 MB. Silakan rekam ulang.');
    await current.flush();
    await saveBrowserDraft(current.draft);
    const token = await getAccessToken();
    if (!token || await draftOwner() !== current.draft.owner) {
      router.replace({ pathname: '/login', params: { notice: 'Silakan masuk kembali. Rekamanmu tetap tersimpan di browser ini.' } });
      return;
    }
    stopPlayer();
    setWaitingLong(false);
    setSubmitting(true);
    let stage: 'history' | 'upload' = 'history';
    try {
      const owner = current.draft.owner;
      const previous = readDraft(owner, 'audio');
      // ID draft berubah hanya saat rekam ulang. Sambungan baru membatalkan baseline lama.
      writeDraft(owner, { kind: 'audio', uri: current.draft.id, duration: browserDuration(current.draft),
        baseline: retry && previous?.uri === current.draft.id ? previous.baseline : undefined,
        uploadName: `curhat-${current.draft.id}.m4a` });
      const recovered = await prepareAnalysis(owner, 'audio', token);
      if (!focused.current || await draftOwner() !== owner) return;
      stage = 'upload';
      setRetry(true);
      const response = recovered ? { data: recovered } : await sendBrowserAudio(current.draft, token, `curhat-${current.draft.id}.m4a`);
      const result = response?.data ?? response;
      if (!validAnalysis(result)) throw new ApiError('Hasil analisis belum lengkap.', 502, 'AI_INVALID_RESPONSE');
      if (!focused.current || controller.current !== current || await draftOwner() !== owner) return;
      await deleteBrowserDraft(owner);
      removeDraft(owner, 'audio');
      router.push({ pathname: '/hasil', params: Object.fromEntries(['teks', 'emosi', 'ringkasan_cerita', 'akar_masalah', 'rekomendasi', 'waktu'].map(key => [key, String(result[key] ?? '')])) });
    } catch (caught: any) {
      if (!focused.current) return;
      if (caught?.status === 401) {
        await clearSession();
        router.replace({ pathname: '/login', params: { notice: 'Sesi berakhir. Rekamanmu tetap tersimpan di browser ini.' } });
      } else if (stage === 'history') {
        setError(`Riwayat belum dapat diperiksa. Rekaman belum dikirim ulang untuk menghindari cerita ganda. Rekamanmu tetap tersimpan. ${caught?.message || 'Periksa koneksi lalu coba lagi.'}`);
      } else if (caught?.status === 400 || caught?.code === 'AUDIO_PREPARATION_FAILED') {
        setError(caught.message);
      } else setError(formatCurhatFailure(caught?.message || '', caught?.status, true, caught?.code));
    } finally { if (focused.current) setSubmitting(false); }
  });

  const { recording, hasAudio, duration, size } = view;
  const canContinue = ready && !recording && duration < MAX_BROWSER_DURATION && size < MAX_BROWSER_BYTES && view.parts < MAX_BROWSER_PARTS;
  const valid = hasAudio && !recording && duration >= MIN_DURATION_MS && duration <= MAX_BROWSER_DURATION && size <= MAX_BROWSER_BYTES;
  const minimumNotice = ready && hasAudio && !recording && duration < MIN_DURATION_MS
    ? 'Rekaman minimal 3 menit sebelum dapat dikirim. Tekan Lanjut untuk meneruskan rekaman.' : '';
  const notice = error || minimumNotice;
  const status = !ready ? 'Menyiapkan penyimpanan rekaman' : recording ? 'Sedang merekam' : hasAudio ? duration < MIN_DURATION_MS ? 'Rekaman dijeda' : 'Rekaman siap dikirim' : 'Siap mendengarkan ceritamu';
  return <ScrollView style={styles.screen} contentContainerStyle={styles.container}>
    <View style={styles.header}><Pressable accessibilityRole="button" accessibilityLabel="Kembali" disabled={busy || recording} onPress={() => void goHome()}><Ionicons name="chevron-back" size={25} color="#3F384A" /></Pressable><Text style={styles.title}>Curhat Suara</Text><View style={{ width: 25 }} /></View>
    <View style={styles.guide}><Ionicons name="mic-outline" size={22} color="#9B73BB" /><Text style={styles.guideText}>Ceritakan pengalaman atau perasaanmu sendiri dengan suara yang jelas. Pilih tempat tenang, hindari keramaian, musik, dan suara latar.</Text></View>
    <View style={styles.recorder}><Text style={styles.timer}>● {clock(playing ? position : duration)}</Text><Text style={styles.status}>{status}</Text>
      <View style={styles.wave} accessibilityLabel={recording ? 'Perekaman sedang berlangsung' : 'Rekaman dijeda'}>{Array.from({ length: 31 }, (_, index) => <View key={index} style={[styles.bar, { height: recording ? 12 : 5 }]} />)}</View>
      <Text style={styles.hint}>Minimal 03:00 · Maksimal 10:00 · 15 MB</Text>
      <View style={styles.controls}>
        <Control icon="close" label="Batal" onPress={() => hasAudio || recording ? setDeleteOpen(true) : void goHome()} disabled={busy || !ready} />
        <Control icon={recording ? 'stop' : hasAudio ? playing ? 'pause' : 'play' : 'mic'} label={recording ? 'Stop' : hasAudio ? playing ? 'Jeda Putar' : 'Putar' : 'Mulai'} onPress={() => void (hasAudio && !recording ? playback() : record())} disabled={busy || !ready} main />
        <Control icon={recording ? 'pause' : 'play'} label={recording ? 'Jeda' : 'Lanjut'} onPress={() => void record()} disabled={busy || (!recording && (!hasAudio || !canContinue))} />
      </View>
      {hasAudio && <View style={styles.preview}><Text style={styles.hint}>Ukuran rekaman: {(size / 1000000).toFixed(2)} MB / 15 MB</Text></View>}
    </View>
    <View style={styles.actions}>
      {!!notice && <View style={styles.error} accessibilityRole="alert" accessibilityLiveRegion="polite"><Ionicons name="alert-circle-outline" size={18} color="#B45363" /><Text style={styles.errorText}>{notice}</Text></View>}
      {deleteOpen && <View style={styles.confirm} accessibilityRole="alert"><Text style={styles.title}>Hapus rekaman ini?</Text><Text style={styles.status}>Rekaman yang dihapus perlu dibuat ulang.</Text><View style={styles.confirmButtons}><Pressable style={styles.secondary} onPress={() => setDeleteOpen(false)}><Text style={styles.secondaryText}>Simpan Rekaman</Text></Pressable><Pressable style={styles.secondary} onPress={() => void reset()}><Text style={styles.secondaryText}>Hapus Rekaman</Text></Pressable></View></View>}
      {submitting ? <View style={styles.confirm}>{waitingLong ? <AnalysisWaiting audio /> : <><ActivityIndicator color="#8D72C3" /><Text style={styles.status}>Sedang menyiapkan dan menganalisis rekamanmu.</Text><Text style={styles.hint}>Rekaman tetap tersimpan di browser ini.</Text></>}</View> : <>
        <Pressable accessibilityRole="button" accessibilityLabel={retry ? 'Coba Analisis Lagi' : 'Kirim Rekaman'} style={[styles.primary, (!valid || busy) && styles.disabled]} disabled={!valid || busy} onPress={() => void submit()}><Text style={styles.primaryText}>{retry ? 'Coba Analisis Lagi' : 'Kirim Rekaman'}</Text></Pressable>
        <Pressable accessibilityRole="button" style={[styles.secondary, (!hasAudio || busy) && styles.disabled]} disabled={!hasAudio || busy} onPress={() => setDeleteOpen(true)}><Text style={styles.secondaryText}>Rekam Ulang</Text></Pressable>
        {busy && <ActivityIndicator color="#8D72C3" />}
      </>}
      <Text style={styles.hint}>Saat meninggalkan tab, rekaman dijeda. Buka kembali untuk melanjutkan bagian yang sudah tersimpan. Hindari menutup paksa browser sebelum proses simpan selesai.</Text>
    </View>
  </ScrollView>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#FBF9FD' }, container: { padding: 24, paddingBottom: 40 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 28 }, title: { fontSize: 19, fontWeight: '700', color: '#3F384A' },
  guide: { flexDirection: 'row', gap: 12, padding: 18, borderRadius: 22, borderWidth: 1, borderColor: '#EADDF3', backgroundColor: '#F3ECF8' }, guideText: { flex: 1, color: '#8B8096', fontSize: 14, lineHeight: 23 },
  recorder: { alignItems: 'center', paddingTop: 48 }, timer: { color: '#C7507A', fontWeight: '700', fontSize: 36 }, status: { color: '#938A9D', fontSize: 14, lineHeight: 22, textAlign: 'center', marginTop: 10 },
  wave: { height: 170, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', width: '100%', marginVertical: 28 }, bar: { width: 4, borderRadius: 2, backgroundColor: '#D6A0E1' },
  hint: { fontSize: 12, lineHeight: 20, color: '#A299AD', textAlign: 'center', marginTop: 10 }, controls: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 42, marginTop: 32 }, controlItem: { alignItems: 'center', gap: 10 }, control: { width: 58, height: 58, borderRadius: 29, backgroundColor: '#F0ECF5', alignItems: 'center', justifyContent: 'center' }, mainControl: { width: 70, height: 70, borderRadius: 35, backgroundColor: '#F64D87' }, controlLabel: { color: '#73677F', fontSize: 13 },
  preview: { marginTop: 24 }, actions: { marginTop: 32, gap: 14 }, error: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, borderRadius: 18, padding: 18, backgroundColor: '#FFF0F2' }, errorText: { flex: 1, fontSize: 14, lineHeight: 23, color: '#B45363' },
  primary: { minHeight: 56, justifyContent: 'center', alignItems: 'center', borderRadius: 18, padding: 16, backgroundColor: '#9275C8' }, primaryText: { color: 'white', fontWeight: '700', fontSize: 16 }, secondary: { minHeight: 52, justifyContent: 'center', alignItems: 'center', borderRadius: 18, borderColor: '#DBCCE8', borderWidth: 1, padding: 14, backgroundColor: 'white' }, secondaryText: { color: '#9275B5', fontSize: 15, fontWeight: '700' }, disabled: { opacity: 0.45 },
  confirm: { padding: 24, borderRadius: 20, backgroundColor: 'white', alignItems: 'center', gap: 12 }, confirmButtons: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, justifyContent: 'center' },
});
