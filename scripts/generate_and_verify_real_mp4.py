#!/usr/bin/env python3
"""
実MP4生成・ネイティブ Swift (AVFoundation + Accelerate/vDSP) 抽出検証スクリプト（第3回レビュー §1・§4・§6）

- ffmpeg で 4 種類の実 MP4（160秒フル12工程 / 音声トラックなし / 縦回転90度 / 手挽き＋沸騰）を生成
- ios/CoffeeVideoMemo/MediaAnalysisCore.swift をコンパイルした実バイナリを実行
- 長時間動画の全区間カバー（固定60フレーム打ち切りなし）・PTS・縦横向き・ROI切り出し・
  WAV切り出し・音声トラック欠如・中断・一時ファイル削除・メモリ使用量を実測検証する
"""

import json
import math
import os
import random
import struct
import subprocess
import sys
import wave
from pathlib import Path

OUT_DIR = Path("/tmp/cvm_real_mp4")
SWIFT_BIN = Path("/tmp/verify_media_core")


def write_wav(path: Path, samples: list, sample_rate: int = 16000) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        packed = bytearray(len(samples) * 2)
        for i, s in enumerate(samples):
            val = max(-1.0, min(1.0, s))
            struct.pack_into("<h", packed, i * 2, int(val * 32767.0))
        wf.writeframes(bytes(packed))


def bandpass_noise(n_samples: int, sr: int, low_hz: float, high_hz: float, amp: float, seed: int) -> list:
    """実ホワイトノイズへ2次Biquadバンドパスを適用し、連続的な広帯域スペクトルを生成"""
    rng = random.Random(seed)
    f0 = math.sqrt(low_hz * high_hz)
    bw = max(50.0, high_hz - low_hz)
    q = max(0.35, f0 / bw)
    w0 = 2.0 * math.pi * f0 / sr
    alpha = math.sin(w0) / (2.0 * q)
    b0 = alpha
    b1 = 0.0
    b2 = -alpha
    a0 = 1.0 + alpha
    a1 = -2.0 * math.cos(w0)
    a2 = 1.0 - alpha
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0

    out = [0.0] * n_samples
    x1 = x2 = y1 = y2 = 0.0
    sq_sum = 0.0
    for i in range(n_samples):
        x0 = rng.uniform(-1.0, 1.0)
        y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
        x2, x1 = x1, x0
        y2, y1 = y1, y0
        out[i] = y0
        sq_sum += y0 * y0
    rms = math.sqrt(sq_sum / max(1, n_samples))
    gain = (amp / rms) if rms > 1e-9 else 1.0
    return [v * gain for v in out]


def generate_12step_audio_wav(path: Path, duration_s: int = 160, sr: int = 16000) -> None:
    total = duration_s * sr
    # 低レベル環境フロア (-65 dBFS 相当)
    rng = random.Random(101)
    samples = [rng.uniform(-0.0004, 0.0004) for _ in range(total)]

    def add_electric_grinder(start_s: int, end_s: int) -> None:
        # 電動グラインダー: 中域モーター調波（880, 1320, 1760, 2200 Hz）+ わずかな豆破砕ノイズ
        s0, s1 = start_s * sr, end_s * sr
        harmonics = [(880.0, 0.14), (1320.0, 0.11), (1760.0, 0.08), (2200.0, 0.05), (520.0, 0.04)]
        two_pi = 2.0 * math.pi / sr
        for i in range(s0, s1):
            v = 0.0
            for f, a in harmonics:
                v += a * math.sin(two_pi * f * i)
            samples[i] += v

    def add_water_pouring(start_s: int, end_s: int, seed: int) -> None:
        # 注湯音: 高域優位広帯域ノイズ (2300-6800Hz)
        seg = bandpass_noise((end_s - start_s) * sr, sr, 2300.0, 6800.0, 0.22, seed)
        s0 = start_s * sr
        for idx, v in enumerate(seg):
            samples[s0 + idx] += v

    def add_liquid_discard(start_s: int, end_s: int, seed: int) -> None:
        # リンス水廃棄音: 中高域広帯域スプラッシュ (1100-2400Hz)
        seg = bandpass_noise((end_s - start_s) * sr, sr, 1100.0, 2400.0, 0.20, seed)
        s0 = start_s * sr
        for idx, v in enumerate(seg):
            samples[s0 + idx] += v

    # 12工程タイムラインに対応する実音声トラック (合計160秒 > 120秒)
    add_electric_grinder(15, 35)      # グラインド (15-35s)
    add_water_pouring(42, 52, 201)    # リンス注湯 (42-52s, 120g)
    add_liquid_discard(52, 57, 202)   # リンス水廃棄 (52-57s)
    add_water_pouring(70, 82, 203)    # 蒸らし注湯 #1 (70-82s, 50g)
    add_water_pouring(100, 115, 204)  # 注湯 #2 (100-115s, 100g)
    add_water_pouring(125, 140, 205)  # 注湯 #3 (125-140s, 100g — 120秒超の後半区間!)

    write_wav(path, samples, sr)


