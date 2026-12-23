# CoffeeVideoMemo — AI 認識・学習・評価設計書（RECOGNITION.md）

> 最終更新: 2026-12-19（基準コミット: `87e0ddb22250a0fc63287c3baf76c698e815ad76`）  
> 位置づけ: 4系統AI認識アーキテクチャ、リアルタイム vs 撮影後解析の分離、学習・Colab・評価・モデル管理ルールの**単一の正本**。  
> 関連文書: [AGENTS.md](./AGENTS.md) / [ARCHITECTURE.md](./ARCHITECTURE.md) / [UIUX.md](./UIUX.md) / [DATA_SCHEMA.md](./DATA_SCHEMA.md) / [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)

---

## 1. 現行の AI モデル・学習成果物の実態（コード＆バイナリ検証済み）

### 1.1 リポジトリ内に実在するモデルと SHA-256
| ファイル | サイズ | SHA-256 | 配置先の一致 |
| --- | ---: | --- | --- |
| `ml/output/mill_classifier.tflite` | 4,544,528 B | `1510b00dc3e733e269f30527bf5241bd4da2c90e530d0d593e6f8a969fa5e556` | `ios/CoffeeVideoMemo/Models/`・`android/app/src/main/assets/` とバイト完全一致 |
| `ml/output/dripper_classifier.tflite` | 4,552,216 B | `bd4a8b20add14759d944c5ed03468d1e9e7bea51873d13fb7a05b1111f4d7029` | `ios/CoffeeVideoMemo/Models/`・`android/app/src/main/assets/` とバイト完全一致 |

### 1.2 FlatBuffer バイナリ解析で検証した入出力テンソル・前処理仕様
- **ベースモデル:** MobileNetV2（2段階転移学習、Keras 層名 `equipment_mobilenetv2/probabilities/...` — `ml/train_equipment_models.py` 実行生成物と一致。一方 `ml/CoffeeVideoMemo_Equipment_TFLite_Colab.ipynb` は全セル `execution_count: null` / `outputs: []` で未実行状態）。
- **入力テンソル:** `serving_default_rgb_normalized:0` / 形状 `[1, 224, 224, 3]` / 型 `FLOAT32` / 色順序 **RGB** / 正規化 **`(pixel - 127.5) / 127.5` (`[-1.0, 1.0]`)**（グラフ内に `Rescaling` 層なし、`Op[106] CONV_2D` へ直接入力）。
- **出力テンソル:** `StatefulPartitionedCall_1:0` / 型 `FLOAT32` / 活性化 `SOFTMAX` / 形状 `[1, 4]`（ミル）・`[1, 7]`（ドリッパー）。
- **量子化:** Float16 重み量子化（`FLOAT32: 172`, `FLOAT16: 106`, `INT32: 1`、`DEQUANTIZE` あり）＋ Float32 入出力。
- **ラベル順（TS / Swift / Kotlin / `ml/labels.json` 全4箇所一致）:**
  - ミル（4）: `["comandante", "timemore", "1zpresso", "none_or_other"]`
  - ドリッパー（7）: `["hario_v60", "hario_switch", "kalita_wave", "timemore_b75", "cafec_flower", "april_plastic_brewer", "none_or_other"]`

### 1.3 現行の重大な欠陥・未検証事項（必ず修正・解消すべき項目）
1. **iOS 実行環境が 2 重に破損:**
   - `ios/CoffeeVideoMemo.xcodeproj/project.pbxproj` の `Copy Bundle Resources` に 2 つの `.tflite` が未登録のため、`Bundle.main.path(forResource:)` が常に `nil`（`model-not-bundled`）になる。
   - `TensorFlowLiteSwift` は `ios/Podfile` でアプリ本体ターゲットへ追加されているが、推論コードが住む `VisionCamera` Pod（`VisionCamera.podspec`）が `TensorFlowLiteSwift` に依存していないため、Pod 内で `#if canImport(TensorFlowLite)` が `false` になり常に `runtime-not-linked` になる。
   - さらに `patches/react-native-vision-camera+4.5.3.patch` に `CameraViewManager.swift` 冒頭の `import` ハンクが欠落しており、クリーンインストールで iOS ビルドが失敗する。
