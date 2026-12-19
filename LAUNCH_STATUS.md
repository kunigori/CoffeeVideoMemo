# CoffeeVideoMemo — 実装・実機検証状況＆残課題（LAUNCH_STATUS.md）

> 最終更新: 2026-12-20（第6回レビュー最終品質改善反映・基準コミット `09f6e03` 上に構築）  
> 原則: **根拠のない進捗率（% 表記）を使用しない。** 関数の定義や単体テストの存在だけで機能完了と判断せず、すべての機能を実コードの呼び出し経路・テスト結果・実機検証実績に基づき **実装到達段階（5段階＋未実装/ダミー/確認不能）** と **iOS / Android 実機検証状況**に厳格分離して記録する。  
> **運用方針:** 実機や実データなしで実施可能な改修・品質ゲート・リビジョン統合・実数値 Log-Mel 比較（Python/Swift/Kotlin）・ロールバック付き自動配置・iOSビルド検証は完了。次は新規機能開発を止め、**実機投入・12 工程実写収録・正解ラベル確定・Colab 学習**へ移行する。

---

## 1. 分類定義

### 1.1 実装到達段階（関数定義のみ vs アプリ実経路接続の厳格区別）

| 到達段階 | 定義 |
| --- | --- |
| **実機検証済み** | アプリ実経路に接続済みで、iOS / Android 実機にて期待動作を検証済み |
| **統合テスト済み** | 製品コードの実経路（画面・フック・サービス・リポジトリ）に接続済みで、アプリ経路の統合テストに合格（実機検証は未完了） |
| **アプリ接続済み** | 製品コードの実経路から呼び出されているが、統合テストまたは実機検証が未完了 |
| **単体ロジック実装** | ドメイン関数・単体テストは存在するが、製品コードの実経路への接続が未完了または限定的 |
| **データ契約のみ実装** | 型定義・スキーマ・観測フォーマットのみ定義済み（モデル本体やネイティブ抽出器は未実装/未配置） |
| **ダミー・モック** | UI やサンプルデータのみで実処理がない状態 |
| **未実装** | 実装コードが存在しない |
| **確認不能** | 学習ログ・データセット・実機証跡が存在せず客観的に検証できない状態 |

---

## 2. 機能別の実装到達段階・実機検証状況一覧

### 2.1 カメラ・撮影・ネイティブ制御

| 機能 | 実装到達段階 | iOS 実機検証 | Android 実機検証 | 実呼び出し元・根拠 |
| --- | --- | --- | --- | --- |
| カメラプレビュー・権限要求 | **統合テスト済み** | 未検証（起動確認のみ、網羅試験未実施） | 未検証 | `CameraScreen.tsx` ← `useCameraConfig.ts` |
| 4K・30fps 固定フォーマット選択・録画 | **統合テスト済み** | 未検証 | 未検証 | `CameraScreen.tsx` → `startRecordingSession` / `select30FpsFormat`（30fps厳格固定・実解像度表記・一時MP4は`session.json`確定後に削除） |
| 実 AE ロック（iOS / Android 同一セッション） | **アプリ接続済み** | 未検証 | 未検証 | `CameraScreen.tsx` → `useExposureLock.ts` → `exposureLockService.ts`（単体モック検証済、実機未検証） |
| フリッカー対策 / シャッター速度（`1/50`〜`1/120`） | **未実装（ダミーUI撤去済）** | — | — | 未接続ダミーUIを撤去済。ネイティブ露出時間・アンチバンディング制御を実装するまでUIに出さない |
| 露出補正（EV）・ズーム倍率の永続化 | **統合テスト済み** | 未検証 | 未検証 | `CameraScreen.tsx` / `OptionFlyoutOverlay.tsx` → `appSettingsRepository.ts`（`preferredExposureEv`, `preferredZoom` 再起動復元を統合テスト済） |
| タップ AF / フォーカス | **アプリ接続済み** | 未検証 | 未検証 | `CameraScreen.tsx` → `camera.focus({ x, y })` |
| 音声録音 & マイク未許可時フォールバック | **統合テスト済み** | 未検証 | 未検証 | `CameraScreen.tsx` → `<Camera audio={...} />`・`recordingSync.audioRecorded`（偽オーディオモニター撤去済） |
| 配置ガイド（3領域・存在確認 vs 機種特定の分離） | **統合テスト済み** | 未検証 | 未検証 | `CameraScreen.tsx` → `PlacementGuideOverlay.tsx`（`present_unidentified: ○` / `recognized: ✓` / 録画中自動非表示） |
| 待機中の低負荷自動認識（手動スキャン併存） | **アプリ接続済み** | 未検証 | 未検証 | `CameraScreen.tsx`（`runPrepRecognitionOnce` 4.5s間隔・最大3回・録画開始時即停止・`autoPrepScanEnabled` 永続化） |
| 画面方向制御（撮影横固定 / 他画面縦基本） | **統合テスト済み** | 未検証 | 未検証 | `AppShell.tsx` → `orientationService.ts` / iOS `AppDelegate.swift` / Android `AndroidManifest.xml` |

