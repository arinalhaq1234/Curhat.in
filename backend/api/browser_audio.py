"""Normalisasi rekaman browser; endpoint APK tetap menerima M4A/AAC semula."""
from pathlib import Path
import subprocess
import tempfile

from django.core.files.uploadedfile import SimpleUploadedFile
from imageio_ffmpeg import get_ffmpeg_exe

from .services import InputCurhatError

MAX_BYTES = 15_000_000
MAX_PARTS = 32


def siapkan_audio_browser(uploads, name):
    if not uploads or len(uploads) > MAX_PARTS:
        raise InputCurhatError("Bagian rekaman tidak valid atau terlalu banyak. Maksimal 32 sambungan.")
    if sum(part.size for part in uploads) > MAX_BYTES:
        raise InputCurhatError("Ukuran total rekaman maksimal 15 MB.")
    with tempfile.TemporaryDirectory(prefix="curhat-browser-") as folder:
        inputs = []
        for index, upload in enumerate(uploads):
            mime = (upload.content_type or "").split(";")[0].strip().lower()
            data = upload.read()
            is_webm = mime == "audio/webm" and upload.name.lower().endswith(".webm") and data.startswith(b"\x1aE\xdf\xa3")
            is_mp4 = mime in ("audio/mp4", "audio/m4a", "audio/x-m4a") and upload.name.lower().endswith(".m4a") and data[4:8] == b"ftyp"
            if not data or not (is_webm or is_mp4):
                raise InputCurhatError("Bagian rekaman browser rusak atau formatnya tidak didukung. Rekam ulang bagian tersebut.")
            path = Path(folder, f"part-{index}.webm" if is_webm else f"part-{index}.m4a")
            path.write_bytes(data)
            inputs.extend(["-protocol_whitelist", "file,pipe", "-format_whitelist", "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2", "-i", str(path)])
        output = Path(folder, "recording.m4a")
        command = [get_ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-threads", "1", *inputs]
        if len(uploads) > 1:
            chain = "".join(f"[{index}:a:0]" for index in range(len(uploads)))
            command.extend(["-filter_complex_threads", "1", "-filter_complex", f"{chain}concat=n={len(uploads)}:v=0:a=1[out]", "-map", "[out]"])
        else:
            command.extend(["-map", "0:a:0"])
        # Satu detik ekstra memungkinkan validator mendeteksi pelampauan 10 menit.
        command.extend(["-vn", "-c:a", "aac", "-ar", "44100", "-ac", "1", "-b:a", "96k", "-t", "601", "-movflags", "+faststart", str(output)])
        try:
            result = subprocess.run(command, capture_output=True, timeout=45, check=False)
        except (subprocess.TimeoutExpired, OSError) as error:
            raise RuntimeError("Penyiapan rekaman browser belum berhasil. Silakan coba lagi.") from error
        if result.returncode or not output.exists() or output.stat().st_size == 0:
            raise InputCurhatError("Rekaman browser tidak dapat dibaca. Rekaman tetap tersimpan; coba putar kembali atau rekam ulang.")
        if output.stat().st_size > MAX_BYTES:
            raise InputCurhatError("Ukuran rekaman setelah disiapkan melebihi 15 MB.")
        safe_name = Path(str(name)).name
        if not safe_name.lower().endswith(".m4a"):
            safe_name = "curhat-browser.m4a"
        return SimpleUploadedFile(safe_name[:180], output.read_bytes(), content_type="audio/mp4")
