"""Uji ekspor web dengan Chromium + mikrofon simulasi. Membutuhkan Python Playwright.

Jalankan server ekspor pada BROWSER_TEST_URL (default localhost:8765), lalu skrip ini.
Seluruh API pada browser pengujian dimock; tidak mengirim suara ke Gemini/produksi.
"""
import base64
import json
import os
from playwright.sync_api import sync_playwright

base = os.environ.get('BROWSER_TEST_URL', 'http://127.0.0.1:8765')
token = 'test.' + base64.urlsafe_b64encode(json.dumps({'user_id': 101}).encode()).decode().rstrip('=') + '.test'
errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH', '/usr/bin/chromium'), headless=True,
        args=['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'])
    context = browser.new_context(permissions=['microphone'])
    context.add_init_script('if (!sessionStorage.getItem("access_token")) sessionStorage.setItem("access_token", ' + json.dumps(token) + ');')
    page = context.new_page()
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('console', lambda message: errors.append(message.text) if 'expo-file-system is not supported' in message.text else None)
    submissions = []
    def api(route):
        request = route.request
        if '/api/curhat/history/' in request.url:
            route.fulfill(json={'success': True, 'data': {'results': [], 'next': None}})
        elif '/api/curhat/audio/' in request.url:
            submissions.append(request.post_data_buffer)
            route.fulfill(status=503, json={'success': False, 'code': 'AI_BUSY', 'message': 'Layanan AI sedang sibuk.'})
        else:
            route.fulfill(status=200, json={'success': True, 'data': {}})
    page.route('**/api/**', api)
    page.goto(base + '/curhat-audio')
    page.get_by_text('Siap mendengarkan ceritamu', exact=True).wait_for()
    assert not page.get_by_text('Rekaman belum dapat dimuat. Silakan masuk kembali.', exact=True).count()
    print('PASS: static hydration and empty browser draft without FileSystem warnings')
    page.get_by_role('button', name='Mulai', exact=True).click()
    page.get_by_text('Sedang merekam', exact=True).wait_for()
    page.wait_for_timeout(1400)
    page.get_by_role('button', name='Jeda', exact=True).click()
    page.get_by_text('Rekaman tersimpan. Lanjutkan hingga minimal 3 menit.', exact=True).wait_for()
    assert page.get_by_role('button', name='Lanjut', exact=True).is_enabled()
    assert page.get_by_role('button', name='Kirim Rekaman', exact=True).is_disabled()
    page.reload()
    page.get_by_text('Rekaman tersimpan. Lanjutkan hingga minimal 3 menit.', exact=True).wait_for()
    assert page.get_by_role('button', name='Lanjut', exact=True).is_enabled()
    print('PASS: actual recording, pause, under-minimum blocking, and IndexedDB reload recovery')
    page.get_by_role('button', name='Lanjut', exact=True).click()
    page.get_by_text('Sedang merekam', exact=True).wait_for()
    page.wait_for_timeout(1300)
    page.get_by_role('button', name='Stop', exact=True).click()
    page.get_by_text('Rekaman tersimpan. Lanjutkan hingga minimal 3 menit.', exact=True).wait_for()
    parts = page.evaluate('''async () => {
      const db = await new Promise((resolve, reject) => {const r=indexedDB.open('curhat-audio',1);r.onsuccess=()=>resolve(r.result);r.onerror=reject});
      const value=await new Promise(resolve=>{const r=db.transaction('drafts').objectStore('drafts').get('101');r.onsuccess=()=>resolve(r.result)});
      db.close(); return value.parts.map(part=>({size:part.blob.size,duration:part.duration,type:part.blob.type}));
    }''')
    assert len(parts) == 2 and all(part['size'] > 0 for part in parts), parts
    page.get_by_role('button', name='Putar', exact=True).click()
    page.wait_for_timeout(400)
    assert page.get_by_role('button', name='Jeda Putar', exact=True).is_enabled()
    print('PASS: continuing restored recording preserves both blobs and supports playback')
    page.reload()
    page.get_by_text('Rekaman tersimpan. Lanjutkan hingga minimal 3 menit.', exact=True).wait_for()
    # Hanya metadata pengujian yang dipercepat; server asli tetap memeriksa durasi isi audio.
    page.evaluate('''async () => {
      const db=await new Promise(resolve=>{const r=indexedDB.open('curhat-audio',1);r.onsuccess=()=>resolve(r.result)});
      const value=await new Promise(resolve=>{const r=db.transaction('drafts').objectStore('drafts').get('101');r.onsuccess=()=>resolve(r.result)});
      value.parts[0].duration=181000;
      await new Promise(resolve=>{const tx=db.transaction('drafts','readwrite');tx.objectStore('drafts').put(value);tx.oncomplete=resolve});db.close();
    }''')
    page.reload()
    page.get_by_text('Rekaman siap dikirim', exact=True).wait_for()
    page.get_by_role('button', name='Kirim Rekaman', exact=True).click()
    page.get_by_text('Layanan AI sedang sibuk atau sementara tidak tersedia.', exact=False).wait_for()
    assert len(submissions) == 1 and submissions[0].count(b'name="audio"') == 2
    assert b'name="browser_recording"' in submissions[0]
    assert page.get_by_role('button', name='Coba Analisis Lagi', exact=True).is_enabled()
    print('PASS: multipart contains both recording segments; AI busy keeps draft and retry')
    # Akun berbeda tidak boleh melihat draft akun pertama.
    other='test.'+base64.urlsafe_b64encode(json.dumps({'user_id':202}).encode()).decode().rstrip('=')+'.test'
    page.evaluate('(token)=>sessionStorage.setItem("access_token",token)', other)
    page.reload()
    page.get_by_text('Siap mendengarkan ceritamu', exact=True).wait_for()
    assert page.get_by_role('button', name='Mulai', exact=True).is_enabled()
    assert page.get_by_role('button', name='Lanjut', exact=True).is_disabled()
    print('PASS: audio draft remains isolated by logged-in account')
    assert not errors, errors
    print('PASS: no React hydration exceptions or Expo FileSystem web warnings')
    context.close()
    browser.close()