2. **Android 側の EXIF 回転欠落＆ML Kit 依存欠落:**
   - Android TFLite / OCR（`patch:343, 579`）は `BitmapFactory.decodeFile()` を EXIF 向き補正なしでクロップしているため、回転した静止画で誤領域を切り出す。
   - `android/app/build.gradle` に `com.google.mlkit:text-recognition-japanese` が未追加のため、Android OCR は常に `ocr/mlkit-not-linked` で失敗する。
3. **学習エビデンス・再現成果物の欠落:**
   - 学習ログ、混同行列、評価指標 JSON、データセット一覧、Colab 実行出力はリポジトリに 1 件も保存されていない。既存文書に記載された検証精度（93.8% / 73.2% 等）はディスク上で再検証不能。
4. **データセットの著作権・リーク・ドメインギャップ:**
   - `collect_web_images.py` の Bing 画像収集は商用利用許諾なし（商用配布前に自前撮影・許諾済み画像へ完全置換必須）。
   - 独立したテストセットが無く、同一の `val_ds`（非層化 20%）で `EarlyStopping` と最終評価を実施しているため過大評価リスクがある。
   - 商品写真（白背景等）のみで学習しており、横向き撮影・暗色背景・手/ケトル/サーバーによる遮蔽環境での実機検証がゼロ。

---

## 2. 4系統 AI 認識アーキテクチャ

単一モデルへ過大な責務を負わせず、認識処理を以下の **4 系統**に明確分離する。

```mermaid
flowchart TD
    V["元動画フレーム (30fps)"] --> S1["8.1 器具識別 (mill/dripper_classifier.tflite)"]
    V --> S2["8.2 器具・内容物の状態認識 (別モデル/特徴/時系列)"]
    V --> OCR["豆袋OCR (ML Kit / Vision) + 専門用語補正"]
    A["元動画音声トラック"] --> S3["8.3 音響イベント認識 (スペクトログラム/音響分類)"]
    B["BLEスケール (telemetry.jsonl)"] --> S4["8.4 マルチモーダル工程認識"]
    S1 --> OBS["observations.json (AI生観測＋根拠ID)"]
    S2 --> OBS
    OCR --> OBS
    S3 --> OBS
    OBS --> S4
    S4 --> EVT["events.json (24種工程タイムライン候補)"]
```

### 2.1 系統 1：器具識別（Equipment Identification）
- **担当:** 既存の `mill_classifier.tflite` / `dripper_classifier.tflite` を維持・改善。
- **責務:** ミルおよびドリッパーのメーカー・機種・形状の識別のみを担当。
- **禁止:** 機種識別モデルだけで「ペーパーが乾いているか／濡れているか／粉が入っているか」等の状態判定ができると仮定しない。
- **状態分離:** 「器具が存在するか」と「どの機種か」を別フィールドで記録する。未登録器具や低信頼度時は無理に既存機種へ分類せず `unknown` / `none_or_other` とする。

### 2.2 系統 2：器具・内容物の状態認識（Equipment & Contents State Recognition）
- **担当:** 機種識別とは独立した認識処理（別モデル・ROI 画像特徴・時間的状態変化の組合せ）。既存の `mill_classifier.tflite` / `dripper_classifier.tflite` とは分離して管理する。
- **識別対象状態（`DripperVisualState` / 9 状態）:**
  - `no_dripper`（ドリッパーなし）
  - `dripper_only`（ドリッパーのみ）
  - `dry_paper`（乾いたペーパー）
  - `wet_paper`（濡れたペーパー）
  - `whole_beans`（コーヒー豆）
  - `dry_grounds`（乾いたコーヒー粉）
  - `wet_grounds`（濡れたコーヒー粉）
  - `pouring`（注湯中）
  - `unknown`（状態不明）
