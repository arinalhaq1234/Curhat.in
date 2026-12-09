import logging
import math
from collections.abc import Mapping
from io import BytesIO

from django.contrib.auth import authenticate
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import DatabaseError, IntegrityError, transaction
from django.db.models import Q
from django.contrib.auth import get_user_model
from django.contrib.auth.validators import UnicodeUsernameValidator

from rest_framework import status
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import AllowAny, IsAuthenticated, IsAdminUser
from rest_framework.response import Response
from rest_framework_simplejwt.tokens import RefreshToken
from rest_framework.pagination import PageNumberPagination

from mutagen import MutagenError
from mutagen.mp4 import MP4
from google.genai.errors import APIError as GeminiAPIError
from httpx import RequestError, TimeoutException

from .models import GoogleIdentity, RiwayatCurhat
from .analysis_errors import usage_limit_code
from .serializers import (
    RegisterSerializer,
    RiwayatCurhatSerializer,
    RiwayatCurhatListSerializer,
)
from .services import AnalysisUnavailableError, InputCurhatError, analisis_audio, analisis_teks


logger = logging.getLogger(__name__)

# Batas upload sesuai kesepakatan BE-002.
MAX_AUDIO_SIZE = 15_000_000      # 15 MB (desimal)
MAX_AUDIO_DURATION = 10 * 60       # 10 menit (detik)

# Hanya menerima container M4A dengan codec AAC.
# Android/iOS dapat mengirim MIME yang berbeda untuk file .m4a.
AUDIO_PARSERS = {
    "audio/mp4": MP4,
    "audio/m4a": MP4,
    "audio/x-m4a": MP4,
}


def baca_durasi_audio(audio_bytes, mime_type):
    """Baca durasi audio sesungguhnya, bukan berdasarkan nama file."""
    try:
        audio = AUDIO_PARSERS[mime_type](BytesIO(audio_bytes))
        # MP4 tidak selalu berisi AAC (contohnya bisa ALAC).
        codec = str(getattr(audio.info, "codec", "")).lower()
        keterangan_codec = str(getattr(audio.info, "codec_description", "")).lower()
        if not codec.startswith("mp4a") or "aac" not in keterangan_codec:
            raise ValueError("Codec audio harus AAC.")
        durasi = float(audio.info.length)
    except (MutagenError, OSError, ValueError, AttributeError, TypeError, EOFError) as error:
        raise ValueError("File audio rusak atau tidak dapat dibaca.") from error

    if not math.isfinite(durasi) or durasi <= 0:
        raise ValueError("Durasi audio tidak valid.")

    return durasi


# =========================================================
# PENANGANAN ERROR CURHAT (BE-004)
# =========================================================

