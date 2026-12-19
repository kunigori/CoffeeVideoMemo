#!/usr/bin/env python3
"""
CoffeeVideoMemo — Cross-Platform Log-Mel Numerical Parity Verifier (Review 5 §8)

Pure Python stdlib (no numpy/tensorflow required) reference implementation of:
  - 16kHz mono Float32 PCM
  - 0.96s window (15360 samples, 15600 needed for 96 full 400-sample STFT frames)
  - 0.48s hop (7680 samples)
  - Periodic Hann window: 0.5 * (1 - cos(2 * pi * n / 400))  [matches tf.signal.hann_window(400, periodic=True)]
  - 512-point FFT -> power spectrum |X[k]|^2 (257 bins)
  - 64-bin HTK Mel filterbank (80Hz - 7600Hz, linear in Mel space, DC bin = 0)  [matches tf.signal.linear_to_mel_weight_matrix]
  - log(mel + 1e-6), output layout [window, 96, 64] row-major Float32

Compares Python reference directly against compiled Swift (`ios/CoffeeVideoMemo/MediaAnalysisCore.swift`)
on identical PCM, WAV, and MP4 test cases (silence, short audio, multi-tone+noise, long 65s,
stereo 44.1kHz, 48kHz, non-zero audio PTS offset), and audits Kotlin `MediaAnalysisModule.kt` contract parity.
"""

import cmath
import json
import math
import os
import random
import shutil
import struct
import subprocess
import sys
import tempfile
import wave
from pathlib import Path
from typing import Any, Dict, List, Tuple

SAMPLE_RATE = 16000
WINDOW_SAMPLES = 15360
HOP_SAMPLES = 7680
FRAME_LEN = 400
FRAME_STEP = 160
FFT_SIZE = 512
NUM_FRAMES = 96
NUM_MEL_BINS = 64
NEED_SAMPLES = (NUM_FRAMES - 1) * FRAME_STEP + FRAME_LEN  # 15600
LOWER_HZ = 80.0
UPPER_HZ = 7600.0
LOG_OFFSET = 1e-6


def hz_to_mel(hz: float) -> float:
    return 1127.0 * math.log(1.0 + hz / 700.0)


def build_mel_filterbank_tf_exact() -> List[List[float]]:
    low_mel = hz_to_mel(LOWER_HZ)
    high_mel = hz_to_mel(UPPER_HZ)
    mel_pts = [
        low_mel + (high_mel - low_mel) * i / (NUM_MEL_BINS + 1)
        for i in range(NUM_MEL_BINS + 2)
    ]
    num_spec_bins = FFT_SIZE // 2 + 1  # 257
    bin_step = (SAMPLE_RATE / 2.0) / (num_spec_bins - 1)

    bank: List[List[float]] = []
    for m in range(NUM_MEL_BINS):
        m_l, m_c, m_r = mel_pts[m], mel_pts[m + 1], mel_pts[m + 2]
        row = [0.0] * num_spec_bins
        for k in range(1, num_spec_bins):
            bin_mel = hz_to_mel(k * bin_step)
            lower_slope = (bin_mel - m_l) / (m_c - m_l) if m_c > m_l else 0.0
            upper_slope = (m_r - bin_mel) / (m_r - m_c) if m_r > m_c else 0.0
            row[k] = max(0.0, min(lower_slope, upper_slope))
        bank.append(row)
    return bank


def fft_radix2(x: List[complex]) -> List[complex]:
    n = len(x)
    a = list(x)
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            a[i], a[j] = a[j], a[i]
    length = 2
    while length <= n:
        angle = -2.0 * math.pi / length
        wlen = complex(math.cos(angle), math.sin(angle))
        half = length >> 1
        for i in range(0, n, length):
            w = 1.0 + 0.0j
            for k in range(half):
                u = a[i + k]
                v = a[i + k + half] * w
                a[i + k] = u + v
                a[i + k + half] = u - v
                w *= wlen
        length <<= 1
    return a