- **現行状況（データ不足の明示）:** データ契約（`DRIPPER_VISUAL_STATES` / `observations.json`）、統一 ROI 契約（`resolveTrainingRoiSpec('dripper_visual_state')` = `center-dripper`・ROI 欠損時の全体画像フォールバック禁止）、iOS/Android の 4 状態 TFLite 推論ランタイム（`inferred` / `model-not-bundled` / `incompatible-model` / `inference-failed`）、および自動配置・来歴追跡 (`scripts/deploy_trained_models.py` / `model_manifest.json`) まで実装・統合テスト済み。**実キッチン撮影画像データは現在 0 件（未収集）のため、専用 `.tflite` モデル本体は未学習・未配置**。未配置時はダミー観測結果を一切生成せず `status: 'model-not-bundled'` として正直に記録する。
- **必要な学習データ:** 実機サイドビュー録画から抽出した ROI フレーム（各クラス最低 200〜400 枚、透明樹脂・陶器・ガラス等の材質差、暗所・湯気・ケトル/手の遮蔽込み）。同一撮影セッションの連続フレームが Train / Val / Test に跨らないよう `sessionId` 単位でグループ分割する。
- **モデル仕様:** MobileNetV3-Small（`include_preprocessing=False` 明示で二重正規化を防止、入力 `[1, 224, 224, 3]` Bilinear RGB `(pixel - 127.5) / 127.5` Float32、出力 `[1, 9]` Softmax、Float16 重み量子化 TFLite）。
- **評価方法:** `sessionId` グループ化 Train / Val / Held-out Test 3 分割で Test Loss・Accuracy・全クラス基準 Macro-F1（未評価クラスを除外した数値のみでの合格判定を禁止）・Per-class Precision/Recall/F1・混同行列を計測し、特に `dry_paper` vs `wet_paper` および `dry_grounds` vs `wet_grounds` の混同率を監視する（成果物はすべて `ml/runs/` へ保存）。

### 2.3 系統 3：音響イベント認識（Audio Event Recognition）
- **担当:** 元動画の音声トラックを利用した撮影後解析（および将来の軽量検出）。
- **識別対象クラス（`AudioEventClass` / 8 クラス）:**
  - `electric_grinder`（電動グラインダー）
  - `hand_grinder`（手挽きグラインダー）
  - `kettle_boiling`（ケトルの沸騰音）
  - `water_pouring`（注湯音）
  - `liquid_discard`（液体の廃棄音）
  - `equipment_handling`（器具の操作音）
  - `ambient_noise`（環境音）
  - `unknown`（不明）
- **技術原則:**
  - **音量（dB/RMS）のみでグラインドを判定しない。** メルスペクトログラム／周波数帯域比・スペクトル重心・平坦度・周期変調／オンデバイス音響分類モデルを用いる。
  - グラインドの開始・終了時刻（`startMs`, `endMs`）を観測結果として保存する。
  - 異なる機種・生活騒音・会話・BGM による誤認識を評価セットに含める。
  - マイク権限がない／音声録音 OFF の場合は、音響解析を `status: 'unavailable'`（未取得）として記録し、エラー落ちや偽データ生成を行わない。
  - 固定配列による疑似オーディオモニター表示は厳禁とする。