### 2.2 BLE スケール・計量用途・データ記録・永続化

| 機能 | 実装到達段階 | iOS 実機検証 | Android 実機検証 | 実呼び出し元・根拠 |
| --- | --- | --- | --- | --- |
| TIMEMORE TES017 BLE 接続・デコード・Tare | **統合テスト済み** | 未検証 | 未検証 | `AppShell.tsx` → `useTimemoreScale.ts` → `timemoreScaleService.ts`（タブ切替保持・実機パケット検証はPhase F） |
| 計量用途管理（7状態・`unknown` 初期値・次回非引継ぎ・手動レス両立） | **統合テスト済み** | 未検証 | 未検証 | `useTimemoreScale.ts`（録画開始/終了時に `unknown` へ自動リセット）↔ `CameraScreen.tsx` / `multimodalTimelineEngine.ts`。手動選択あり／なし両経路で12工程フルセッション検証済（判定不能な重量増加は `unknown` 保持・捏造禁止） |
| 1投式 vs 複数投（蒸らし）判定・任意投数状態マシン | **統合テスト済み** | 未検証 | 未検証 | `pourStateMachine.ts` / `brewSession.ts`（1投式を無条件で `bloom_pour` にしない・2投以上で確認） |
| `BrewSession` v2 拡張指標（豆/粉重量・ロス・挽き目・抽出方式・フィルター・水質・抽出液・TDS・抽出率） | **統合テスト済み** | 未検証 | 未検証 | `brewSession.ts` ↔ `RecordMetadataEditor.tsx`（未取得値 `null`・一部注湯量不明時は総注湯量 `null` 確定禁止） |
| 実行時 JSON バリデーション・旧スキーマ移行 | **統合テスト済み** | 未検証 | 未検証 | `brewSessionRepository.ts` → `migrateBrewSession` → `validateBrewSessionRuntime`（不正イベント配列・未対応将来スキーマ `3.0.0` を安全拒否） |
| 再解析・集計一元再計算（部分再解析保護・種別変更重複防止） | **統合テスト済み** | 未検証 | 未検証 | `mergeReanalysisIntoSession` / `recalculateSessionAggregates`（豆/粉重量・グラインド時間・リンス水量・蒸らし時間・抽出時間・総注湯量・注湯回数・比率を再計算、ユーザー確定値保護） |
| ローカル永続保存・競合保護・チェックポイント復旧 | **統合テスト済み** | 未検証 | 未検証 | `CameraScreen.tsx` / `BottomBrewHud.tsx` / `AppShell.tsx` → `patchBrewSession`（動画/テレメトリ保存失敗時に「保存済」「保存完了」と偽表示しない・新規撮影開始時に過去解析がUI上書きしない・重複解析排他・解析中削除で復活しない・`analysis_job.json`保存失敗を`recoverable: false`へ反映） |
| `coffee-master/` 正規化マスタ＆検証スクリプト | **単体ロジック実装** | — | — | 193ロースター・227拠点・83産地・8商品・30国。`npm run validate:master` PASS（商品数は8件のみ） |

### 2.3 オンデバイス AI 認識・撮影後解析・学習基盤（完全オフライン・外部 API 不使用）

