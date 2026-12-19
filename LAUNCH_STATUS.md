# CoffeeVideoMemo — 実装・実機検証状況＆残課題（LAUNCH_STATUS.md）

> 最終更新: 2026-12-19（第2回コードレビュー追加改修反映）  
> 原則: **根拠のない進捗率（% 表記）を使用しない。** 関数の定義や単体テストの存在だけで機能完了と判断せず、すべての機能を実コードの呼び出し経路・テスト結果・実機検証実績に基づき **実装到達段階（5段階＋未実装/ダミー/確認不能）** と **iOS / Android 実機検証状況**に厳格分離して記録する。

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
| 計量用途管理（7状態・`unknown` 初期値・非抽出分離） | **統合テスト済み** | 未検証 | 未検証 | `useTimemoreScale.ts`（初期値 `unknown`）↔ `CameraScreen.tsx` / `TopStatusHud.tsx` / `BottomBrewHud.tsx` で `setWeighingContext()` 実接続。`unknown` / `beans` / `rinse_water(120g)` を本抽出 `250g` から分離することをアプリ実経路統合テスト済 |
| 1投式 vs 複数投（蒸らし）判定・任意投数状態マシン | **統合テスト済み** | 未検証 | 未検証 | `pourStateMachine.ts` / `brewSession.ts`（1投式を無条件で `bloom_pour` にしない・2投以上で確認） |
| `BrewSession` v2 拡張指標（豆/粉重量・ロス・挽き目・抽出方式・フィルター・水質・抽出液・TDS・抽出率） | **統合テスト済み** | 未検証 | 未検証 | `brewSession.ts` ↔ `RecordMetadataEditor.tsx`（未取得値 `null`・一部注湯量不明時は総注湯量 `null` 確定禁止） |
| 実行時 JSON バリデーション・旧スキーマ移行 | **統合テスト済み** | 未検証 | 未検証 | `brewSessionRepository.ts` → `migrateBrewSession` → `validateBrewSessionRuntime`（不正イベント配列・未対応将来スキーマ `3.0.0` を安全拒否） |
| 再解析・集計一元再計算（部分再解析保護・種別変更重複防止） | **統合テスト済み** | 未検証 | 未検証 | `mergeReanalysisIntoSession` / `recalculateSessionAggregates`（豆/粉重量・グラインド時間・リンス水量・蒸らし時間・抽出時間・総注湯量・注湯回数・比率を再計算、ユーザー確定値保護） |
| ローカル永続保存・競合保護・チェックポイント復旧 | **統合テスト済み** | 未検証 | 未検証 | `CameraScreen.tsx` → `saveBrewSession` / `patchBrewSession` / `saveSessionTelemetryJsonl` / `saveSessionTelemetryCheckpoint`（保存中/保存完了UI分離・テレメトリ保存失敗時に `flushed` にしない・保存中のユーザー編集を失わない・一時動画は永続記録後に削除） |
| `coffee-master/` 正規化マスタ＆検証スクリプト | **単体ロジック実装** | — | — | 193ロースター・227拠点・83産地・8商品・30国。`npm run validate:master` PASS（商品数は8件のみ） |

### 2.3 オンデバイス AI 認識・撮影後解析・学習基盤（完全オフライン・外部 API 不使用）

