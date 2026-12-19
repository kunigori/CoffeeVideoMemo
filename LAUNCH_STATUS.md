# CoffeeVideoMemo — 実装・実機検証状況＆残課題（LAUNCH_STATUS.md）

> 最終更新: 2026-12-19（基準コミット: `87e0ddb22250a0fc63287c3baf76c698e815ad76`）  
> 原則: **根拠のない進捗率（% 表記）を使用しない。** すべての機能を実コード・実行経路・成果物・テスト結果に基づき **6 分類**し、**実装状況**と **iOS / Android 実機検証状況**を厳格に分離して記録する。

---

## 1. 分類定義

| 分類 | 定義 |
| --- | --- |
| **実装・実機検証済み** | コード実装が完了し、実機（iOS / Android）で期待動作を検証済み |
| **実装済み・実機未検証** | 本番想定の実装およびユニットテストはあるが、実機での通し検証が未完了 |
| **部分実装** | 一部のみ動作・重大な欠陥・片 OS のみ・仕様未達がある状態 |
| **ダミー・モック** | UI やサンプルデータのみで実処理がない、または固定値・ハードコードで動作している状態 |
| **未実装** | 実装コードが存在しない |
| **確認不能** | 証跡（ログ・データセット・実機等）が存在せず客観的に検証できない状態 |

---

## 2. 機能別の実装状況・実機検証状況一覧

### 2.1 カメラ・撮影・ネイティブ制御

| 機能 | 分類 | iOS 実機検証 | Android 実機検証 | コード検証済みの実態・根拠 |
| --- | --- | --- | --- | --- |
| カメラプレビュー・権限要求 | **実装済み・実機未検証** | 未検証（起動確認のみ、網羅試験未実施） | 未検証 | `useCameraConfig.ts`, `CameraScreen.tsx`。権限拒否・30fps 非対応時の UI 分岐あり |
| 4K・30fps 固定フォーマット選択・録画 | **実装済み・実機未検証** | 未検証 | 未検証 | `select30FpsFormat` は 30fps 厳格固定。Phase B で一時 MP4 実削除・マイク権限なし時の映像のみ録画記録・実測 `videoMetrics` 反映を実装、Phase C で `formatActualCameraFormatBadge` による実解像度表記（1080p時に `"4K"` と偽表示しない）を実装済 |
| 実 AE ロック（iOS / Android 同一セッション） | **実装済み・実機未検証** | 未検証 | 未検証 | ネイティブ実装＋7状態管理＋パッチ欠落ハンク修復（`--fuzz=0`）＆2モード録画（`auto-vision-ae-locked` / `standard-manual`）＋録画前自動AEロック設定の永続化を実装済。実機検証は Phase F |
| フリッカー対策 / シャッター速度（`1/50`〜`1/120`） | **未実装（ダミーUI撤去済）** | — | — | Phase C で未接続のダミー UI を完全撤去（ネイティブ露出時間・アンチバンディング制御を実装するまで UI に出さない方針を遵守） |
| 露出補正（EV） | **実装済み・実機未検証** | 未検証 | 未検証 | Phase C で `-2.0〜+2.0 EV` 選択 UI を `<Camera exposure={clampedExposure} />` へ実接続し、`appSettingsRepository` へ永続化済 |
| タップ AF / フォーカス・ズーム | **実装済み・実機未検証** | 未検証 | 未検証 | Phase C でビューファインダータップによる `camera.focus({ x, y })`＋フォーカスリングおよびズーム倍率 (`1x/1.5x/2x`) を `<Camera zoom={clampedZoom} />` へ実接続済 |
| 音声録音 & オーディオモニター | **実装済み・実機未検証** | 未検証 | 未検証 | Phase C で偽 `AUDIO MONITOR`（`−18 dB`）を完全撤去し、実動作する音声録音 ON/OFF トグル（永続化）とマイク未許可時の映像のみ録画・`MIC OFF` 明示表示を実装済 |
| 配置ガイド（3領域） | **実装済み・実機未検証** | 未検証 | 未検証 | Phase C で `PlacementGuideOverlay` と OCR/TFLite を単一座標 `PLACEMENT_GUIDE_ZONES` へ統一。細い L 字コーナーガイド・5状態表現（成功後 2.5s で減光）・録画中自動非表示を実装済 |
| 画面方向制御（撮影横固定 / 他画面縦基本） | **実装済み・実機未検証** | 未検証 | 未検証 | Phase C で `orientationService.ts`・iOS `Info.plist` / `AppDelegate.swift`・Android `AndroidManifest.xml`・ネイティブ `setOrientationPolicy`・縦向き下部ナビバー対応を実装済（実機回転検証は Phase F） |
| 設定値の永続化 | **実装済み・実機未検証** | 未検証 | 未検証 | Phase B/C で全カメラ設定・初回オンボーディング完了・Wi-Fi設定を `appSettingsRepository.ts` へ永続化し、`AppShell` 上位管理でタブ切替・再起動後も保持（BLE スケール接続も `AppShell` へ昇格しタブ切替で切断されない） |

