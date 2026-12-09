"""Jenis kegagalan layanan harus tetap jelas tanpa membocorkan isi respons AI."""
from unittest.mock import patch
from django.db import DatabaseError
from django.test import SimpleTestCase
from google.genai import errors
from httpx import ConnectError, ReadTimeout
from . import services
from .analysis_errors import usage_limit_code
from .views import tangani_error_curhat


class ServiceFailureTests(SimpleTestCase):
    def setUp(self):
        self.enterContext(patch('api.views.logger.exception'))

    def test_upstream_rate_limit_and_busy_have_distinct_safe_codes(self):
        for upstream, code in [(429, 'AI_USAGE_LIMIT'), (503, 'AI_BUSY')]:
            with self.subTest(upstream=upstream):
                error = services.AnalysisUnavailableError(upstream)
                response = tangani_error_curhat(error, 'teks')
                self.assertEqual(response.status_code, 503)
                self.assertEqual(response.data['code'], code)
                self.assertFalse(response.data['success'])

    def test_retry_does_not_erase_last_upstream_status(self):
        for upstream, cls in [(429, errors.ClientError), (503, errors.ServerError)]:
            with self.subTest(upstream=upstream), patch('api.services.client') as gemini:
                gemini.models.generate_content.side_effect = cls(upstream, {'error': {'message': 'PRIVATE_API_DETAIL'}})
                with self.assertRaises(services.AnalysisUnavailableError) as caught:
                    services.generate_with_retry('PRIVATE_STORY')
                self.assertEqual(caught.exception.upstream_status, upstream)
                self.assertNotIn('PRIVATE', str(caught.exception))
                self.assertEqual(gemini.models.generate_content.call_count, 2)

    def quota_error(self, *quota_ids):
        return errors.ClientError(429, {'error': {
            'message': 'PRIVATE_API_DETAIL', 'status': 'RESOURCE_EXHAUSTED',
            'details': [{'@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                         'violations': [{'quotaId': value} for value in quota_ids]}],
        }})

    def test_quota_and_short_window_limits_are_distinct(self):
        cases = [
            (['GenerateRequestsPerDayPerProjectPerModel-FreeTier'], 'AI_DAILY_QUOTA'),
            (['GenerateRequestsPerMinutePerProjectPerModel-FreeTier'], 'AI_RATE_LIMIT'),
            (['GenerateContentInputTokensPerModelPerMinute-FreeTier'], 'AI_RATE_LIMIT'),
            (['GenerateRequestsPerSecondPerProject'], 'AI_RATE_LIMIT'),
            (['UnknownLimit'], 'AI_USAGE_LIMIT'),
            (['GenerateRequestsPerMinute', 'GenerateRequestsPerDay'], 'AI_DAILY_QUOTA'),
        ]
        for ids, code in cases:
            with self.subTest(ids=ids):
                response = tangani_error_curhat(self.quota_error(*ids), 'audio')
                self.assertEqual(response.data['code'], code)
                self.assertEqual(response.status_code, 503)
                self.assertNotIn('PRIVATE', str(response.data))

    def test_explicit_machine_reasons_are_supported(self):
        for reason, code in [
            ('quota_exceeded', 'AI_QUOTA_EXCEEDED'),
            ('RATE_LIMIT_EXCEEDED', 'AI_RATE_LIMIT'),
            ('too_many_requests', 'AI_RATE_LIMIT'),
            ('RESOURCE_EXHAUSTED', 'AI_USAGE_LIMIT'),
        ]:
            with self.subTest(reason=reason):
                error = errors.ClientError(429, {'error': {'status': reason}})
                self.assertEqual(tangani_error_curhat(error, 'teks').data['code'], code)
                error = errors.ClientError(429, {'error': {'details': [{
                    '@type': 'type.googleapis.com/google.rpc.ErrorInfo', 'reason': reason,
                }]}})
                self.assertEqual(usage_limit_code(error), code)

    def test_ambiguous_or_malformed_metadata_does_not_invent_limit_type(self):
        bodies = [None, [], 'quota_exceeded', {}, {'error': None},
                  {'error': {'details': None}},
                  {'error': {'details': [None, 'quota_exceeded', {
                      '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                      'violations': [None, {'quotaId': 10}],
                  }]}},
                  {'error': {'message': 'quota_exceeded GenerateRequestsPerDay',
                             'details': [{'@type': 'type.googleapis.com/google.rpc.RetryInfo',
                                          'retryDelay': '20s'}]}}]
        for body in bodies:
            with self.subTest(body=body):
                self.assertEqual(usage_limit_code(errors.ClientError(429, body)), 'AI_USAGE_LIMIT')

    def test_final_model_reason_survives_fallback_without_exposing_payload(self):
        with patch('api.services.client') as gemini:
            gemini.models.generate_content.side_effect = [
                self.quota_error('GenerateRequestsPerDay'),
                self.quota_error('GenerateRequestsPerMinute'),
            ]
            with self.assertRaises(services.AnalysisUnavailableError) as caught:
                services.generate_with_retry('PRIVATE_STORY')
            response = tangani_error_curhat(caught.exception, 'teks')
            self.assertEqual(response.data['code'], 'AI_RATE_LIMIT')
            self.assertNotIn('PRIVATE', str(caught.exception.__dict__))
            self.assertNotIn('PRIVATE', str(response.data))
            self.assertEqual(gemini.models.generate_content.call_count, 2)

    def test_daily_limit_survives_fallback_and_busy_does_not_become_quota(self):
        for final_error, code in [
            (self.quota_error('GenerateRequestsPerDay'), 'AI_DAILY_QUOTA'),
            (errors.ServerError(503, {'error': {'status': 'quota_exceeded'}}), 'AI_BUSY'),
        ]:
            with self.subTest(code=code), patch('api.services.client') as gemini:
                gemini.models.generate_content.side_effect = [self.quota_error('GenerateRequestsPerMinute'), final_error]
                with self.assertRaises(services.AnalysisUnavailableError) as caught:
                    services.generate_with_retry('PRIVATE_STORY')
                self.assertEqual(tangani_error_curhat(caught.exception, 'teks').data['code'], code)

    def test_limit_log_contains_safe_reason_without_provider_payload(self):
        with patch('api.services.client') as gemini, self.assertLogs('api.services') as logs:
            gemini.models.generate_content.side_effect = self.quota_error('GenerateRequestsPerDay')
            with self.assertRaises(services.AnalysisUnavailableError):
                services.generate_with_retry('PRIVATE_STORY')
        self.assertTrue(all('reason=AI_DAILY_QUOTA' in line for line in logs.output))
        self.assertNotIn('PRIVATE', ' '.join(logs.output))

    def test_other_known_failures_have_distinct_codes(self):
        cases = [
            (ReadTimeout('PRIVATE'), 'AI_TIMEOUT', 504),
            (ConnectError('PRIVATE'), 'AI_CONNECTION', 503),
            (DatabaseError('PRIVATE'), 'SAVE_FAILED', 503),
            (ValueError('PRIVATE'), 'AI_INVALID_RESPONSE', 502),
            (RuntimeError('GEMINI_API_KEY PRIVATE'), 'AI_CONFIGURATION', 503),
            (Exception('PRIVATE'), 'SERVER_ERROR', 500),
        ]
        for error, code, http_status in cases:
            with self.subTest(code=code):
                response = tangani_error_curhat(error, 'audio')
                self.assertEqual(response.status_code, http_status)
                self.assertEqual(response.data['code'], code)
                self.assertNotIn('PRIVATE', str(response.data))

    def test_unclassified_failure_does_not_claim_quota_or_busy(self):
        response = tangani_error_curhat(RuntimeError('unknown'), 'teks')
        self.assertEqual(response.data['code'], 'SERVICE_UNAVAILABLE')
        self.assertIn('belum dapat dipastikan', response.data['message'])

    def test_ai_internal_error_is_not_reported_as_curhatin_server_error(self):
        error = errors.ServerError(500, {'error': {'message': 'PRIVATE'}})
        response = tangani_error_curhat(error, 'teks')
        self.assertEqual(response.data['code'], 'AI_UPSTREAM_ERROR')
        self.assertNotIn('PRIVATE', str(response.data))

    def test_misleading_unstructured_429_does_not_claim_rate_limit(self):
        response = tangani_error_curhat(RuntimeError('429 in unstructured message'), 'teks')
        self.assertEqual(response.data['code'], 'SERVICE_UNAVAILABLE')

    def test_access_configuration_error_is_not_reported_as_user_auth_error(self):
        response = tangani_error_curhat(errors.ClientError(403, {'error': {'message': 'PRIVATE'}}), 'teks')
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.data['code'], 'AI_CONFIGURATION')
        self.assertNotIn('PRIVATE', str(response.data))