def tangani_error_curhat(error, jenis):
    """Catat detail teknis di server, kirim pesan aman ke pengguna."""
    if isinstance(error, InputCurhatError):
        return Response(
            {"success": False, "message": str(error)},
            status=status.HTTP_400_BAD_REQUEST,
        )

    logger.exception("Gagal memproses curhat %s", jenis)

    def failure(code, message, http_status):
        return Response(
            {"success": False, "code": code, "message": message}, status=http_status
        )

    upstream_status = (
        error.upstream_status if isinstance(error, AnalysisUnavailableError)
        else error.code if isinstance(error, GeminiAPIError) else None
    )
    if isinstance(error, TimeoutException) or upstream_status in (408, 504):
        return failure("AI_TIMEOUT", "Layanan AI belum memberikan hasil hingga batas waktu layanan tercapai. Silakan coba analisis lagi.", 504)
    if upstream_status == 429:
        code = error.public_code if isinstance(error, AnalysisUnavailableError) else usage_limit_code(error)
        messages = {
            "AI_DAILY_QUOTA": "Kuota harian layanan AI sudah tercapai. Silakan coba lagi setelah kuota tersedia kembali atau hubungi pengelola aplikasi.",
            "AI_QUOTA_EXCEEDED": "Kuota penggunaan layanan AI sudah tercapai. Silakan hubungi pengelola aplikasi jika kendala berlanjut.",
            "AI_RATE_LIMIT": "Batas permintaan atau jumlah data yang diproses layanan AI dalam waktu singkat sedang tercapai. Tunggu beberapa saat sebelum mencoba lagi.",
            "AI_USAGE_LIMIT": "Batas penggunaan layanan AI sedang tercapai. Penyedia belum memberikan detail apakah batas frekuensi permintaan atau kuota. Silakan coba lagi nanti atau hubungi pengelola aplikasi.",
        }
        if code not in messages:
            code = "AI_USAGE_LIMIT"
        return failure(code, messages[code], 503)
    if upstream_status == 503:
        return failure("AI_BUSY", "Layanan AI sedang sibuk atau sementara tidak tersedia. Silakan coba lagi nanti.", 503)
    if isinstance(error, RequestError):
        return failure("AI_CONNECTION", "Server Curhat.in belum dapat terhubung ke layanan AI. Silakan coba lagi nanti.", 503)
    if upstream_status in (400, 401, 403, 404):
        return failure("AI_CONFIGURATION", "Konfigurasi akses layanan AI di server perlu diperiksa oleh pengelola. Silakan hubungi pengelola aplikasi.", 503)
    if isinstance(error, GeminiAPIError):
        return failure("AI_UPSTREAM_ERROR", "Layanan AI mengalami kesalahan saat memproses analisis. Silakan coba lagi nanti.", 502)
    if isinstance(error, DatabaseError):
        return failure("SAVE_FAILED", "Hasil analisis belum dapat disimpan ke database. Silakan coba lagi nanti.", 503)
    if isinstance(error, ValueError):
        return failure("AI_INVALID_RESPONSE", "Hasil analisis AI tidak valid atau belum lengkap. Silakan coba analisis lagi.", 502)

    # Kompatibilitas dengan pesan internal lama; kode upstream diprioritaskan.
    pesan_error = str(error).lower()
    if "gemini_api_key" in pesan_error:
        return failure("AI_CONFIGURATION", "Konfigurasi akses layanan AI di server belum lengkap. Silakan hubungi pengelola aplikasi.", 503)
    if "batas penggunaan gemini" in pesan_error:
        return failure("AI_USAGE_LIMIT", "Batas penggunaan layanan AI sedang tercapai. Jenis batasnya belum dapat dipastikan. Silakan coba lagi nanti atau hubungi pengelola aplikasi.", 503)
    if isinstance(error, RuntimeError):
        return failure("SERVICE_UNAVAILABLE", "Layanan analisis sementara tidak tersedia. Penyebab pastinya belum dapat dipastikan oleh aplikasi. Silakan coba lagi nanti.", 503)
    return failure("SERVER_ERROR", "Server Curhat.in mengalami kesalahan saat memproses analisis. Silakan coba lagi atau hubungi pengelola jika berulang.", 500)


# =========================================================
# HEALTH CHECK
# =========================================================

@api_view(["GET"])
def health_check(request):
    return Response(
        {
            "status": "ok",
            "message": "Curhat.in backend is running"
        },
        status=status.HTTP_200_OK
    )


# =========================================================
# CURHAT TEKS
# =========================================================

@api_view(["POST"])
@permission_classes([IsAuthenticated])
def curhat_text(request):
    teks_curhat = request.data.get("teks", "")

    if not isinstance(teks_curhat, str) or not teks_curhat.strip():
        return Response(
            {
                "success": False,
                "message": "Teks curhat tidak boleh kosong."
            },
            status=status.HTTP_400_BAD_REQUEST
        )

    teks_curhat = teks_curhat.strip()

    try:
        hasil_ai = analisis_teks(teks_curhat)

        riwayat = RiwayatCurhat.objects.create(
            user=request.user,
            teks=teks_curhat,
            emosi=hasil_ai.get("emosi"),
            ringkasan_cerita=hasil_ai.get("ringkasan_cerita"),
            akar_masalah=hasil_ai.get("akar_masalah"),
            rekomendasi=hasil_ai.get("rekomendasi"),
        )

        serializer = RiwayatCurhatSerializer(riwayat)

        return Response(
            {
                "success": True,
                "message": "Curhatan berhasil dianalisis.",
                "data": serializer.data
            },
            status=status.HTTP_201_CREATED
        )

    except Exception as e:
        return tangani_error_curhat(e, "teks")


# =========================================================
# CURHAT AUDIO
# =========================================================

