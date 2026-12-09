"""Ambil alasan publik dari metadata Gemini tanpa meneruskan respons privat."""

import re


def usage_limit_code(error):
    """429 saja tidak membuktikan apakah batas harian atau frekuensi tercapai."""
    payload = getattr(error, "details", None)
    if not isinstance(payload, dict):
        return "AI_USAGE_LIMIT"
    body = payload.get("error", payload)
    if not isinstance(body, dict):
        return "AI_USAGE_LIMIT"

    reasons = set()
    identifiers = []
    for field in ("code", "status", "type", "reason"):
        value = body.get(field)
        if isinstance(value, str):
            reasons.add(value.lower())

    details = body.get("details", [])
    if isinstance(details, list):
        for detail in details[:64]:
            if not isinstance(detail, dict):
                continue
            kind = detail.get("@type")
            if kind == "type.googleapis.com/google.rpc.ErrorInfo":
                reason = detail.get("reason")
                if isinstance(reason, str):
                    reasons.add(reason.lower())
            if kind != "type.googleapis.com/google.rpc.QuotaFailure":
                continue
            violations = detail.get("violations", [])
            if not isinstance(violations, list):
                continue
            for violation in violations[:64]:
                if isinstance(violation, dict):
                    for field in ("quotaId", "quotaMetric"):
                        value = violation.get(field)
                        if isinstance(value, str):
                            identifiers.append(re.sub(r"[^a-z]", "", value.lower()[:512]))

    # Batas harian lebih membatasi daripada batas per menit bila keduanya dilaporkan.
    if any("perday" in value for value in identifiers):
        return "AI_DAILY_QUOTA"
    if "quota_exceeded" in reasons:
        return "AI_QUOTA_EXCEEDED"
    if reasons & {"rate_limit_exceeded", "too_many_requests"} or any(
        "perminute" in value or "persecond" in value for value in identifiers
    ):
        return "AI_RATE_LIMIT"
    # Jangan menebak dari pesan bebas, RESOURCE_EXHAUSTED, atau RetryInfo saja.
    return "AI_USAGE_LIMIT"
