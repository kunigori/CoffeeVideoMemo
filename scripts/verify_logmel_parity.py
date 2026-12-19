#!/usr/bin/env python3
"""
CoffeeVideoMemo — Cross-Platform Real Numerical Log-Mel Parity Verifier (Review 6 §4)

Executes the ACTUAL preprocessing code on identical Float32 PCM inputs across:
  1. Python Reference (exact TF-formula implementation, always runs)
  2. TensorFlow actual training function (`ml.train_coffee_models.compute_tf_logmel_windows_from_pcm`)
     — runs when TensorFlow is installed; explicitly marked SKIPPED otherwise
  3. Swift (`ios/CoffeeVideoMemo/MediaAnalysisCore.swift` compiled & executed via swiftc)
     — runs on macOS with swiftc; explicitly marked SKIPPED otherwise
  4. Kotlin (`android/app/src/main/java/com/coffeevideomemo/AudioLogMelExtractor.kt`
     compiled & executed via kotlinc + java — the exact same object used by MediaAnalysisModule.kt)
     — runs whenever kotlinc + java are available (PATH or Android Studio bundled JBR/kotlinc);
       explicitly marked SKIPPED otherwise

NEVER uses source-code string matching as proof of numerical parity.
Every executed platform pair compares EVERY float element and records:
  - lengthMatch, count, maxAbsDiff, meanAbsDiff, toleranceMax, toleranceMean, timestampsMatch
  - per-platform status: PASSED | FAILED | SKIPPED
"""

import argparse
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
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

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

TOLERANCE_MAX_ABS = 1e-3
TOLERANCE_MEAN_ABS = 1e-4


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