| 機能 | 実装到達段階 | iOS 実機検証 | Android 実機検証 | 実呼び出し元・根拠 |
| --- | --- | --- | --- | --- |
| 豆袋 OCR & `coffee-master/` 照合 | **アプリ接続済み** | 未検証 | 未検証 | `CameraScreen.tsx` → `beanOcrService.ts` → `beanMatcher.ts`（Android ML Kit 日本語依存＆EXIF 補正追加済） |
| 器具識別 TFLite（`mill` / `dripper` 既存2モデル維持） | **アプリ接続済み** | 未検証 | 未検証 | `CameraScreen.tsx` / `postCaptureAnalysisService.ts` → `equipmentInferenceService.ts` → iOS `EquipmentTFLiteBridge.swift` / Android `CameraViewModule`（SHA-256・Xcode登録検証済） |
| 初版 TFLite モデルの学習精度・再現性 | **確認不能** | 未検証 | 未検証 | `ml/output/*.tflite` は存在するが初版学習ログ・混同行列・データセット一覧が未保存（再学習時は `ml/runs/` 必須） |
| 撮影後AI解析パイプライン（12ステップ・進捗/失敗/中断/再試行/再起動再開・競合保護） | **統合テスト済み** | 未検証 | 未検証 | `CameraScreen.tsx`・`AppShell.tsx`・`LibraryScreen.tsx` → `postCaptureAnalysisService.ts` → `saveSessionObservationsJson()` + `applyPostCaptureReanalysis()` + `patchBrewSession(requireExistingOnDisk: true)`（適応サンプリングで長時間動画終端までカバー・一時JPEG自動削除・未配置モデル時はダミー生成なし） |
| ネイティブ動画フレーム抽出・音声スペクトル抽出・ZIP共有ブリッジ（iOS / Android） | **統合テスト済み（iOS Simulator & iOS Device SDK 署名なしビルド成功・Swift/Kotlin 実コンパイル数値一致検証済 / 実機投入未実施）** | 未検証（iOS Simulator `iphonesimulator27.0` & Device SDK `iphoneos27.0` 署名なし `xcodebuild` ビルド成功、実 iPhone 投入は人間側作業） | 未検証（CI run `50464565705` で検出した `react-native-vision-camera` 4.5.3 の RN 0.88/Kotlin 2.2 非互換 3 箇所を `patches/` で修正済。ローカル実行はディスク空き 2.9GB で Gradle キャッシュ書込上限に到達したため、GitHub Actions Linux CI の `:app:compileDebugKotlin` & `:app:assembleDebug` でビルド検証する構成） | iOS: `MediaAnalysisCore.swift` / `MediaAnalysisBridge.swift` / `.m`（`project.pbxproj`登録済、O(1)ストリーミングLog-Mel・SHA-256検証付き画像再利用・`getBundledModelsStatus`実装済）。Android: `AudioLogMelExtractor.kt`（純粋JVM抽出・実実行数値検証済）/ `MediaAnalysisModule.kt` / `MediaAnalysisPackage.kt`。TS: `mediaAnalysisService.ts` |
| 開発者モード学習データ収集・個別アノテーション・ポータブルZIP共有・統合監査・自動配置・Colab一括学習 | **統合テスト済み（Jest 20スイート/130テスト + Python 8統合テスト + Python/Swift/Kotlin 実数値Log-Melテスト全PASS）** | 未検証 | 未検証 | `trainingAnnotationRepository.ts`（v2.1.0・単調増加 `revision`・`deleted` 状態）/ `trainingDatasetExportService.ts`（`annotation_tombstones.jsonl`・`dataOrigin`・per-sample `licenseInfo`・再抽出SHA-256不一致時の `reconfirmationRequired`）/ `ml/train_coffee_models.py`（順序不変マージ・Tombstone復活防止・同一ハッシュ競合報告・実JPEGデコード/WAV実長検証・モダリティ分離停止・3ティア採用ゲート）/ `scripts/deploy_trained_models.py`（事前検証・ステージング・途中失敗時ロールバック・NaN/Inf拒否・重複ID拒否）/ `ml/run_colab_pipeline.py`（終了状態7区分・`hasDeployableArtifacts`）& `ml/CoffeeVideoMemo_StateAndAudio_Colab.ipynb` |
| 開発者モード実機検証プリフライト（12項目）＆検証資料バンドル出力 | **統合テスト済み** | 未検証 | 未検証 | `SettingsScreen.tsx`（開発者モード内）→ `verificationBundleExportService.ts`（12項目プリフライト一括表示＋`modelProvenance`・`syncInfo`含む全ファイルZIP化・同意付き元動画同梱・外部自動送信ゼロ） |
| 器具・内容物の状態認識（9状態 TFLite 推論ランタイム / モデル本体） | **4状態推論ランタイム実装・iOSビルド通過（テスト専用FlatBuffer契約＆ロールバック検証済） / 製品モデル本体未学習・未配置** | 未検証 | 未検証 | iOS `MediaAnalysisBridge.swift`・Android `MediaAnalysisModule.kt` に 4 状態ランタイム（`inferred`/`model-not-bundled`/`incompatible-model`/`inference-failed`・全フレーム失敗検出・`model_manifest.json` 来歴追跡）実装済。**実キッチン撮影データ 0 件のため製品 `.tflite` 本体は未学習・未配置** |
| 音響イベント認識（8クラス Log-Mel DS-CNN 正式採用 / 推論ランタイム / モデル本体） | **4状態推論ランタイム実装・Python↔Swift↔Kotlin 実数値Log-Mel一致検証済（`maxAbsDiff<=1.62e-5`） / 製品モデル本体未学習・未配置** | 未検証 | 未検証 | 初期製品版は `Log-Mel DS-CNN` (`[1,96,64,1]->[1,8]`) に統一（`yamnet_end2end` は実験専用・自動配置ブロック済）。`scripts/verify_logmel_parity.py` で Python・実コンパイル Swift (`MediaAnalysisCore.swift`)・実コンパイル Kotlin (`AudioLogMelExtractor.kt`) の 3 実装を同一 PCM（無音/短時間/多音+ノイズ/65秒/44.1kHzステレオ/48kHz/非ゼロPTS）で数値比較済（ローカル TF 未導入のため `tensorflow_training_fn` は `SKIPPED` 明示）。**実キッチン録音データ 0 件のため製品 `.tflite` 本体は未学習・未配置** |