def generate_hand_grinder_kettle_wav(path: Path, duration_s: int = 20, sr: int = 16000) -> None:
    total = duration_s * sr
    rng = random.Random(303)
    samples = [rng.uniform(-0.0004, 0.0004) for _ in range(total)]

    # 2-9s: 手挽きグラインダー（2.6Hz 回転周期の強い振幅変調 + 1000-4200Hz 豆破砕音）
    hg_seg = bandpass_noise(7 * sr, sr, 1000.0, 4200.0, 0.24, 304)
    for i, v in enumerate(hg_seg):
        t = i / sr
        env = 0.15 + 0.85 * max(0.0, math.sin(2.0 * math.pi * 2.6 * t)) ** 2
        samples[2 * sr + i] += v * env

    # 11-18s: ケトル沸騰音（110-750Hz 低〜中域広帯域ノイズ）
    kt_seg = bandpass_noise(7 * sr, sr, 110.0, 750.0, 0.22, 305)
    for i, v in enumerate(kt_seg):
        samples[11 * sr + i] += v

    write_wav(path, samples, sr)


def run_cmd(cmd: list, capture: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        check=True,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
        text=True,
    )


def build_mp4_files() -> dict:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    wav_12 = OUT_DIR / "brew_12step.wav"
    wav_hg = OUT_DIR / "hand_grinder_kettle.wav"
    generate_12step_audio_wav(wav_12, 160)
    generate_hand_grinder_kettle_wav(wav_hg, 20)

    mp4_12 = OUT_DIR / "full_brew_12step_160s.mp4"
    mp4_no_audio = OUT_DIR / "no_audio_track.mp4"
    mp4_portrait = OUT_DIR / "portrait_rotated_90.mp4"
    mp4_hg = OUT_DIR / "hand_grinder_kettle.mp4"

    # 1. 160秒 1280x720 30fps H.264 + AAC 実MP4
    run_cmd([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=160",
        "-i", str(wav_12),
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30",
        "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
        "-shortest", str(mp4_12),
    ])

    # 2. 音声トラックなし MP4
    run_cmd([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=10",
        "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        str(mp4_no_audio),
    ])

    # 3. 縦回転 90度 displaymatrix 付き MP4 (1280x720 + tkhd rotation=90 -> 表示時 720x1280 portrait)
    mp4_portrait_raw = OUT_DIR / "portrait_raw.mp4"
    run_cmd([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=5",
        "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        str(mp4_portrait_raw),
    ])
    run_cmd([
        "ffmpeg", "-y",
        "-display_rotation", "90",
        "-i", str(mp4_portrait_raw),
        "-c", "copy",
        str(mp4_portrait),
    ])

    # 4. 手挽き＋ケトル沸騰 MP4
    run_cmd([
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=20",
        "-i", str(wav_hg),
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
        "-shortest", str(mp4_hg),
    ])

    return {
        "full_12step": mp4_12,
        "no_audio": mp4_no_audio,
        "portrait": mp4_portrait,
        "hand_grinder_kettle": mp4_hg,
    }