def compute_logmel_python_ref(
    samples: List[float], first_pts_ms: int = 0
) -> Tuple[List[Dict[str, Any]], List[float]]:
    if len(samples) < FRAME_LEN:
        return [], []
    hann400 = [
        0.5 * (1.0 - math.cos(2.0 * math.pi * n / FRAME_LEN))
        for n in range(FRAME_LEN)
    ]
    mel_bank = build_mel_filterbank_tf_exact()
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
        is_full = (n_total - pos) >= NEED_SAMPLES
        chunk = samples[pos:end_idx]
        if len(chunk) < NEED_SAMPLES:
            chunk = chunk + [0.0] * (NEED_SAMPLES - len(chunk))
        start_ms = first_pts_ms + int(round(pos * 1000.0 / SAMPLE_RATE))
        end_sample = pos + WINDOW_SAMPLES if is_full else n_total
        end_ms = first_pts_ms + int(round(end_sample * 1000.0 / SAMPLE_RATE))

        patch = [math.log(LOG_OFFSET)] * (NUM_FRAMES * NUM_MEL_BINS)
        for f in range(NUM_FRAMES):
            base = f * FRAME_STEP
            if base + FRAME_LEN > len(chunk):
                break
            buf = [
                complex(chunk[base + i] * hann400[i], 0.0)
                if i < FRAME_LEN
                else 0.0j
                for i in range(FFT_SIZE)
            ]
            spec = fft_radix2(buf)
            power = [
                spec[k].real * spec[k].real + spec[k].imag * spec[k].imag
                for k in range(FFT_SIZE // 2 + 1)
            ]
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


def write_wav_pcm16(
    path: Path, samples: List[float], sample_rate: int, channels: int = 1
) -> None:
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


def find_kotlin_toolchain() -> Tuple[Optional[str], Optional[str], Dict[str, str]]:
    """
    PATH または Android Studio バンドルの kotlinc / java を検出する。
    """
    env = dict(os.environ)
    kotlinc = shutil.which("kotlinc")
    if not kotlinc:
        as_kotlinc = "/Applications/Android Studio.app/Contents/plugins/Kotlin/kotlinc/bin/kotlinc"
        if Path(as_kotlinc).exists():
            kotlinc = as_kotlinc

    java_home = env.get("JAVA_HOME")
    java_bin = None
    if java_home and (Path(java_home) / "bin" / "java").exists():
        java_bin = str(Path(java_home) / "bin" / "java")
    else:
        as_jbr = Path("/Applications/Android Studio.app/Contents/jbr/Contents/Home")
        if (as_jbr / "bin" / "java").exists():
            java_home = str(as_jbr)
            java_bin = str(as_jbr / "bin" / "java")
            env["JAVA_HOME"] = java_home
        else:
            cand = shutil.which("java")
            if cand:
                # macOS /usr/bin/java stub fails if no JDK installed; test quickly
                probe = subprocess.run([cand, "-version"], capture_output=True, text=True)
                if probe.returncode == 0:
                    java_bin = cand

    return kotlinc, java_bin, env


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


def compile_kotlin_jar(
    repo_root: Path, jar_path: Path, kotlinc: str, java_bin: str, env: Dict[str, str]
) -> None:
    src_extractor = str(
        repo_root / "android/app/src/main/java/com/coffeevideomemo/AudioLogMelExtractor.kt"
    )
    src_cli = str(repo_root / "scripts/VerifyKotlinLogMel.kt")
    if os.access(kotlinc, os.X_OK):
        cmd = [kotlinc, src_extractor, src_cli, "-include-runtime", "-d", str(jar_path)]
    else:
        cmd = ["sh", kotlinc, src_extractor, src_cli, "-include-runtime", "-d", str(jar_path)]
    res = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if res.returncode != 0:
        raise RuntimeError(f"kotlinc compile failed:\n{res.stderr}\n{res.stdout}")


def compare_float_arrays(
    ref_vals: List[float], cand_vals: List[float]
) -> Dict[str, Any]:
    if len(ref_vals) != len(cand_vals):
        return {
            "lengthMatch": False,
            "refLen": len(ref_vals),
            "candLen": len(cand_vals),
            "maxAbsDiff": float("inf"),
            "meanAbsDiff": float("inf"),
            "toleranceMax": TOLERANCE_MAX_ABS,
            "toleranceMean": TOLERANCE_MEAN_ABS,
        }
    if not ref_vals:
        return {
            "lengthMatch": True,
            "count": 0,
            "maxAbsDiff": 0.0,
            "meanAbsDiff": 0.0,
            "toleranceMax": TOLERANCE_MAX_ABS,
            "toleranceMean": TOLERANCE_MEAN_ABS,
        }
    max_diff = 0.0
    sum_diff = 0.0
    for a, b in zip(ref_vals, cand_vals):
        if math.isnan(a) or math.isnan(b) or math.isinf(a) or math.isinf(b):
            return {
                "lengthMatch": True,
                "count": len(ref_vals),
                "maxAbsDiff": float("inf"),
                "meanAbsDiff": float("inf"),
                "toleranceMax": TOLERANCE_MAX_ABS,
                "toleranceMean": TOLERANCE_MEAN_ABS,
                "nonFiniteDetected": True,
            }
        d = abs(a - b)
        if d > max_diff:
            max_diff = d
        sum_diff += d
    return {
        "lengthMatch": True,
        "count": len(ref_vals),
        "maxAbsDiff": round(max_diff, 7),
        "meanAbsDiff": round(sum_diff / len(ref_vals), 7),
        "toleranceMax": TOLERANCE_MAX_ABS,
        "toleranceMean": TOLERANCE_MEAN_ABS,
    }


def is_diff_within_tolerance(diff: Dict[str, Any]) -> bool:
    return bool(
        diff.get("lengthMatch")
        and not diff.get("nonFiniteDetected")
        and diff["maxAbsDiff"] < TOLERANCE_MAX_ABS
        and diff["meanAbsDiff"] < TOLERANCE_MEAN_ABS
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        description="CoffeeVideoMemo Cross-Platform Real Numerical Log-Mel Parity Verifier"
    )
    parser.add_argument(
        "--require-platforms",
        nargs="+",
        choices=[
            "python_reference",
            "tensorflow_training_fn",
            "swift_ios_core",
            "kotlin_android_extractor",
        ],
        default=["python_reference"],
        help="必須検証プラットフォーム。SKIPPED または FAILED の場合は終了コード 1 で失敗する。",
    )
    parser.add_argument(
        "--report-out",
        type=Path,
        required=False,
        help="TensorFlow / Swift / Kotlin の区別付き数値比較結果を保存する JSON パス",
    )
    args = parser.parse_args()
    required_platforms = list(dict.fromkeys(args.require_platforms))

    tmp_dir = Path(tempfile.mkdtemp(prefix="cvm_logmel_parity_"))
    report: Dict[str, Any] = {
        "requiredPlatforms": required_platforms,
        "platforms": {
            "python_reference": {"status": "PASSED"},
            "tensorflow_training_fn": {"status": "SKIPPED", "reason": "not checked yet"},
            "swift_ios_core": {"status": "SKIPPED", "reason": "not checked yet"},
            "kotlin_android_extractor": {"status": "SKIPPED", "reason": "not checked yet"},
        },
        "platformNumericalSummaries": {},
        "directPcmParity": {},
        "crossPlatformSwiftVsKotlin": {},
        "mediaEdgeCases": {},
        "kotlinResampleEdgeCases": {},
    }
    any_failed = False

    try:
        # 1. 共通テスト用 PCM ケース生成（全プラットフォームへ同一 Float32 配列を入力）
        rng = random.Random(42)
        pcm_cases: Dict[str, Tuple[List[float], int]] = {
            "silence_1_5s": ([0.0] * int(SAMPLE_RATE * 1.5), 0),
            "short_0_5s_tail_pad": (
                [
                    0.35 * math.sin(2.0 * math.pi * 880.0 * i / SAMPLE_RATE)
                    for i in range(int(SAMPLE_RATE * 0.5))
                ],
                0,
            ),
            "multitone_noise_2_4s": (
                [
                    0.25 * math.sin(2.0 * math.pi * 440.0 * i / SAMPLE_RATE)
                    + 0.20 * math.sin(2.0 * math.pi * 1450.0 * i / SAMPLE_RATE)
                    + 0.15 * math.sin(2.0 * math.pi * 3800.0 * i / SAMPLE_RATE)
                    + 0.08 * (rng.random() * 2.0 - 1.0)
                    for i in range(int(SAMPLE_RATE * 2.4))
                ],
                0,
            ),
            "nonzero_pts_1500ms": (
                [
                    0.30 * math.sin(2.0 * math.pi * 1200.0 * i / SAMPLE_RATE)
                    for i in range(int(SAMPLE_RATE * 1.6))
                ],
                1500,
            ),
        }

        py_results: Dict[str, Tuple[List[Dict[str, Any]], List[float], Path]] = {}
        for name, (samples, first_pts) in pcm_cases.items():
            pcm_path = tmp_dir / f"{name}.f32"
            pcm_path.write_bytes(struct.pack(f"<{len(samples)}f", *samples))
            py_meta, py_vals = compute_logmel_python_ref(samples, first_pts_ms=first_pts)
            py_results[name] = (py_meta, py_vals, pcm_path)
            report["directPcmParity"][name] = {
                "windows": len(py_meta),
                "firstPtsMs": first_pts,
                "elements": len(py_vals),
                "comparisons": {},
            }

        # 2. TensorFlow 実際の学習前処理関数 (`compute_tf_logmel_windows_from_pcm`)
        try:
            import numpy as np  # type: ignore
            import tensorflow as _tf  # type: ignore  # noqa: F401
            from ml.train_coffee_models import compute_tf_logmel_windows_from_pcm

            tf_all_ok = True
            for name, (samples, _first_pts) in pcm_cases.items():
                _, py_vals, _ = py_results[name]
                patches = compute_tf_logmel_windows_from_pcm(np.array(samples, dtype=np.float32))
                tf_vals = [float(v) for p in patches for v in p.reshape(-1).tolist()]
                diff = compare_float_arrays(py_vals, tf_vals)
                ok = is_diff_within_tolerance(diff)
                if not ok:
                    tf_all_ok = False
                    any_failed = True
                report["directPcmParity"][name]["comparisons"]["python_vs_tensorflow"] = {
                    "status": "PASSED" if ok else "FAILED",
                    **diff,
                }
            report["platforms"]["tensorflow_training_fn"] = {
                "status": "PASSED" if tf_all_ok else "FAILED",
                "tensorflowVersion": _tf.__version__,
            }
        except ImportError:
            report["platforms"]["tensorflow_training_fn"] = {
                "status": "SKIPPED",
                "reason": "tensorflow/numpy not installed in this Python environment",
            }

        # 3. Swift 実実行 (`ios/CoffeeVideoMemo/MediaAnalysisCore.swift`)
        swift_vals_by_case: Dict[str, List[float]] = {}
        swift_bin = tmp_dir / "verify_media_core"
        if sys.platform == "darwin" and shutil.which("swiftc"):
            compile_swift_cli(REPO_ROOT, swift_bin)
            sw_all_ok = True
            for name, (_samples, first_pts) in pcm_cases.items():
                py_meta, py_vals, pcm_path = py_results[name]
                out_bin = tmp_dir / f"{name}_swift.bin"
                res = subprocess.run(
                    [str(swift_bin), "logmel-pcm", str(pcm_path), str(out_bin)],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                sw_json = json.loads(res.stdout)
                raw = out_bin.read_bytes()
                sw_vals = list(struct.unpack(f"<{len(raw) // 4}f", raw))
                swift_vals_by_case[name] = sw_vals
                diff = compare_float_arrays(py_vals, sw_vals)
                # swift logmel-pcm starts at 0ms; shift by first_pts when comparing timestamps
                ts_match = [
                    (w["startMs"] - first_pts, w["endMs"] - first_pts) for w in py_meta
                ] == [
                    (w["startMs"], w["endMs"]) for w in sw_json["windows"]
                ]
                ok = bool(is_diff_within_tolerance(diff) and ts_match)
                if not ok:
                    sw_all_ok = False
                    any_failed = True
                report["directPcmParity"][name]["comparisons"]["python_vs_swift"] = {
                    "status": "PASSED" if ok else "FAILED",
                    "timestampsMatch": ts_match,
                    **diff,
                }

            # WAV / MP4 edge cases via AVAssetReader (Swift)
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
            ok44 = bool(
                r44["audioTrackPresent"]
                and r44["allFinite"]
                and r44["windowCount"] >= 3
                and r44["patchLength"] == 6144
            )
            report["mediaEdgeCases"]["swift_stereo_44100_wav"] = {
                "status": "PASSED" if ok44 else "FAILED",
                **r44,
            }
            if not ok44:
                sw_all_ok = False
                any_failed = True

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
            ok48 = bool(
                r48["audioTrackPresent"] and r48["allFinite"] and r48["windowCount"] >= 3
            )
            report["mediaEdgeCases"]["swift_mono_48000_wav"] = {
                "status": "PASSED" if ok48 else "FAILED",
                **r48,
            }
            if not ok48:
                sw_all_ok = False
                any_failed = True

            if shutil.which("ffmpeg"):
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
                        [str(swift_bin), "logmel", str(long_mp4), "test_long_65s"],
                        text=True,
                    )
                )
                ok_long = bool(
                    rlong["audioTrackPresent"]
                    and rlong["allFinite"]
                    and rlong["windowCount"] >= 130
                    and rlong["lastWindowEndMs"] >= 64000
                )
                report["mediaEdgeCases"]["swift_long_65s_mp4_streaming"] = {
                    "status": "PASSED" if ok_long else "FAILED",
                    **rlong,
                }
                if not ok_long:
                    sw_all_ok = False
                    any_failed = True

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
                        [
                            str(swift_bin),
                            "logmel-dump",
                            str(offset_mp4),
                            "test_offset",
                            str(roff_bin),
                        ],
                        text=True,
                    )
                )
                windows_off = roff.get("windows", [])
                active_wins = [w for w in windows_off if w["rmsDb"] > -30.0]
                first_active_end = active_wins[0]["endMs"] if active_wins else -1
                first_win_silent_or_delayed = (
                    roff["firstAudioPtsMs"] >= 1300
                    or (
                        windows_off
                        and windows_off[0]["rmsDb"] <= -48.0
                        and first_active_end >= 1500
                    )
                )
                ok_off = bool(
                    roff["audioTrackPresent"]
                    and len(active_wins) >= 4
                    and first_win_silent_or_delayed
                )
                report["mediaEdgeCases"]["swift_nonzero_audio_pts_1500ms"] = {
                    "status": "PASSED" if ok_off else "FAILED",
                    "firstAudioPtsMs": roff["firstAudioPtsMs"],
                    "activeWindowCount": len(active_wins),
                    "totalWindows": roff["windowCount"],
                }
                if not ok_off:
                    sw_all_ok = False
                    any_failed = True

            report["platforms"]["swift_ios_core"] = {
                "status": "PASSED" if sw_all_ok else "FAILED",
                "compiler": shutil.which("swiftc"),
            }
        else:
            report["platforms"]["swift_ios_core"] = {
                "status": "SKIPPED",
                "reason": f"swiftc unavailable on platform={sys.platform}",
            }

        # 4. Kotlin 実実行 (`android/app/src/main/java/com/coffeevideomemo/AudioLogMelExtractor.kt`)
        kotlinc, java_bin, kt_env = find_kotlin_toolchain()
        if kotlinc and java_bin:
            kt_jar = tmp_dir / "verify_kotlin_logmel.jar"
            compile_kotlin_jar(REPO_ROOT, kt_jar, kotlinc, java_bin, kt_env)
            kt_all_ok = True

            for name, (_samples, first_pts) in pcm_cases.items():
                py_meta, py_vals, pcm_path = py_results[name]
                out_bin = tmp_dir / f"{name}_kotlin.bin"
                res = subprocess.run(
                    [
                        java_bin,
                        "-jar",
                        str(kt_jar),
                        "logmel-pcm",
                        str(pcm_path),
                        str(out_bin),
                        str(first_pts),
                    ],
                    capture_output=True,
                    text=True,
                    env=kt_env,
                    check=True,
                )
                kt_json = json.loads(res.stdout)
                raw = out_bin.read_bytes()
                kt_vals = list(struct.unpack(f"<{len(raw) // 4}f", raw))
                diff = compare_float_arrays(py_vals, kt_vals)
                ts_match = [
                    (w["startMs"], w["endMs"]) for w in py_meta
                ] == [
                    (w["startMs"], w["endMs"]) for w in kt_json["windows"]
                ]
                ok = bool(is_diff_within_tolerance(diff) and ts_match)
                if not ok:
                    kt_all_ok = False
                    any_failed = True
                report["directPcmParity"][name]["comparisons"]["python_vs_kotlin"] = {
                    "status": "PASSED" if ok else "FAILED",
                    "timestampsMatch": ts_match,
                    **diff,
                }

                # Swift vs Kotlin 直接数値一致比較
                if name in swift_vals_by_case:
                    sk_diff = compare_float_arrays(swift_vals_by_case[name], kt_vals)
                    sk_ok = is_diff_within_tolerance(sk_diff)
                    if not sk_ok:
                        kt_all_ok = False
                        any_failed = True
                    report["crossPlatformSwiftVsKotlin"][name] = {
                        "status": "PASSED" if sk_ok else "FAILED",
                        **sk_diff,
                    }

            # Kotlin 長時間 65秒 PCM 検証（窓数・末尾パディング・タイムスタンプ整合性）
            long_pcm = [
                0.25 * math.sin(2.0 * math.pi * 1100.0 * i / SAMPLE_RATE)
                for i in range(SAMPLE_RATE * 65)
            ]
            long_pcm_path = tmp_dir / "kotlin_long_65s.f32"
            long_out_bin = tmp_dir / "kotlin_long_65s.out"
            long_pcm_path.write_bytes(struct.pack(f"<{len(long_pcm)}f", *long_pcm))
            kt_long = json.loads(
                subprocess.check_output(
                    [
                        java_bin,
                        "-jar",
                        str(kt_jar),
                        "logmel-pcm",
                        str(long_pcm_path),
                        str(long_out_bin),
                        "0",
                    ],
                    text=True,
                    env=kt_env,
                )
            )
            kt_long_wins = kt_long["windows"]
            ok_kt_long = bool(
                kt_long["windowCount"] >= 134
                and kt_long_wins[-1]["endMs"] == 65000
                and kt_long_wins[1]["startMs"] == 480
            )
            report["kotlinResampleEdgeCases"]["kotlin_long_65s_pcm"] = {
                "status": "PASSED" if ok_kt_long else "FAILED",
                "windowCount": kt_long["windowCount"],
                "firstWindow": kt_long_wins[0],
                "secondWindow": kt_long_wins[1],
                "lastWindow": kt_long_wins[-1],
            }
            if not ok_kt_long:
                kt_all_ok = False
                any_failed = True

            # Kotlin ステレオ 44.1kHz -> 16kHz mono ダウンミックス＋リサンプリング検証
            st44_interleaved: List[float] = []
            for i in range(44100 * 2):
                v = 0.3 * math.sin(2.0 * math.pi * 1000.0 * i / 44100.0)
                st44_interleaved.extend([v, v])
            st44_path = tmp_dir / "kotlin_stereo_44100.f32"
            st44_out = tmp_dir / "kotlin_stereo_44100.out"
            st44_path.write_bytes(
                struct.pack(f"<{len(st44_interleaved)}f", *st44_interleaved)
            )
            kt_st44 = json.loads(
                subprocess.check_output(
                    [
                        java_bin,
                        "-jar",
                        str(kt_jar),
                        "logmel-resample",
                        str(st44_path),
                        "44100",
                        "2",
                        str(st44_out),
                        "0",
                    ],
                    text=True,
                    env=kt_env,
                )
            )
            st44_raw = st44_out.read_bytes()
            st44_floats = list(struct.unpack(f"<{len(st44_raw) // 4}f", st44_raw))
            ok_st44 = bool(
                31900 <= kt_st44["resampledSamples"] <= 32100
                and kt_st44["windowCount"] >= 4
                and len(st44_floats) == kt_st44["windowCount"] * 6144
                and all(math.isfinite(x) for x in st44_floats)
            )
            report["kotlinResampleEdgeCases"]["kotlin_stereo_44100_resample"] = {
                "status": "PASSED" if ok_st44 else "FAILED",
                "resampledSamples": kt_st44["resampledSamples"],
                "windowCount": kt_st44["windowCount"],
            }
            if not ok_st44:
                kt_all_ok = False
                any_failed = True

            # Kotlin モノラル 48kHz -> 16kHz リサンプリング検証
            m48 = [
                0.3 * math.sin(2.0 * math.pi * 1500.0 * i / 48000.0)
                for i in range(48000 * 2)
            ]
            m48_path = tmp_dir / "kotlin_mono_48000.f32"
            m48_out = tmp_dir / "kotlin_mono_48000.out"
            m48_path.write_bytes(struct.pack(f"<{len(m48)}f", *m48))
            kt_m48 = json.loads(
                subprocess.check_output(
                    [
                        java_bin,
                        "-jar",
                        str(kt_jar),
                        "logmel-resample",
                        str(m48_path),
                        "48000",
                        "1",
                        str(m48_out),
                        "500",
                    ],
                    text=True,
                    env=kt_env,
                )
            )
            ok_m48 = bool(
                kt_m48["resampledSamples"] == 32000
                and kt_m48["windowCount"] >= 4
                and kt_m48["windows"][0]["startMs"] == 500
            )
            report["kotlinResampleEdgeCases"]["kotlin_mono_48000_resample"] = {
                "status": "PASSED" if ok_m48 else "FAILED",
                "resampledSamples": kt_m48["resampledSamples"],
                "windowCount": kt_m48["windowCount"],
                "firstWindowStartMs": kt_m48["windows"][0]["startMs"],
            }
            if not ok_m48:
                kt_all_ok = False
                any_failed = True

            report["platforms"]["kotlin_android_extractor"] = {
                "status": "PASSED" if kt_all_ok else "FAILED",
                "kotlinc": kotlinc,
                "java": java_bin,
            }
        else:
            report["platforms"]["kotlin_android_extractor"] = {
                "status": "SKIPPED",
                "reason": f"kotlinc={kotlinc}, java={java_bin}",
            }

        # プラットフォーム別（TensorFlow / Swift / Kotlin / Swift↔Kotlin）の数値比較サマリを区別して集計
        def _summarize_comp(comp_key: str, source_map: Dict[str, Any], is_direct: bool = True) -> Dict[str, Any]:
            diffs_max: List[float] = []
            diffs_mean: List[float] = []
            total_el = 0
            all_passed = True
            found = False
            for case_data in source_map.values():
                entry = case_data.get("comparisons", {}).get(comp_key) if is_direct else case_data
                if not isinstance(entry, dict):
                    continue
                found = True
                if entry.get("status") != "PASSED":
                    all_passed = False
                if isinstance(entry.get("maxAbsDiff"), (int, float)):
                    diffs_max.append(float(entry["maxAbsDiff"]))
                if isinstance(entry.get("meanAbsDiff"), (int, float)):
                    diffs_mean.append(float(entry["meanAbsDiff"]))
                total_el += int(entry.get("count", 0))
            if not found:
                return {"status": "SKIPPED", "checkedElements": 0, "maxAbsDiff": None, "meanAbsDiff": None}
            return {
                "status": "PASSED" if all_passed else "FAILED",
                "checkedElements": total_el,
                "maxAbsDiff": round(max(diffs_max), 7) if diffs_max else None,
                "meanAbsDiff": round(sum(diffs_mean) / len(diffs_mean), 7) if diffs_mean else None,
                "toleranceMax": TOLERANCE_MAX_ABS,
                "toleranceMean": TOLERANCE_MEAN_ABS,
            }

        report["platformNumericalSummaries"] = {
            "tensorflow_training_fn": _summarize_comp("python_vs_tensorflow", report["directPcmParity"]),
            "swift_ios_core": _summarize_comp("python_vs_swift", report["directPcmParity"]),
            "kotlin_android_extractor": _summarize_comp("python_vs_kotlin", report["directPcmParity"]),
            "swift_vs_kotlin": _summarize_comp("", report["crossPlatformSwiftVsKotlin"], is_direct=False),
        }

        executed_native = [
            p
            for p in ("tensorflow_training_fn", "swift_ios_core", "kotlin_android_extractor")
            if report["platforms"][p]["status"] in ("PASSED", "FAILED")
        ]
        skipped_platforms = [
            p
            for p, info in report["platforms"].items()
            if info["status"] == "SKIPPED"
        ]
        missing_required = [
            p
            for p in required_platforms
            if report["platforms"].get(p, {}).get("status") != "PASSED"
        ]
        if missing_required:
            any_failed = True

        report["executedTargets"] = ["python_reference"] + executed_native
        report["skippedTargets"] = skipped_platforms
        report["missingRequiredPlatforms"] = missing_required
        report["overallStatus"] = "FAILED" if any_failed else "PASSED"

        out_text = json.dumps(report, ensure_ascii=False, indent=2)
        if args.report_out:
            args.report_out.parent.mkdir(parents=True, exist_ok=True)
            args.report_out.write_text(out_text + "\n", encoding="utf-8")
        print(out_text)
        return 1 if any_failed else 0
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