| 機能 | 実装到達段階 | iOS 実機検証 | Android 実機検証 | 実呼び出し元・根拠 |
| --- | --- | --- | --- | --- |
| 豆袋 OCR & `coffee-master/` 照合 | **アプリ接続済み** | 未検証 | 未検証 | `CameraScreen.tsx` → `beanOcrService.ts` → `beanMatcher.ts`（Android ML Kit 日本語依存＆EXIF 補正追加済） |
| 器具識別 TFLite（`mill` / `dripper` 既存2モデル維持） | **アプリ接続済み** | 未検証 | 未検証 | `CameraScreen.tsx` / `postCaptureAnalysisService.ts` → `equipmentInferenceService.ts` → iOS `EquipmentTFLiteBridge.swift` / Android `CameraViewModule`（SHA-256・Xcode登録検証済） |
| 初版 TFLite モデルの学習精度・再現性 | **確認不能** | 未検証 | 未検証 | `ml/output/*.tflite` は存在するが初版学習ログ・混同行列・データセット一覧が未保存（再学習時は `ml/runs/` 必須） |
| 撮影後AI解析パイプライン（12ステップ・進捗/失敗/中断/再試行/再起動再開） | **統合テスト済み** | 未検証 | 未検証 | `CameraScreen.tsx`・`AppShell.tsx`・`LibraryScreen.tsx` → `postCaptureAnalysisService.ts` → `saveSessionObservationsJson()` + `applyPostCaptureReanalysis()` + `patchBrewSession()`（未配置モデル時はダミー生成なし） |
| 器具・内容物の状態認識（9状態モデル本体） | **データ契約のみ実装** | 未検証 | 未検証 | `DRIPPER_VISUAL_STATES`・`mediaAnalysisService.ts`・`postCaptureAnalysisService.ts` 接続済。**学習用実画像データ 0 件のため専用 `.tflite` モデル本体は未学習・未配置**（ダミー生成禁止） |
| 音響イベント認識（8クラス・周波数特徴分類器 / 学習モデル本体） | **統合テスト済み（周波数特徴分類器・パイプライン） / データ契約のみ実装（専用TFLiteモデル本体・ネイティブ音声抽出器）** | 未検証 | 未検証 | `classifyAudioEventsFromSpectralFrames`（帯域比・重心・平坦度・周期性）を `postCaptureAnalysisService.ts` へ接続・グラインド開始/終了イベント生成を統合テスト済。**学習用実音声データ 0 件のため専用 `.tflite` モデル本体およびネイティブ音声抽出ブリッジは未実装** |
| ネイティブ動画フレーム抽出・音声スペクトル抽出ブリッジ | **未実装（TS境界・フォールバック接続済）** | 未実装 | 未実装 | `mediaAnalysisService.ts` にネイティブ呼び出し境界を定義済。実機フレーム/音声抽出の Swift / Kotlin 実装は次段階（未リンク時はダミー生成せず `available: false` で安全動作） |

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
   - 実 AE ロック、4K・30fps 固定録画の実測 FPS・発熱・バッテリー、TES017 BLE 実パケット、音声・動画 PTS・BLE 同期、豆 OCR、TFLite 器具認識、MEDIA 再生・iOS 書き出し、Google Maps 実タイル描画。
2. **ネイティブ撮影後メディア抽出ブリッジの実装（Swift / Kotlin）:**
   - `AVAssetImageGenerator` / `AVAssetReader`（iOS）および `MediaMetadataRetriever` / `MediaExtractor` + FFT（Android）による動画フレーム抽出・音声スペクトル特徴抽出を `mediaAnalysisService.ts` の境界へ接続。
3. **独立 AI モデルの学習データ収集・学習・評価（`ml/runs/` 保存必須）:**
   - **器具・内容物状態認識（9 状態）:** 実機サイドビュー実写データ 0 件のため未学習（詳細は [RECOGNITION.md](./RECOGNITION.md) §2.2）。
   - **音響イベント認識（8 クラス）:** 実機音声データ 0 件のため未学習（詳細は [RECOGNITION.md](./RECOGNITION.md) §2.3）。
   - **既存透明樹脂ドリッパー再チューニング＆商用データ移行:** `cafec_flower` / `april_plastic_brewer` の実写追加＋商用許諾済みデータへの完全置換。
4. **Android オフライン動画書き出し合成（Media3 Transformer 等）:**
   - 未実装。実装完了まで Android UI 上で未対応表示を維持する。

---

## 4. 人間が実施すべき作業（AI だけでは完結できない項目）

1. **Google Maps API キー発行・設定:** Google Cloud Console で Maps SDK for iOS / Android を有効化し、iOS `Info.plist` / Android `gradle.properties` へ設定。
2. **Apple / Google 署名・ストア準備:** Xcode Signing、Apple Developer Program / Google Play Console、アプリアイコン、プライバシーポリシー・利用規約。
3. **実機ハードウェア試験:** 実 iPhone / Android ＋ TIMEMORE TES017 ＋ 実ドリッパー/ミル/豆袋での連続録画・BLE 実パケット・認識精度確認。
4. **商用利用可能な自前データセット撮影・録音:** 横向き撮影環境での器具・9 状態映像・8 クラス音声データの収集。