- **現行状況（データ不足の明示）:** データ契約（`AUDIO_EVENT_CLASSES` / `AudioSpectralFrame`）、iOS/Android 双方のネイティブ音声抽出＆4状態 TFLite 推論ランタイム（`classifyAudioEventsWithTFLite` / O(1) ストリーミング窓抽出）、および周波数特徴ベース分類器まで実装・統合テスト済み。`scripts/verify_logmel_parity.py` により、Python 基準値・実コンパイル Swift (`MediaAnalysisCore.swift`)・実コンパイル Kotlin (`AudioLogMelExtractor.kt`) の 3 環境へ同一 PCM を入力した実数値比較を検証済み（多音+ノイズ 24,576 要素で Python↔Swift `maxAbsDiff=1.62e-5`、Python↔Kotlin `maxAbsDiff=2.9e-6`、Swift↔Kotlin `maxAbsDiff=1.38e-5`、無音・短時間末尾パディング・65秒 135 窓・44.1kHz ステレオ・48kHz・非ゼロ PTS オフセット検証済。ローカル Python 環境は TensorFlow 未導入のため `tensorflow_training_fn` は `SKIPPED` と明示報告し Colab 等で実比較）。**実キッチン録音データは現在 0 件（未収集）のため、専用音響 `.tflite` モデル本体は未学習・未配置**。
- **正式採用モデル仕様（第5回レビュー §8・第6回レビュー §4・§6 統一）:**
  - **初期製品版正式採用:** `Log-Mel DS-CNN`（`16kHz mono PCM`, `0.96s` 窓 / `0.48s` ホップ, `400` サンプル STFT フレーム / `160` ステップ / `512` 点 FFT, Periodic Hann `0.5*(1 - cos(2*pi*n/400))`, `64-bin` HTK Mel `80–7600Hz` [Mel 軸線形・DC ビン 0], `log(mel + 1e-6)`, Float32, 入力 `[1, 96, 64, 1]`, 出力 `[1, 8]` Softmax）。
  - **YAMNet (`yamnet_end2end`) の扱い:** 実験専用（`--mode experimental_partial`）として残置するが、`scripts/deploy_trained_models.py` および iOS/Android の `model_manifest.json` 検証により製品版への自動配置・実行を明示的にブロックする。
  - **採用品質ゲート 3 ティア:** `experimental`（実験専用・本番配置不可）、`personal_kitchen`（個人キッチン向け・全クラス評価・各クラス独立テストセッション >=1・Macro F1 >= 0.70・Grinder/Ambient FPR <= 0.12）、`public_release`（一般公開向け・各クラス独立テストセッション >=5・Macro F1 >= 0.85・最小クラス F1 >= 0.75・Grinder/Ambient FPR <= 0.03・遮蔽/未知器具ベンチマーク必須）。
- **一括学習・自動配置ワークフロー:**
  - 複数エクスポート統合（リビジョン優先・順序不変・Tombstone保持）＆品質監査: `ml/train_coffee_models.py --task merge` / `--task inspect --mode production_full`
  - Colab 一括実行（終了状態・配置可否の厳格分離）: `ml/CoffeeVideoMemo_StateAndAudio_Colab.ipynb`（`ml/run_colab_pipeline.py` + `ml/requirements-colab.txt`）
  - 学習済みモデル自動検証・ステージング配置・途中失敗時ロールバック・両OS整合確認: `scripts/deploy_trained_models.py --run-dir ml/runs/<run_id> --adoption-tier personal_kitchen`

### 2.4 系統 4：マルチモーダル工程認識（Multimodal Timeline Fusion）
- **担当:** 画像観測（系統 1・2）・音響観測（系統 3）・BLE テレメトリ（重量・流速・安定フラグ・Tare・欠損）・時系列コンテキストを統合し、[DATA_SCHEMA.md](./DATA_SCHEMA.md) §3 の 24 種工程イベント候補を生成する純粋ドメイン層。
- **統合判定ルール例（すべて「候補」であり確定不能時は `unknown` / `unconfirmed` とする）:**
  - 豆の画像 ＋ 重量増加 ＋ 安定状態 → `weigh_beans` 候補
  - グラインダー音 ＋ 左領域の動作 → `grinding` 候補
  - `dry_paper` / `wet_paper` ＋ 注湯 ＋ 重量変化（＋後の廃棄または Tare）→ `paper_rinse` / `discard_rinse_water` 候補
  - 粉の投入後 ＋ 最初の抽出用注湯 → `bloom_pour` 候補
  - 注湯停止 ＋ 経過時間 → `bloom_wait` / `brew_wait` 候補
  - 浸漬型ドリッパー（例: HARIO Switch）＋ 閉弁維持 ＋ 開放後の急落下 → `immersion` / `release_valve` 候補
  - ドリッパー取り外し ＋ 重量減少 → `remove_dripper` / 抽出終了候補