@api_view(["POST"])
@permission_classes([IsAuthenticated])
def curhat_audio(request):
    file_audio = request.FILES.get("audio")

    if not file_audio:
        return Response(
            {
                "success": False,
                "message": "File audio tidak boleh kosong."
            },
            status=status.HTTP_400_BAD_REQUEST
        )

    browser_mode = request.data.get("browser_recording") == "1"
    if browser_mode:
        from .browser_audio import siapkan_audio_browser
        try:
            file_audio = siapkan_audio_browser(
                request.FILES.getlist("audio"), request.data.get("recording_name", "curhat-browser.m4a")
            )
        except InputCurhatError as error:
            return Response({"success": False, "message": str(error)}, status=400)
        except RuntimeError:
            logger.exception("Penyiapan rekaman browser gagal")
            return Response({"success": False, "code": "AUDIO_PREPARATION_FAILED", "message": "Server belum berhasil menyiapkan rekaman browser untuk analisis. Rekamanmu tetap tersimpan. Silakan coba lagi nanti."}, status=503)
    elif len(request.FILES.getlist("audio")) > 1:
        return Response({"success": False, "message": "Pengiriman rekaman tidak valid."}, status=400)

    # Validasi ekstensi, MIME upload, lalu isi file sebenarnya di bawah.
    mime_type = (file_audio.content_type or "").split(";")[0].strip().lower()
    if not file_audio.name.lower().endswith(".m4a") or mime_type not in AUDIO_PARSERS:
        return Response(
            {
                "success": False,
                "message": "Format audio harus M4A dengan codec AAC.",
                "format_diterima": ["M4A"],
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    # Cek ukuran sebelum membaca isi audio dan sebelum mengirim ke Gemini.
    if file_audio.size == 0:
        return Response(
            {
                "success": False,
                "message": "File audio tidak boleh kosong.",
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    if file_audio.size > MAX_AUDIO_SIZE:
        return Response(
            {
                "success": False,
                "message": "Ukuran audio maksimal 15 MB.",
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    # Baca isi sekali, lalu validasi format asli dan durasinya.
    audio_bytes = file_audio.read()
    try:
        durasi_audio = baca_durasi_audio(
            audio_bytes, mime_type
        )
    except ValueError:
        return Response(
            {
                "success": False,
                "message": "File audio tidak valid. Gunakan M4A dengan codec AAC.",
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    if browser_mode and durasi_audio < 180:
        return Response({"success": False, "message": "Rekaman minimal 3 menit. Tekan Lanjut untuk meneruskan ceritamu."}, status=400)

    if durasi_audio > MAX_AUDIO_DURATION:
        return Response(
            {
                "success": False,
                "message": "Durasi audio maksimal 10 menit.",
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    try:
        hasil_ai = analisis_audio(
            audio_bytes=audio_bytes,
            # MIME baku yang didukung Gemini untuk M4A.
            mime_type="audio/m4a"
        )

        if hasil_ai.get("valid") is False:
            return Response(
                {
                    "success": False,
                    "message": hasil_ai.get(
                        "pesan",
                        "File yang diberikan bukan rekaman curhatan."
                    )
                },
                status=status.HTTP_400_BAD_REQUEST
            )

        riwayat = RiwayatCurhat.objects.create(
            user=request.user,
            teks=None,
            audio_file=audio_bytes,
            audio_name=file_audio.name,
            emosi=hasil_ai.get("emosi"),
            ringkasan_cerita=hasil_ai.get("ringkasan_cerita"),
            akar_masalah=hasil_ai.get("akar_masalah"),
            rekomendasi=hasil_ai.get("rekomendasi"),
        )

        serializer = RiwayatCurhatSerializer(riwayat)

        return Response(
            {
                "success": True,
                "message": "Audio berhasil dianalisis.",
                "data": serializer.data
            },
            status=status.HTTP_201_CREATED
        )

    except Exception as e:
        return tangani_error_curhat(e, "audio")


# =========================================================
# REGISTER
# =========================================================

@api_view(["POST"])
@permission_classes([AllowAny])
def register(request):
    serializer = RegisterSerializer(data=request.data)

    if serializer.is_valid():
        user = serializer.save()

        return Response(
            {
                "success": True,
                "message": "Registrasi berhasil.",
                "data": {
                    "id": user.id,
                    "username": user.username,
                    "email": user.email,
                }
            },
            status=status.HTTP_201_CREATED
        )

    return Response(
        {
            "success": False,
            "message": "Registrasi gagal.",
            "errors": serializer.errors
        },
        status=status.HTTP_400_BAD_REQUEST
    )


# =========================================================
# LOGIN
# =========================================================

@api_view(["POST"])
@permission_classes([AllowAny])
def login_user(request):
    username = request.data.get("username", "")
    password = request.data.get("password", "")

    if not username or not password:
        return Response(
            {
                "success": False,
                "message": "Username dan password wajib diisi."
            },
            status=status.HTTP_400_BAD_REQUEST
        )

    user = authenticate(
        username=username,
        password=password
    )

    if user is None:
        return Response(
            {
                "success": False,
                "message": "Username atau password salah."
            },
            status=status.HTTP_401_UNAUTHORIZED
        )

    refresh = RefreshToken.for_user(user)

    return Response(
        {
            "success": True,
            "message": "Login berhasil.",
            "data": {
                "access": str(refresh.access_token),
                "refresh": str(refresh),
                "user": {
                    "id": user.id,
                    "username": user.username,
                    "email": user.email,
                    "is_staff": user.is_staff,
                }
            }
        },
        status=status.HTTP_200_OK
    )


# =========================================================
# PROFILE
# =========================================================

@api_view(["GET"])
@permission_classes([IsAuthenticated])
def profile(request):
    user = request.user
    auth_provider = "google" if GoogleIdentity.objects.filter(user=user).exists() else "password"

    return Response(
        {
            "success": True,
            "message": "Profil berhasil diambil.",
            "data": {
                "id": user.id,
                "username": user.username,
                "email": user.email,
                "is_staff": user.is_staff,
                "is_superuser": user.is_superuser,
                "auth_provider": auth_provider,
            }
        },
        status=status.HTTP_200_OK
    )


# =========================================================
# EDIT PROFIL
# =========================================================

@api_view(["PATCH"])
@permission_classes([IsAuthenticated])
def update_profile(request):
    username = request.data.get("username") if isinstance(request.data, Mapping) else None
    if not isinstance(username, str) or not username.strip():
        return Response({"success": False, "message": "Nama pengguna wajib diisi."}, status=400)
    username = username.strip()
    if len(username) > 150:
        return Response({"success": False, "message": "Nama pengguna maksimal 150 karakter."}, status=400)
    try:
        UnicodeUsernameValidator()(username)
    except DjangoValidationError:
        return Response({"success": False, "message": "Gunakan huruf, angka, atau karakter @ . + - _ untuk nama pengguna."}, status=400)
    User = get_user_model()
    if User.objects.filter(username__iexact=username).exclude(pk=request.user.pk).exists():
        return Response({"success": False, "message": "Nama pengguna sudah digunakan."}, status=400)
    try:
        with transaction.atomic():
            request.user.username = username
            request.user.save(update_fields=["username"])
    except IntegrityError:
        return Response({"success": False, "message": "Nama pengguna sudah digunakan."}, status=400)
    except DatabaseError:
        return Response({"success": False, "message": "Profil belum dapat disimpan. Silakan coba lagi."}, status=503)
    return Response({"success": True, "message": "Profil berhasil diperbarui.",
                     "data": {"username": request.user.username, "email": request.user.email}})


# =========================================================
# UBAH KATA SANDI
# =========================================================

@api_view(["POST"])
@permission_classes([IsAuthenticated])
def change_password(request):
    if not isinstance(request.data, Mapping):
        return Response(
            {
                "success": False,
                "message": "Data permintaan harus berupa objek.",
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    password_lama = request.data.get("old_password")
    password_baru = request.data.get("new_password")

    if not isinstance(password_lama, str) or not password_lama:
        return Response(
            {
                "success": False,
                "message": "Kata sandi lama wajib diisi.",
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    if not isinstance(password_baru, str) or not password_baru:
        return Response(
            {
                "success": False,
                "message": "Kata sandi baru wajib diisi.",
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    if len(password_baru) > 20:
        return Response(
            {
                "success": False,
                "message": "Kata sandi baru maksimal 20 karakter.",
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    user = request.user
    if not user.check_password(password_lama):
        return Response(
            {
                "success": False,
                "message": "Kata sandi lama tidak sesuai.",
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    if user.check_password(password_baru):
        return Response(
            {
                "success": False,
                "message": "Kata sandi baru harus berbeda dari kata sandi lama.",
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    try:
        validate_password(password_baru, user=user)
    except DjangoValidationError as error:
        return Response(
            {
                "success": False,
                "message": "Kata sandi baru tidak memenuhi ketentuan.",
                "errors": {"new_password": error.messages},
            },
            status=status.HTTP_400_BAD_REQUEST,
        )

    user.set_password(password_baru)
    user.save(update_fields=["password"])

    return Response(
        {
            "success": True,
            "message": "Kata sandi berhasil diubah.",
        },
        status=status.HTTP_200_OK,
    )


# =========================================================
# LOGOUT
# =========================================================

@api_view(["POST"])
@permission_classes([IsAuthenticated])
def logout_user(request):
    refresh_token = request.data.get("refresh")

    if not refresh_token:
        return Response(
            {
                "success": False,
                "message": "Refresh token wajib dikirim."
            },
            status=status.HTTP_400_BAD_REQUEST
        )

    try:
        token = RefreshToken(refresh_token)
        token.blacklist()

        return Response(
            {
                "success": True,
                "message": "Logout berhasil."
            },
            status=status.HTTP_200_OK
        )

    except Exception:
        return Response(
            {
                "success": False,
                "message": "Refresh token tidak valid atau sudah tidak berlaku."
            },
            status=status.HTTP_400_BAD_REQUEST
        )


# =========================================================
# ADMIN CHECK
# =========================================================

@api_view(["GET"])
@permission_classes([IsAdminUser])
def admin_check(request):
    return Response(
        {
            "success": True,
            "message": "Akses admin berhasil.",
            "data": {
                "id": request.user.id,
                "username": request.user.username,
                "email": request.user.email,
                "is_staff": request.user.is_staff,
                "is_superuser": request.user.is_superuser,
            }
        },
        status=status.HTTP_200_OK
    )


# =========================================================
# PAGINATION DAFTAR RIWAYAT (BE-005)
# =========================================================

class RiwayatCurhatPagination(PageNumberPagination):
    page_size = 10
    page_size_query_param = "page_size"
    max_page_size = 50


# =========================================================
# API DAFTAR RIWAYAT CURHAT
# =========================================================

@api_view(["GET"])
@permission_classes([IsAuthenticated])
def curhat_history(request):

    jenis = request.query_params.get("jenis", "")
    if jenis not in ("", "teks", "audio"):
        return Response(
            {"success": False, "message": "Kategori riwayat tidak valid."},
            status=status.HTTP_400_BAD_REQUEST,
        )

    # Hanya mengambil curhat milik pengguna yang login.
    # Kolom audio_file tidak diambil agar respons lebih ringan.
    riwayat = (
        RiwayatCurhat.objects
        .filter(user=request.user)
        .only(
            "id",
            "user_id",
            "audio_name",
            "emosi",
            "ringkasan_cerita",
            "waktu",
        )
        .order_by("-waktu", "-id")
    )

    # Filter kategori sebelum pagination agar rekaman lama tetap ditemukan.
    # Kondisi ini mengikuti get_jenis() pada serializer daftar riwayat.
    tanpa_audio = Q(audio_name__isnull=True) | Q(audio_name="")
    if jenis == "audio":
        riwayat = riwayat.exclude(tanpa_audio)
    elif jenis == "teks":
        riwayat = riwayat.filter(tanpa_audio)

    # Membagi hasil menjadi beberapa halaman.
    paginator = RiwayatCurhatPagination()
    halaman = paginator.paginate_queryset(riwayat, request)

    # Mengubah hasil database menjadi JSON ringkas.
    serializer = RiwayatCurhatListSerializer(
        halaman,
        many=True
    )

    return Response(
        {
            "success": True,
            "message": "Daftar riwayat berhasil diambil.",
            "data": {
                "count": paginator.page.paginator.count,
                "next": paginator.get_next_link(),
                "previous": paginator.get_previous_link(),
                "results": serializer.data,
            },
        },
        status=status.HTTP_200_OK
    )


# =========================================================
# API DETAIL RIWAYAT CURHAT
# =========================================================

@api_view(["GET"])
@permission_classes([IsAuthenticated])
def curhat_history_detail(request, curhat_id):

    # Hanya mencari curhat milik pengguna yang sedang login.
    # Audio biner tidak diambil karena serializer detail
    # hanya mengembalikan data curhat dan hasil analisis.
    riwayat = (
        RiwayatCurhat.objects
        .filter(
            id=curhat_id,
            user=request.user
        )
        .defer("audio_file")
        .first()
    )

    # ID tidak ditemukan atau bukan milik pengguna.
    if riwayat is None:
        return Response(
            {
                "success": False,
                "message": "Riwayat curhat tidak ditemukan."
            },
            status=status.HTTP_404_NOT_FOUND
        )

    # Mengambil hasil yang sudah tersimpan di database.
    serializer = RiwayatCurhatSerializer(riwayat)

    return Response(
        {
            "success": True,
            "message": "Detail riwayat berhasil diambil.",
            "data": serializer.data
        },
        status=status.HTTP_200_OK
    )
