"""Konversi format browser dan sambungan audio sungguhan, tanpa memanggil AI."""
from io import BytesIO
import subprocess
import array
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, SimpleTestCase
from imageio_ffmpeg import get_ffmpeg_exe
from mutagen.mp4 import MP4
from rest_framework.test import APIClient

from .browser_audio import siapkan_audio_browser
from .models import RiwayatCurhat
from .services import InputCurhatError
from .tests import hasil_contoh


def webm(duration=0.3, frequency=440):
    return subprocess.run([get_ffmpeg_exe(), '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', f'sine=frequency={frequency}:sample_rate=48000:duration={duration}', '-c:a', 'libopus', '-b:a', '32k', '-f', 'webm', 'pipe:1'], capture_output=True, check=True, timeout=20).stdout


def upload(data, name='part.webm', mime='audio/webm;codecs=opus'):
    return SimpleUploadedFile(name, data, content_type=mime)


class BrowserAudioConversionTests(SimpleTestCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.first = webm(0.6)
        cls.second = webm(0.8, 660)

    def test_real_webm_parts_become_one_aac_m4a_in_order(self):
        result = siapkan_audio_browser([upload(self.first), upload(self.second)], 'draft-1.m4a')
        data = result.read()
        parsed = MP4(BytesIO(data))
        pcm = subprocess.run([get_ffmpeg_exe(), '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-f', 's16le', '-ar', '44100', '-ac', '1', 'pipe:1'], input=data, capture_output=True, check=True, timeout=10).stdout
        samples = array.array('h', pcm)
        def frequency(values):
            return sum(values[index - 1] < 0 <= values[index] for index in range(1, len(values))) * 44100 / len(values)
        self.assertAlmostEqual(frequency(samples[4410:17640]), 440, delta=10)
        self.assertAlmostEqual(frequency(samples[-17640:-4410]), 660, delta=10)
        self.assertTrue(parsed.info.codec.startswith('mp4a'))
        self.assertAlmostEqual(parsed.info.length, 1.4, delta=0.1)
        self.assertEqual(result.name, 'draft-1.m4a')
        self.assertEqual(result.content_type, 'audio/mp4')

    def test_unsupported_type_and_forged_container_are_rejected(self):
        for data, name, mime in [(b'not audio', 'part.webm', 'audio/webm'), (self.first, 'part.m4a', 'audio/mp4'), (self.first, 'part.webm', 'video/webm')]:
            with self.subTest(name=name, mime=mime), self.assertRaises(InputCurhatError):
                siapkan_audio_browser([upload(data, name, mime)], 'recording.m4a')

    def test_total_size_and_number_of_parts_are_checked_before_conversion(self):
        with patch('api.browser_audio.subprocess.run') as run:
            with self.assertRaises(InputCurhatError):
                siapkan_audio_browser([upload(self.first)] * 33, 'recording.m4a')
            large = upload(b'x')
            large.size = 15_000_001
            with self.assertRaises(InputCurhatError):
                siapkan_audio_browser([large], 'recording.m4a')
            run.assert_not_called()

    def test_converter_is_bounded_and_disallows_network_protocols(self):
        with patch('api.browser_audio.subprocess.run', side_effect=subprocess.TimeoutExpired('ffmpeg', 45)) as run:
            with self.assertRaises(RuntimeError):
                siapkan_audio_browser([upload(self.first)], 'recording.m4a')
            args, kwargs = run.call_args
            self.assertEqual(kwargs['timeout'], 45)
            self.assertIn('file,pipe', args[0])
            self.assertNotIn('http', args[0])


class BrowserAudioEndpointTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.user = get_user_model().objects.create_user(username='browser-user', password='valid-test-password')

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.first = webm(91)
        cls.second = webm(91, 660)

    def setUp(self):
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    @patch('api.views.analisis_audio')
    def test_browser_parts_are_analyzed_and_saved_as_one_m4a(self, analyze):
        analyze.return_value = hasil_contoh(audio=True)
        response = self.client.post('/api/curhat/audio/', {'browser_recording': '1', 'recording_name': 'curhat-browser-123.m4a', 'audio': [upload(self.first), upload(self.second)]}, format='multipart')
        self.assertEqual(response.status_code, 201, response.data)
        item = RiwayatCurhat.objects.get()
        self.assertEqual(item.audio_name, 'curhat-browser-123.m4a')
        self.assertAlmostEqual(MP4(BytesIO(item.audio_file)).info.length, 182, delta=0.15)
        self.assertEqual(analyze.call_args.kwargs['mime_type'], 'audio/m4a')

    @patch('api.views.analisis_audio')
    def test_short_browser_recording_is_not_sent_to_ai(self, analyze):
        response = self.client.post('/api/curhat/audio/', {'browser_recording': '1', 'audio': upload(self.first)}, format='multipart')
        self.assertEqual(response.status_code, 400)
        self.assertIn('3 menit', response.data['message'])
        analyze.assert_not_called()
        self.assertFalse(RiwayatCurhat.objects.exists())

    @patch('api.views.analisis_audio')
    def test_webm_without_browser_flag_does_not_change_native_contract(self, analyze):
        response = self.client.post('/api/curhat/audio/', {'audio': upload(self.first)}, format='multipart')
        self.assertEqual(response.status_code, 400)
        analyze.assert_not_called()

    @patch('api.browser_audio.siapkan_audio_browser')
    def test_authentication_still_required(self, convert):
        self.client.force_authenticate(None)
        response = self.client.post('/api/curhat/audio/', {'browser_recording': '1', 'audio': upload(self.first)}, format='multipart')
        self.assertEqual(response.status_code, 401)
        convert.assert_not_called()

    @patch('api.browser_audio.siapkan_audio_browser', side_effect=RuntimeError('private conversion failure'))
    def test_conversion_failure_has_specific_safe_message(self, convert):
        response = self.client.post('/api/curhat/audio/', {'browser_recording': '1', 'audio': upload(self.first)}, format='multipart')
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.data['code'], 'AUDIO_PREPARATION_FAILED')
        self.assertNotIn('private', response.data['message'])
        self.assertNotIn('AI', response.data['message'])