- **厳守事項:** ユーザーの抽出手順を固定順序に強制しない。全候補に `confidence`・`evidenceIds`・`recognitionModelVersion` を付与し、`observations.json` に判定根拠を保存する。

---

### 豆袋OCRと専門用語補正

右枠のOCR原文を保存し、コーヒー用語辞書と文字の混同パターンで補正する。複数の撮影フレームで同じ項目の候補が競合した場合はフレームごとに数え、同数の項目は未取得にする。明示されたロースター、商品名、農園などの固有名詞は初見でも記録する。銘柄カタログや地理マスターを使った購入商品検索は行わない。

RECORDの豆情報保存で、OCR結果と異なる値は項目別の訂正ペアとして端末内のセッションに保存する。後続の読み取りでは同じ原文と項目の一致を照合し、訂正先が競合した場合は自動適用を見送る。原文と訂正ペアを扱う現在の補正は辞書方式。実機で蓄積した教師データによる補正モデルの学習・評価は後続作業とする。

## 3. リアルタイム解析と撮影後解析の分離

**最優先事項: 4K・30fps の安定した録画品質。重い AI 推論で録画 FPS を低下させてはならない。**

| 実行タイミング | 実行する処理 | 制約 |
| --- | --- | --- |
| **撮影中（リアルタイム）** | ① 4K・30fps 動画＋音声の録画<br>② BLE スケールテレメトリの記録（Ref 分離・UI 更新 150ms 間引き）<br>③ 必要最小限の器具認識（録画開始前の待機時を優先し、録画中の 3 連写 `takePhoto()` 競合を排除）<br>④ 軽量な動体・注湯検出（導入時のみ） | 負荷が高い場合は**解析頻度のみ下げる**。録画 FPS（30）は絶対に変更しない。 |
| **撮影後（バックグラウンド／オフライン）** | ① 詳細なフレームサンプリング画像解析（器具・内容物状態）<br>② 元動画音声トラックの音響イベント認識<br>③ マルチモーダル工程統合・タイムライン生成<br>④ レシピサマリー・チャプター生成<br>⑤ 将来の新モデルでの過去セッション再解析 | 中断・再実行・失敗からの復旧に対応。ユーザー確定済み（`confirmed` / `edited`）の値を上書きしない。 |

---

## 4. AI 学習・Colab・モデル管理の厳格ルール

### 収録から学習用ZIPの受け渡しまで

最初の目標は、抽出1回分の画像と音声をPCで確認すること。1回分では独立した訓練・検証・テストに分けられない。豆袋のOCR・専門用語補正は、状態・音響モデルの学習とは別に検証する。