### 2.4 MEDIA / RECORD / MAP / SETTINGS

| 機能 | 実装到達段階 | iOS 実機検証 | Android 実機検証 | 実呼び出し元・根拠 |
| --- | --- | --- | --- | --- |
| MEDIA 原本 MP4 実再生・非破壊オーバーレイ・チャプター・ハイライト | **統合テスト済み** | 未検証 | 未検証 | `LibraryScreen.tsx` → `StaggerPlaybackOverlay.tsx` / `BrewCurveChart.tsx` / `brewVideoEdits.ts` |
| RECORD 24種工程タイムライン編集（追加/種別変更/開始終了時刻/論理削除）＆動画再生位置連動 | **統合テスト済み** | 未検証 | 未検証 | `LibraryScreen.tsx`（再生位置連動バー・再解析ボタン）→ `RecordMetadataEditor.tsx` → `addProcessEventByUser` / `updateProcessEventByUser` / `deleteProcessEventByUser` / `updateSessionExtendedDetails` |
| オフライン動画書き出し合成 | **アプリ接続済み（iOSのみ） / 未実装（Android）** | 未検証 | 未実装 | iOS は `AVVideoCompositionCoreAnimationTool`＋`ph://` 解決済。Android は UI 上で未対応を正直に表示 |
| MAP（ロースター / 農園・拠点ピン切替） | **統合テスト済み** | 部分確認（Apple Maps フォールバック確認済、Google Maps 未検証） | 未検証 | `MapScreen.tsx` → `mapProjection.ts`（ID基準統計・デモ公開記録明示） |
| 公開設定・Wi-Fi 自動アップロードキュー | **ダミー・モック** | — | — | ローカル JSON の状態切替のみ。バックエンド未構築 |
| SETTINGS & 開発者診断ログ | **統合テスト済み** | 未検証 | 未検証 | `SettingsScreen.tsx`（ユーザー設定と開発者モード分離） |