def compute_logmel_python_ref(samples: List[float]) -> Tuple[List[Dict[str, Any]], List[float]]:
    if len(samples) < FRAME_LEN:
        return [], []
    hann400 = [0.5 * (1.0 - math.cos(2.0 * math.pi * n / FRAME_LEN)) for n in range(FRAME_LEN)]
    mel_bank = build_mel_filterbank_tf_exact()
    # Precompute non-zero mel bin ranges for speed
    mel_sparse = [
        [(k, w) for k, w in enumerate(row) if w > 0.0]
        for row in mel_bank
    ]

    windows_meta: List[Dict[str, Any]] = []
    flat_values: List[float] = []
    pos = 0
    n_total = len(samples)
    while pos < n_total:
        end_idx = min(n_total, pos + NEED_SAMPLES)
        if end_idx - pos < FRAME_LEN:
            break
        chunk = samples[pos:end_idx]
        if len(chunk) < NEED_SAMPLES:
            chunk = chunk + [0.0] * (NEED_SAMPLES - len(chunk))
        start_ms = int(round(pos * 1000.0 / SAMPLE_RATE))
        end_ms = int(round(min(n_total, pos + WINDOW_SAMPLES) * 1000.0 / SAMPLE_RATE))

        patch = [math.log(LOG_OFFSET)] * (NUM_FRAMES * NUM_MEL_BINS)
        for f in range(NUM_FRAMES):
            base = f * FRAME_STEP
            if base + FRAME_LEN > len(chunk):
                break
            buf = [complex(chunk[base + i] * hann400[i], 0.0) if i < FRAME_LEN else 0.0j for i in range(FFT_SIZE)]
            spec = fft_radix2(buf)
            power = [spec[k].real * spec[k].real + spec[k].imag * spec[k].imag for k in range(FFT_SIZE // 2 + 1)]
            row_base = f * NUM_MEL_BINS
            for m in range(NUM_MEL_BINS):
                dot = 0.0
                for k, w in mel_sparse[m]:
                    dot += power[k] * w
                patch[row_base + m] = math.log(max(dot, 0.0) + LOG_OFFSET)

        windows_meta.append({"startMs": start_ms, "endMs": end_ms, "length": len(patch)})
        flat_values.extend(patch)
        if pos + NEED_SAMPLES >= n_total:
            break
        pos += HOP_SAMPLES

    return windows_meta, flat_values


def write_wav_pcm16(path: Path, samples: List[float], sample_rate: int, channels: int = 1) -> None:
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for s in samples:
            v = max(-32768, min(32767, int(round(s * 32767.0))))
            encoded = struct.pack("<h", v)
            for _ in range(channels):
                frames.extend(encoded)
        wf.writeframes(bytes(frames))


def compile_swift_cli(repo_root: Path, binary_path: Path) -> None:
    modcache = Path("/tmp/swift_modcache")
    modcache.mkdir(parents=True, exist_ok=True)
    cmd = [
        "swiftc",
        "-module-cache-path",
        str(modcache),
        str(repo_root / "ios/CoffeeVideoMemo/MediaAnalysisCore.swift"),
        str(repo_root / "scripts/verify_native_media_analysis.swift"),
        "-o",
        str(binary_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"swiftc compile failed:\n{res.stderr}")


def compare_float_arrays(py_vals: List[float], sw_vals: List[float]) -> Dict[str, Any]:
    if len(py_vals) != len(sw_vals):
        return {
            "lengthMatch": False,
            "pyLen": len(py_vals),
            "swLen": len(sw_vals),
            "maxAbsDiff": float("inf"),
            "meanAbsDiff": float("inf"),
        }
    if not py_vals:
        return {"lengthMatch": True, "count": 0, "maxAbsDiff": 0.0, "meanAbsDiff": 0.0}
    max_diff = 0.0
    sum_diff = 0.0
    for a, b in zip(py_vals, sw_vals):
        d = abs(a - b)
        if d > max_diff:
            max_diff = d
        sum_diff += d
    return {
        "lengthMatch": True,
        "count": len(py_vals),
        "maxAbsDiff": round(max_diff, 7),
        "meanAbsDiff": round(sum_diff / len(py_vals), 7),
    }


def audit_kotlin_contract(repo_root: Path) -> Dict[str, Any]:
    kt_path = repo_root / "android/app/src/main/java/com/coffeevideomemo/MediaAnalysisModule.kt"
    text = kt_path.read_text(encoding="utf-8")
    checks = {
        "periodic_hann_400": "cos(2.0 * PI * n / 400.0)" in text,
        "htk_mel_1127": "1127.0 * ln(1.0 + hz / 700.0)" in text,
        "mel_space_dc_zero": "if (k == 0)" in text and "(binMel - mL) / (mC - mL)" in text,
        "window_15600_hop_7680": "15360 + 240" in text and "7680" in text,
        "tail_zero_padding": "pending16k.size >= 400" in text,
        "first_audio_pts_offset": "firstAudioPtsMs" in text,
        "linear_resampler": "appendLinearResampled16k" in text,
        "log_offset_1e_6": "ln(max(dot, 0.0) + 1e-6)" in text,
        "wav_16khz_export": "val targetRate = 16000" in text,
    }
    return {"passed": all(checks.values()), "checks": checks}


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    tmp_dir = Path(tempfile.mkdtemp(prefix="cvm_logmel_parity_"))
    report: Dict[str, Any] = {"directPcmParity": {}, "mediaEdgeCases": {}, "kotlinContract": {}}
    all_ok = True

    try:
        swift_bin = tmp_dir / "verify_media_core"
        if sys.platform == "darwin" and shutil.which("swiftc"):
            compile_swift_cli(repo_root, swift_bin)

            rng = random.Random(42)
            pcm_cases = {
                "silence_1_5s": [0.0] * int(SAMPLE_RATE * 1.5),
                "short_0_5s_tail_pad": [
                    0.35 * math.sin(2.0 * math.pi * 880.0 * i / SAMPLE_RATE)
                    for i in range(int(SAMPLE_RATE * 0.5))
                ],
                "multitone_noise_2_4s": [
                    0.25 * math.sin(2.0 * math.pi * 440.0 * i / SAMPLE_RATE)
                    + 0.20 * math.sin(2.0 * math.pi * 1450.0 * i / SAMPLE_RATE)
                    + 0.15 * math.sin(2.0 * math.pi * 3800.0 * i / SAMPLE_RATE)
                    + 0.08 * (rng.random() * 2.0 - 1.0)
                    for i in range(int(SAMPLE_RATE * 2.4))
                ],
            }

            for name, samples in pcm_cases.items():
                pcm_path = tmp_dir / f"{name}.f32"
                out_bin = tmp_dir / f"{name}_swift.bin"
                pcm_path.write_bytes(struct.pack(f"<{len(samples)}f", *samples))

                py_meta, py_vals = compute_logmel_python_ref(samples)
                res = subprocess.run(
                    [str(swift_bin), "logmel-pcm", str(pcm_path), str(out_bin)],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                sw_json = json.loads(res.stdout)
                raw = out_bin.read_bytes()
                sw_vals = list(struct.unpack(f"<{len(raw) // 4}f", raw))
                diff = compare_float_arrays(py_vals, sw_vals)
                ts_match = [
                    (w["startMs"], w["endMs"]) for w in py_meta
                ] == [
                    (w["startMs"], w["endMs"]) for w in sw_json["windows"]
                ]
                passed = bool(
                    diff["lengthMatch"]
                    and ts_match
                    and diff["maxAbsDiff"] < 1e-3
                    and diff["meanAbsDiff"] < 1e-4
                )
                if not passed:
                    all_ok = False
                report["directPcmParity"][name] = {
                    "passed": passed,
                    "windows": len(py_meta),
                    "timestampsMatch": ts_match,
                    **diff,
                }

            # WAV / MP4 edge cases (stereo 44.1kHz, 48kHz, long 65s, non-zero audio PTS +1.5s)
            wav_44k_stereo = tmp_dir / "stereo_44100.wav"
            s44 = [
                0.3 * math.sin(2.0 * math.pi * 1000.0 * i / 44100.0)
                for i in range(44100 * 2)
            ]
            write_wav_pcm16(wav_44k_stereo, s44, 44100, channels=2)
            r44 = json.loads(
                subprocess.check_output(
                    [str(swift_bin), "logmel", str(wav_44k_stereo), "test_44k"], text=True
                )
            )
            ok44 = bool(r44["audioTrackPresent"] and r44["allFinite"] and r44["windowCount"] >= 3 and r44["patchLength"] == 6144)
            report["mediaEdgeCases"]["stereo_44100_wav"] = {"passed": ok44, **r44}
            if not ok44:
                all_ok = False

            wav_48k = tmp_dir / "mono_48000.wav"
            s48 = [
                0.3 * math.sin(2.0 * math.pi * 1500.0 * i / 48000.0)
                for i in range(48000 * 2)
            ]
            write_wav_pcm16(wav_48k, s48, 48000, channels=1)
            r48 = json.loads(
                subprocess.check_output(
                    [str(swift_bin), "logmel", str(wav_48k), "test_48k"], text=True
                )
            )
            ok48 = bool(r48["audioTrackPresent"] and r48["allFinite"] and r48["windowCount"] >= 3)
            report["mediaEdgeCases"]["mono_48000_wav"] = {"passed": ok48, **r48}
            if not ok48:
                all_ok = False

            if shutil.which("ffmpeg"):
                # 65s long audio streaming check
                long_mp4 = tmp_dir / "long_65s.mp4"
                subprocess.run(
                    [
                        "ffmpeg", "-y", "-loglevel", "error",
                        "-f", "lavfi", "-i", "color=c=black:s=320x180:r=10:d=65",
                        "-f", "lavfi", "-i", "sine=frequency=1100:sample_rate=48000:duration=65",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                        str(long_mp4),
                    ],
                    check=True,
                )
                rlong = json.loads(
                    subprocess.check_output(
                        [str(swift_bin), "logmel", str(long_mp4), "test_long_65s"], text=True
                    )
                )
                ok_long = bool(
                    rlong["audioTrackPresent"]
                    and rlong["allFinite"]
                    and rlong["windowCount"] >= 130
                    and rlong["lastWindowEndMs"] >= 64000
                )
                report["mediaEdgeCases"]["long_65s_mp4_streaming"] = {"passed": ok_long, **rlong}
                if not ok_long:
                    all_ok = False

                # Non-zero audio start PTS (+1.5s)
                offset_mp4 = tmp_dir / "audio_offset_1500ms.mp4"
                subprocess.run(
                    [
                        "ffmpeg", "-y", "-loglevel", "error",
                        "-f", "lavfi", "-i", "color=c=black:s=320x180:r=10:d=5",
                        "-itsoffset", "1.5",
                        "-f", "lavfi", "-i", "sine=frequency=1200:sample_rate=44100:duration=3",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                        str(offset_mp4),
                    ],
                    check=True,
                )
                roff_bin = tmp_dir / "offset_swift.bin"
                roff = json.loads(
                    subprocess.check_output(
                        [str(swift_bin), "logmel-dump", str(offset_mp4), "test_offset", str(roff_bin)],
                        text=True,
                    )
                )
                windows_off = roff.get("windows", [])
                active_wins = [w for w in windows_off if w["rmsDb"] > -30.0]
                first_active_start = active_wins[0]["startMs"] if active_wins else -1
                first_active_end = active_wins[0]["endMs"] if active_wins else -1
                # Audio starts at 1500ms: either PTS starts at ~1500ms or leading 0..1500ms is silent
                # so the first active window must end >= 1500ms and first window [0..960ms] must be silent (or start >= 1300ms)
                first_win_silent_or_delayed = (
                    roff["firstAudioPtsMs"] >= 1300
                    or (windows_off and windows_off[0]["rmsDb"] <= -48.0 and first_active_end >= 1500)
                )
                ok_off = bool(
                    roff["audioTrackPresent"]
                    and len(active_wins) >= 4
                    and first_win_silent_or_delayed
                )
                report["mediaEdgeCases"]["nonzero_audio_pts_1500ms"] = {
                    "passed": ok_off,
                    "firstAudioPtsMs": roff["firstAudioPtsMs"],
                    "firstWindowRmsDb": windows_off[0]["rmsDb"] if windows_off else None,
                    "firstActiveWindowStartMs": first_active_start,
                    "firstActiveWindowEndMs": first_active_end,
                    "activeWindowCount": len(active_wins),
                    "totalWindows": roff["windowCount"],
                }
                if not ok_off:
                    all_ok = False
        else:
            report["directPcmParity"]["skipped"] = "swiftc not available on this OS"

        kt_audit = audit_kotlin_contract(repo_root)
        report["kotlinContract"] = kt_audit
        if not kt_audit["passed"]:
            all_ok = False

        print(json.dumps({"allPassed": all_ok, **report}, ensure_ascii=False, indent=2))
        return 0 if all_ok else 2
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