1. **撮る** — 実機を横向きに固定し、横から左にミル、中央にドリッパー、右に豆袋を収める。マイクを許可し、重量も検証する場合はTES017を接続する。会話や個人情報の映り込みを避け、豆の計量前から移し替え後まで通して録画する。[12工程の撮影例](./LAUNCH_STATUS.md)の分量は例。実際に行った工程と実測値だけを記録する。
2. **工程を直す** — MEDIAで再生し、対象の「RECORD（データ）」で工程と開始・終了時刻を確認する。誤りは「工程を更新保存」、欠落は「＋ 工程を追加」から「工程を追加保存」。元動画は端末に残す。
3. **正解を付ける** — SETTINGS →「開発者モード（診断・詳細）」→「学習アノテーション」で対象セッションを選ぶ。画像は「ROI抽出」で切り出しを見て状態を選び、音声は「▶ 再生確認」で聞いて種類を選ぶ。まず各1件を確定し、確定数が増えたことを確認する。判別できないものは除外する。工程の保存だけでは個別の正解確認にならない。
4. **書き出す** — 同じ画面の「学習データ収集・Colab書き出し（ローカル専用）」で許諾範囲を選び、同意できる場合に「未同意」を切り替える。「Colab用データセットをローカル出力」→「ZIPを共有・PCへ保存」。ボタンが無効なら確定・修正済み工程が1件以上あるか、同意済みかを確認する。出力対象は自分の複数セッションに及ぶため、共有前に内容を確認する。「検証資料ZIP」は不具合調査用で用途が異なる。
5. **PCで渡す** — AirDropやUSBなどで自分のPCのプロジェクト外へ保存する。ZIP内の `dataset_manifest.json`、`visual_frames.jsonl`、`audio_clips.jsonl`、`process_segments.jsonl` と参照先の画像・WAVを確認する。ローカル点検を依頼する場合は元のZIPを保持し、保存先のパスと対象セッション、気になる誤りを伝える。元動画やZIPをGitに登録しない。
6. **学習に進むとき** — 外部送信に同意した場合のみ、[Colabノートブック](./ml/CoffeeVideoMemo_StateAndAudio_Colab.ipynb)を開き、ZIPをColabのファイル欄にアップロードする。`INPUT_ZIPS` に実際のパス（例 `/content/export_day1.zip`）を列挙し、`REPO_URL` を取得可能なリポジトリに変更するか、コードを `/content/CoffeeVideoMemo` に配置する。`USER_UPLOAD_CONSENT` を確認し、対象タスクと学習モードを選んで実行する。品質監査で不足したクラスは追加収録する。成果物ZIPをPCに保存し、以下の条件で評価する。

### 学習と評価の条件

1. **既存モデルの不要な再学習を行わない:** 実機評価で必要性を確認してから再学習へ進む。
2. **学習実行の必須保存成果物（`ml/runs/<run_id>/` 構成）:**
   実際に学習を実行した場合は、以下を漏れなく `ml/runs/<YYYYMMDD_HHMMSS>_<task>/` に保存する：
   - 学習コード／実行済み Colab ノートブック（出力セル保持）
   - `run_manifest.json`: 実行環境（**Colab 実行 / ローカル実行を明記**）、実行日時、GPU 情報、TensorFlow/Python バージョン、データセット取得元・利用許諾、クラス別件数、訓練/検証/テスト分割方法、学習ハイパーパラメータ、モデル SHA-256、ラベル順、入出力テンソル仕様、前処理仕様
   - `metrics.json`: 学習曲線（epoch 別 train/val loss & accuracy）、テストセットでの Loss / Accuracy / Macro & Per-class Precision・Recall・F1、混同行列
   - `train.log`: 実行ログ
   - 書き出し済み `.tflite` モデル（および実機確認用テスト結果）
3. **完了条件の厳格化:**
   - ノートブックを作成しただけでは「学習完了」としない。
   - モデルファイルを配置しただけでは「推論実装完了」としない。
   - 訓練時と iOS / Android アプリ推論時の「画像正規化・色順序（RGB）・解像度・EXIF 向き補正・ラベル順序・量子化仕様」の一致を自動テスト＋実機同一画像クロスチェックで検証する。
4. **データ分割と品質管理:**
   - **Train / Validation / Held-out Test の 3 分割**を必須化し、`EarlyStopping` に使う `val` と最終評価の `test` を分離する。
   - 同一動画の連続フレームや同一商品の類似画像が train / val / test に跨るデータリークを防止する（撮影セッションID・商品SKU単位のグループ分割）。
   - Web 収集画像は利用条件を確認し、商用配布時は自前撮影・許諾済みサイドビュー実写データ（暗所・遮蔽・背景多様性込み）へ移行する。
5. **プライバシー保護:**
   - ユーザーの動画や音声を、本人の明示的な許可なく外部 AI サービスや学習環境へ送信してはならない。すべての初期推論はオンデバイス完結を原則とする。