def main() -> int:
    if not SWIFT_BIN.exists():
        print("Swift binary /tmp/verify_media_core not found.", file=sys.stderr)
        return 1

    mp4s = build_mp4_files()
    report = {}

    # Test 1: 160秒長時間動画（固定60フレーム上限で120秒以降が切り捨てられないこと + 最大RSS確認）
    # 意図的に maxFrames=50 を渡して適応間隔で 160秒終端まで到達することを検証
    p_long = subprocess.run(
        ["/usr/bin/time", "-l", str(SWIFT_BIN), "analyze", str(mp4s["full_12step"]), "sess_real_12step", "2000", "50", "500"],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    res_12 = json.loads(p_long.stdout)
    (OUT_DIR / "full_brew_12step_extracted.json").write_text(json.dumps(res_12, indent=2), encoding="utf-8")

    max_rss_bytes = None
    for line in p_long.stderr.splitlines():
        if "maximum resident set size" in line:
            max_rss_bytes = int(line.strip().split()[0])

    frames_12 = res_12["video"]["frames"]
    last_frame_ts = frames_12[-1]["timestampMs"] if frames_12 else 0
    assert len(frames_12) <= 50 and len(frames_12) >= 40, f"Unexpected frame count: {len(frames_12)}"
    assert last_frame_ts >= 155000, f"Long video truncated! lastFrameTs={last_frame_ts}"
    assert res_12["video"]["orientation"] == "landscape"
    assert res_12["video"]["firstFramePtsMs"] is not None
    assert res_12["audio"]["audioTrackPresent"] is True
    assert len(res_12["audio"]["spectralFrames"]) >= 300

    # Test 1b: 一時ファイル削除確認
    temp_dir = Path(res_12["video"]["tempDirectory"])
    assert temp_dir.exists() and len(list(temp_dir.glob("*.jpg"))) == len(frames_12)
    clean_res = json.loads(run_cmd([str(SWIFT_BIN), "cleanup", "sess_real_12step"]).stdout)
    assert not temp_dir.exists(), "Temp dir was not deleted!"

    report["long_video_160s"] = {
        "durationMs": res_12["video"]["durationMs"],
        "firstFramePtsMs": res_12["video"]["firstFramePtsMs"],
        "extractedFrames": len(frames_12),
        "effectiveIntervalMs": res_12["video"]["effectiveIntervalMs"],
        "lastFrameTimestampMs": last_frame_ts,
        "videoWidth": res_12["video"]["videoWidth"],
        "videoHeight": res_12["video"]["videoHeight"],
        "orientation": res_12["video"]["orientation"],
        "audioDurationMs": res_12["audio"]["durationMs"],
        "audioSpectralFrames": len(res_12["audio"]["spectralFrames"]),
        "timingsMs": res_12["timingsMs"],
        "maxRssMB": round(max_rss_bytes / (1024 * 1024), 2) if max_rss_bytes else None,
        "tempCleanupRemoved": clean_res["removedCount"],
        "tempDirDeleted": not temp_dir.exists(),
    }

    # Test 2: 音声トラックなし MP4 の安全処理
    res_no_aud = json.loads(run_cmd([str(SWIFT_BIN), "analyze", str(mp4s["no_audio"]), "sess_no_audio", "2000", "30", "500"]).stdout)
    assert res_no_aud["audio"]["audioTrackPresent"] is False
    assert res_no_aud["audio"]["reason"] == "no-audio-track"
    assert len(res_no_aud["audio"]["spectralFrames"]) == 0
    run_cmd([str(SWIFT_BIN), "cleanup", "sess_no_audio"])
    report["no_audio_track"] = {
        "videoFrames": len(res_no_aud["video"]["frames"]),
        "audioTrackPresent": res_no_aud["audio"]["audioTrackPresent"],
        "audioReason": res_no_aud["audio"]["reason"],
    }

    # Test 3: 縦回転90度 MP4 の向き補正 & ROI クロップ整合性
    res_port = json.loads(run_cmd([str(SWIFT_BIN), "analyze", str(mp4s["portrait"]), "sess_portrait", "2000", "10", "500"]).stdout)
    assert res_port["video"]["orientation"] == "portrait"
    assert res_port["video"]["videoWidth"] == 720 and res_port["video"]["videoHeight"] == 1280
    roi_out = OUT_DIR / "roi_test"
    roi_res = json.loads(run_cmd([
        str(SWIFT_BIN), "roi", str(mp4s["portrait"]), "2000", str(roi_out), "portrait_center",
        "0.33", "0.14", "0.34", "0.64",
    ]).stdout)
    assert roi_res["orientation"] == "portrait"
    assert roi_res["width"] == 720 and roi_res["height"] == 1280
    assert roi_res["roiWidth"] == math.floor(720 * 0.34)
    assert roi_res["roiHeight"] == math.floor(1280 * 0.64)
    assert Path(roi_res["framePath"]).exists() and Path(roi_res["roiCropPath"]).exists()
    run_cmd([str(SWIFT_BIN), "cleanup", "sess_portrait"])
    report["portrait_and_roi"] = roi_res

    # Test 4: 学習用 WAV クリップ書き出し確認
    wav_out = OUT_DIR / "wav_test"
    wav_res = json.loads(run_cmd([
        str(SWIFT_BIN), "wav", str(mp4s["full_12step"]), "15000", "20000", str(wav_out), "grinding_clip",
    ]).stdout)
    assert wav_res["audioTrackPresent"] is True
    assert Path(wav_res["audioClipPath"]).exists()
    assert 4800 <= wav_res["durationMs"] <= 5200
    report["training_wav_clip"] = wav_res

    # Test 5: 解析中断（cancel-test）+ 一時ファイル削除
    cancel_res = json.loads(run_cmd([str(SWIFT_BIN), "cancel-test", str(mp4s["full_12step"]), "sess_cancel_test"]).stdout)
    report["cancel_test"] = cancel_res

    # Test 6: 手挽きグラインダー + ケトル沸騰の実 vDSP 特徴抽出
    res_hg = json.loads(run_cmd([str(SWIFT_BIN), "analyze", str(mp4s["hand_grinder_kettle"]), "sess_hg", "2000", "20", "500"]).stdout)
    (OUT_DIR / "hand_grinder_kettle_extracted.json").write_text(json.dumps(res_hg, indent=2), encoding="utf-8")
    run_cmd([str(SWIFT_BIN), "cleanup", "sess_hg"])
    report["hand_grinder_kettle"] = {
        "durationMs": res_hg["audio"]["durationMs"],
        "spectralFrames": len(res_hg["audio"]["spectralFrames"]),
    }

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