### 2.2 BLE スケール・データ記録・永続化

| 機能 | 分類 | iOS 実機検証 | Android 実機検証 | コード検証済みの実態・根拠 |
| --- | --- | --- | --- | --- |
| TIMEMORE TES017 BLE 接続・デコード・Tare | **部分実装** | 未検証 | 未検証 | GATT 0xFFF0 実装済。Phase B で `isStable`・電池残量・`tare_request/tare_ack`・BLE 切断 `data_gap` の `telemetry.jsonl` 記録および疑似 `t=0` 1投生成の撤去を完了。タブ切替時の BLE 保持は Phase C、実機パケット検証は Phase F |
| 注湯状態マシン・工程タイムライン | **実装済み・実機未検証** | 未検証 | 未検証 | Phase B で固定3ステージ上限を撤廃し、1投〜5投以上・リンス分離（120g除外）・リンス省略・浸漬（`immersion` + `release_valve`）・注湯中 Tare 保護・ドリッパー取外しによる抽出終了確定・`data_gap` 記録を実装＆単体テスト合格 |
| `BrewSession` レシピ・集計精度 | **実装済み・実機未検証** | 未検証 | 未検証 | Phase B で `schemaVersion: "2.0.0"` へ刷新。15g/92℃既定値捏造・`maxWeight` 流用・録画終了=抽出終了を撤廃し、`TrackedValue<T>`・24種 `ProcessEvent`・`targetRecipe` vs `actualSummary`・`SessionBeanSnapshot`・`editHistory`・再解析保護（`mergeReanalysisIntoSession`）を実装＆15必須テストケース合格 |
| 時刻同期（映像 PTS・音声・BLE） | **部分実装** | 未検証 | 未検証 | Phase B で `recordingSync`（`recButtonPressedMonotonicMs` / `nativeRecordingStartedMonotonicMs` / `syncPrecision`）と実測 `videoMetrics.durationMs` 反映を実装。実映像先頭 PTS の精密補正は Phase D/F |
| ローカル JSON サイドカー永続化・復旧 | **実装済み・実機未検証** | 未検証 | 未検証 | Phase B で本番 `memory-fallback` 禁止（`unavailable` エラー送出）・Android 原子的書込・破損 JSON 診断レポート・`migrateBrewSession`（v1→v2 ロスレス移行）・相対パス解決・同一 `sessionId` 直列書込・iOS `ph://` / Android `content://` 読み出し対応を実装＆単体テスト合格 |
| `coffee-master/` 正規化マスタ＆検証スクリプト | **実装済み・実機未検証** | — | — | 193ロースター・227拠点（全件 OSM 座標付与済）・83産地・8商品・30国。`npm run validate:master` PASS。ただし商品数は 8 件のみ |