---

## 3. 未実施・引き継ぎ残課題（次チャット必読）

1. **iOS / Android 実機ビルド・実機通し検証（未実施 — Phase F）:**
   - iOS Xcode 実機ビルドおよび Android（JDK 21 環境）Gradle 実機ビルドでの `MediaAnalysisBridge` 動作、`ph://` / `content://` 解決、実 AE ロック、4K・30fps 固定録画の実測 FPS・発熱・バッテリー、TES017 BLE 実パケット、音声・動画 PTS・BLE 同期、豆 OCR、TFLite 器具認識、MEDIA 再生・iOS 書き出し、Google Maps 実タイル描画。
2. **実撮影コーヒー動画での 12 工程評価＆独立 AI モデル学習（`ml/runs/` 保存必須）:**
   - **器具・内容物状態認識（9 状態）:** 実機横画面の実撮影データ 0 件のため未学習（開発者モードで収録・個別正解ラベル確定後、`ml/run_colab_pipeline.py --tasks visual` または `ml/train_coffee_models.py --task visual_state --mode production_full` を実行）。
   - **音響イベント認識（8 クラス・`Log-Mel DS-CNN` 正式採用）:** 実環境での電動/手挽きグラインダー・注湯・リンス廃棄・会話/BGM 入り録音データ 0 件のため未学習（開発者モードで収録・個別正解ラベル確定後、`ml/run_colab_pipeline.py --tasks audio` または `ml/train_coffee_models.py --task audio_event --backbone logmel_dscnn --mode production_full` を実行）。
   - **既存透明樹脂ドリッパー再チューニング＆商用データ移行:** `cafec_flower` / `april_plastic_brewer` の実写追加＋商用許諾済みデータへの完全置換。
3. **Android オフライン動画書き出し合成（Media3 Transformer 等）:**
   - 未実装。実装完了まで Android UI 上で未対応表示を維持する。

---

## 4. 人間が実施すべき作業（AI だけでは完結できない項目）

1. **実機ビルド環境整備＆実機投入:**
   - **iOS:** Xcode で `ios/CoffeeVideoMemo.xcworkspace` を開き（必要に応じ `pod install`）、署名設定のうえ実 iPhone へビルド・インストールして実機検証を実施。
   - **Android:** **JDK 21**（Android Studio 同梱 JBR 21 推奨）と `ANDROID_HOME`、および十分なディスク空き容量を確保し、`cd android && ./gradlew :app:assembleDebug` で Debug APK をビルド・実 Android 端末へインストールして検証。
2. **実撮影 12 工程コーヒー動画の収録と検証（TES017 実機接続）:**
   - 実際のキッチン環境で「豆15g計量 → グラインド → ペーパーセット → 120gリンス → リンス水廃棄 → 粉投入 → Tare → 蒸らし → 合計250g注湯 → 落ち切り → ドリッパー取り外し → 移し替え」を**手動用途選択あり／なし**でそれぞれ撮影し、実音声（会話・環境音含む）と BLE ログ・`observations.json`・集計結果を実機確認。
3. **商用利用可能な自前データセット収集・個別アノテーション確定・Colab 学習実行:**
   - 複数の抽出セッションを撮影 → RECORD 画面で工程区間を確定 → SETTINGS 開発者モードで画像・音声の個別正解ラベルを確定して ZIP 出力 → 本人同意のもと Colab で `ml/CoffeeVideoMemo_StateAndAudio_Colab.ipynb`（`ml/run_colab_pipeline.py`）を実行 → ローカル PC で `python3 scripts/deploy_trained_models.py --run-dir ml/runs/<run_id> --adoption-tier personal_kitchen` を実行して両 OS へ自動配置＆再ビルド。
4. **Google Maps API キー発行＆ストア公開準備:**
   - Google Cloud Console で Maps SDK for iOS / Android を有効化し設定。Xcode Signing / Apple Developer Program / Google Play Console / プライバシーポリシー・利用規約の準備。
