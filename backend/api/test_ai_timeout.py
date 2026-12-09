"""Batas tunggu dan perpindahan model diuji tanpa kuota/API key sungguhan."""
from types import SimpleNamespace
from unittest.mock import patch

from django.test import SimpleTestCase
from google import genai
from google.genai import errors, types
import httpx

from . import services
from .views import tangani_error_curhat


class AITimeoutTests(SimpleTestCase):
    def setUp(self):
        self.enterContext(patch('api.views.logger.exception'))
        self.enterContext(patch.dict('os.environ', {'GEMINI_MODELS': 'primary,backup'}))

    def test_local_timeout_switches_to_backup_with_forty_five_seconds_each(self):
        with patch('api.services.client') as client:
            client.models.generate_content.side_effect = [httpx.ReadTimeout('PRIVATE'), SimpleNamespace(text='ok')]
            self.assertEqual(services.generate_with_retry('PRIVATE').text, 'ok')
            calls = client.models.generate_content.call_args_list
            self.assertEqual([call.kwargs['model'] for call in calls], ['primary', 'backup'])
            self.assertEqual([call.kwargs['config'].http_options.timeout for call in calls], [45000, 45000])
            self.assertTrue(all(call.kwargs['config'].http_options.retry_options.attempts == 1 for call in calls))

    def test_provider_timeout_statuses_switch_to_backup(self):
        for status in [408, 504]:
            with self.subTest(status=status), patch('api.services.client') as client:
                client.models.generate_content.side_effect = [errors.APIError(status, {}), SimpleNamespace(text='ok')]
                self.assertEqual(services.generate_with_retry('PRIVATE').text, 'ok')
                self.assertEqual(client.models.generate_content.call_count, 2)

    def test_busy_then_backup_read_timeout_returns_safe_ai_timeout(self):
        with patch('api.services.client') as client:
            client.models.generate_content.side_effect = [errors.ServerError(503, {}), httpx.ReadTimeout('PRIVATE')]
            with self.assertRaises(httpx.TimeoutException) as caught:
                services.generate_with_retry('PRIVATE')
            response = tangani_error_curhat(caught.exception, 'teks')
            self.assertEqual(response.status_code, 504)
            self.assertEqual(response.data['code'], 'AI_TIMEOUT')
            self.assertNotIn('PRIVATE', str(response.data))

    def test_two_local_timeouts_stop_after_two_attempts(self):
        with patch('api.services.client') as client:
            client.models.generate_content.side_effect = httpx.ReadTimeout('PRIVATE')
            with self.assertRaises(httpx.TimeoutException):
                services.generate_with_retry('PRIVATE', maksimal_percobaan=10)
            self.assertEqual(client.models.generate_content.call_count, 2)

    def test_single_attempt_does_not_start_backup_after_timeout(self):
        with patch('api.services.client') as client:
            client.models.generate_content.side_effect = httpx.ReadTimeout('PRIVATE')
            with self.assertRaises(httpx.TimeoutException):
                services.generate_with_retry('PRIVATE', maksimal_percobaan=1)
            self.assertEqual(client.models.generate_content.call_count, 1)

    def test_exhausted_budget_does_not_start_second_call(self):
        with patch('api.services.client') as client, patch('api.services.time.monotonic', side_effect=[0, 0, 91, 91]):
            client.models.generate_content.side_effect = errors.ServerError(503, {})
            with self.assertRaises(httpx.TimeoutException):
                services.generate_with_retry('PRIVATE')
            self.assertEqual(client.models.generate_content.call_count, 1)

    def test_timeout_then_429_preserves_last_model_limit_metadata(self):
        body = {'error': {'details': [{
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            'violations': [{'quotaId': 'GenerateRequestsPerDayPerProjectPerModel'}],
        }]}}
        with patch('api.services.client') as client:
            client.models.generate_content.side_effect = [httpx.ReadTimeout('PRIVATE'), errors.ClientError(429, body)]
            with self.assertRaises(services.AnalysisUnavailableError) as caught:
                services.generate_with_retry('PRIVATE')
            self.assertEqual(tangani_error_curhat(caught.exception, 'audio').data['code'], 'AI_DAILY_QUOTA')

    def test_sdk_receives_timeout_and_does_not_hide_extra_retries(self):
        calls = []

        def transport(request):
            calls.append(request)
            self.assertEqual(request.extensions['timeout']['read'], 45.0)
            self.assertEqual(request.headers['X-Server-Timeout'], '45')
            if len(calls) == 1:
                raise httpx.ReadTimeout('PRIVATE', request=request)
            return httpx.Response(200, json={'candidates': [{'content': {
                'role': 'model', 'parts': [{'text': 'ok'}],
            }}]})

        with httpx.Client(transport=httpx.MockTransport(transport), trust_env=False) as http_client:
            client = genai.Client(api_key='test-only-key', http_options=types.HttpOptions(
                httpx_client=http_client, async_client_args={'trust_env': False},
            ))
            try:
                with patch('api.services.client', client):
                    self.assertEqual(services.generate_with_retry('PRIVATE').text, 'ok')
            finally:
                client.close()
        self.assertEqual(len(calls), 2)
        self.assertIn('primary', calls[0].url.path)
        self.assertIn('backup', calls[1].url.path)