### 2.3 AI 認識・学習基盤（完全オンデバイス・外部 API 不使用）

| 機能 | 分類 | iOS 実機検証 | Android 実機検証 | コード検証済みの実態・根拠 |
| --- | --- | --- | --- | --- |
| 豆袋 OCR & `coffee-master/` 照合 | **実装済み・実機未検証** | 未検証 | 未検証 | TS 側の多フレーム集約・合成推論テスト済。Phase C で録画開始直後の 3 連写競合を撤廃、Phase D で Android `build.gradle` に `com.google.mlkit:text-recognition-japanese:16.0.1` と EXIF 回転補正を追加済 |
| 器具識別 TFLite（`mill` / `dripper`） | **実装済み・実機未検証** | 未検証 | 未検証 | Phase D で iOS `project.pbxproj` へ 2 本の `.tflite` を Copy Bundle Resources 登録＋アプリ本体ターゲット側 `EquipmentTFLiteBridge.swift/.m`（`TensorFlowLiteSwift` 実リンク）を新設、Android に EXIF 回転補正を追加、`verify_tflite_models.py` で両 OS の SHA-256・Xcode 登録を自動検証済 |
| 初版 TFLite モデルの学習精度・再現性 | **確認不能** | 未検証 | 未検証 | `ml/output/*.tflite` は存在するが初版の学習ログ・混同行列・データセット一覧がディスクに未保存。Phase D で `ml/runs/README.md` と `verify_tflite_models.py` 契約検証を整備。再学習時は `ml/runs/` へ全成果物保存必須（Web 収集画像は商用許諾なし） |
| 器具・内容物の状態認識（ペーパー/粉/注湯等） | **部分実装（契約・統合層のみ）** | 未検証 | 未検証 | Phase D で 9 状態契約（`DRIPPER_VISUAL_STATES` / `observations.json`）と工程統合接続を実装。専用オンデバイス学習モデル（`.tflite`）本体は実機撮影データ収集後に学習予定 |
| 音響イベント認識（グラインダー/注湯等） | **部分実装（契約・統合層のみ）** | 未検証 | 未検証 | Phase D で 8 クラス契約（`AUDIO_EVENT_CLASSES` / マイク未許可時 `unavailable` 扱い）と工程統合接続を実装。専用オンデバイス音響分類モデル本体は実機音声データ収集後に学習予定 |
| マルチモーダル工程統合・撮影後再解析 | **実装済み・実機未検証** | 未検証 | 未検証 | Phase D で完全オフラインの純粋 TS 統合エンジン（`multimodalTimelineEngine.ts`）と `observations.json` 永続化・ユーザー修正保護再解析（`applyPostCaptureReanalysis`）を実装＆単体テスト合格 |

### 2.4 MEDIA / RECORD / MAP / SETTINGS

| 機能 | 分類 | iOS 実機検証 | Android 実機検証 | コード検証済みの実態・根拠 |
| --- | --- | --- | --- | --- |
| MEDIA 原本 MP4 実再生・非破壊オーバーレイ | **実装済み・実機未検証** | 未検証 | 未検証 | Phase E でメモ保存時の再生位置リセットバグ修正、`<Video onLoad>` 初期シーク整合、24 種工程チャプタージャンプ、ハイライト再生（不要区間スキップ）、自動レシピ要約生成、グラフ実動画長同期・ゼロ値誇張修正を実装＆テスト合格 |
| RECORD 事後修正・拠点ピン切替 | **実装済み・実機未検証** | 未検証 | 未検証 | Phase E で焙煎日・購入日・ロット編集（`beanSnapshot`・`editHistory`）、小数秒対応の投数編集、24 種工程タイムライン表示＆再解析保護付き論理削除、1〜5★評価 UI を実装＆テスト合格 |
| オフライン動画書き出し合成 | **部分実装（iOS 実装済・実機未検証 / Android 未実装）** | 未検証 | 未実装 | iOS は `AVVideoCompositionCoreAnimationTool`＋`ph://` 解決修復済（実機未検証）。Phase E で Android UI は未対応バッジ表示へ変更し、未実装機能を動作するように誤表示しない仕様へ修正済 |
| MAP（ロースター / 農園・拠点ピン切替） | **部分実装** | 部分確認（Apple Maps フォールバック導入済、Google Maps 未検証） | 未検証 | iOS は API キー未設定時 Apple Maps へ安全フォールバック。Phase E で ID 基準の遍歴統計集計と `COMMUNITY_PUBLIC_SESSIONS` のデモ明示表示を実装。Android Google Maps API キー実機確認は Phase F |
| 公開設定・Wi-Fi 自動アップロードキュー | **ダミー・モック** | — | — | ローカル JSON の状態切替のみ。バックエンド・実アップロード処理なし（Phase F 完了後まで凍結） |
| SETTINGS & 開発者診断ログ | **実装済み・実機未検証** | 未検証 | 未検証 | Phase C で「ユーザー設定（永続化）」と「開発者モード（折りたたみ配下の診断ログ・ストレージ・モデル詳細）」を分離し、縦画面レスポンシブ対応と TES017 接続操作を追加済 |

---

## 3. 未実施・引き継ぎ残課題（次チャット必読）

1. **Phase B〜E の段階的再設計・改修（[IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) 参照）:**
   - パッチ同期欠落修復、iOS TFLite バンドル/Pod 参照修復、Android ML Kit 依存/EXIF 補正追加
   - 既定値捏造（15g / 92℃ / maxWeight / 録画終了=抽出終了）撤廃と `BrewSession` v2（24種工程イベント・来歴・原子的永続化・相対パス・旧 JSON 移行）
   - Camera First / Video First / Silent AI / Neon Minimal UI 改善（ダミー AUDIO MONITOR・ダミーフリッカー・偽デフォルト表示の撤去）と画面方向制御
   - 4系統 AI 認識（器具・状態・音響・マルチモーダル）と撮影後解析
2. **iOS / Android 実機ビルド・実機通し検証（未実施 — Phase F）:**
   - 実 AE ロック、4K・30fps 固定録画の実測 FPS・発熱・バッテリー、TES017 BLE 実パケット、音声・動画 PTS・BLE 同期、豆 OCR、TFLite 器具/状態/音響認識、MEDIA 再生・書き出し、Google Maps 実タイル描画。
3. **透明樹脂ドリッパーの再チューニング＆商用データセット移行:**
   - 初版 `dripper_classifier.tflite`（Web 画像ベース・学習証跡未保存）について、実機サイドビュー実写を各クラス追加して `ml/runs/` 成果物保存付きで再学習し、商用配布時は自前撮影・利用許諾済み画像へ差し替えること。
4. **Android オフライン動画書き出し合成（Media3 Transformer 等）:**
   - 未実装。実装完了まで Android UI 上で実行可能のように表示しない。

---

## 4. 人間が実施すべき作業（AI だけでは完結できない項目）

1. **Google Maps API キー発行・設定:** Google Cloud Console で Maps SDK for iOS / Android を有効化し、iOS `Info.plist` / Android `gradle.properties` へ設定（キー制限・課金アラート込み）。
2. **Apple / Google 署名・ストア準備:** Xcode Signing（Team / Bundle ID）、Apple Developer Program / Google Play Console、アプリアイコン、プライバシーポリシー・利用規約。
3. **実機ハードウェア試験:** 実 iPhone / Android ＋ TIMEMORE TES017 ＋ 実ドリッパー/ミル/豆袋での連続録画・BLE 実パケット・認識精度確認。
4. **商用利用可能な自前データセット撮影:** 横向き撮影環境・暗所・遮蔽物込みでの器具・状態・音声データの収集。
