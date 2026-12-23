# CoffeeVideoMemo — 段階的改修計画（IMPLEMENTATION_PLAN.md）

> 最終更新: 2026-12-19（基準コミット: `87e0ddb22250a0fc63287c3baf76c698e815ad76`）  
> 位置づけ: Phase A〜F の実装順序、対象ファイル、依存関係、受け入れ条件、必須テストケースの**単一の正本**。  
> 関連文書: [AGENTS.md](./AGENTS.md) / [ARCHITECTURE.md](./ARCHITECTURE.md) / [UIUX.md](./UIUX.md) / [DATA_SCHEMA.md](./DATA_SCHEMA.md) / [RECOGNITION.md](./RECOGNITION.md) / [LAUNCH_STATUS.md](./LAUNCH_STATUS.md)

---

## 1. 全体フェーズと依存関係

```mermaid
flowchart LR
    A["Phase A<br/>現状調査・設計確定"] --> B["Phase B<br/>記録基盤・データ構造"]
    B --> C["Phase C<br/>UI/UX改善・画面方向"]
    B --> D["Phase D<br/>AI工程認識 (4系統)"]
    C --> E["Phase E<br/>MEDIA・編集・MAP反映"]
    D --> E
    E --> F["Phase F<br/>iOS/Android実機検証"]
```

- コミュニティ機能、クラウド処理、YouTube 自動投稿等の新規開発は **Phase F 完了後**まで着手しない。
- 各フェーズの開始は前段の受け入れ条件（およびユーザー承認）を満たしてから進める。

---

## 2. フェーズ別詳細計画

### Phase A：現状調査と設計の確定（今回実施分）
- **目的:** 実コード・ネイティブ・ML 成果物・テスト・ドキュメントの完全棚卸しと設計書一式の確定。大規模コード変更は行わない。
- **対象ファイル:** `AGENTS.md`, `ARCHITECTURE.md`, `UIUX.md`, `DATA_SCHEMA.md`, `RECOGNITION.md`, `IMPLEMENTATION_PLAN.md`, `LAUNCH_STATUS.md`, `README.md`（文書リンク整合のみ）。
- **受け入れ条件:**
  - Git コミット ID 記録、全機能の 6 分類監査、現行データ構造・AI 実態・矛盾箇所の特定完了。
  - 7 設計書一式の矛盾・重複解消、根拠なき進捗率の撤廃。
  - ユーザーによる改修計画および AE ロック通常録画モード提案の承認。

---

### Phase B：記録基盤とデータ構造（最優先実装）
- **目的:** 偽実測値（15g / 92℃ / maxWeight / 録画終了＝抽出終了）の撲滅、24種工程イベントスキーマ v2.0.0 導入、保存障害対策、ネイティブパッチ破損の修復。
- **依存:** Phase A 承認。
- **主な対象ファイル:**
  - `src/domain/brewSession.ts`（`schemaVersion: "2.0.0"`, `TrackedValue<T>`, `ProcessEvent` 24種, `targetRecipe` vs `actualSummary` 分離, `SessionBeanSnapshot`, `migrateBrewSession` v1→v2）
  - `src/domain/pourStateMachine.ts`（固定3ステージ撤廃、リンス除外、Tare 時の開いた注湯区間安全クローズ、浸漬・弁開放・落ち切り・同時進行イベント対応、`isStable` 考慮）
  - `src/domain/timemoreScaleProtocol.ts` & `src/features/camera/hooks/useTimemoreScale.ts`（`1|2|3` 制限撤廃、疑似 `t=0` 1投生成撤去、BLE 切断/再接続/欠損区間・Tare 要求/ACK・`isStable`・電池残量記録、タブ切替で BLE 切断されない上位管理）
  - `src/repositories/brewSessionRepository.ts`（本番 `memory-fallback` 禁止、破損 JSON 検出・エラー通知、スキーマバリデーション＆自動マイグレーション、相対パス解決、同一 `sessionId` 並行書込直列化、`telemetry.jsonl` / `edits.json` 等サイドカー分割対応）
  - `src/repositories/appSettingsRepository.ts`（新規：カメラ・アプリ設定の永続化）
  - `src/platform/storageService.ts` & `src/features/camera/services/recordingService.ts`（一時 MP4 安全削除の実処理化、`videoMetrics` 全項目反映、REC 押下 vs ネイティブ開始時刻の同期記録）
  - `patches/react-native-vision-camera+4.5.3.patch` & `scripts/apply-patches.js`（**iOS Swift import ハンク欠落・Android `activeCameraView` 欠落の修復**、Android JSON 原子的書込、iOS `ph://` / Android `content://` のサムネイル・FPS・書き出し読込対応、`apply-patches.js` の失敗時非ゼロ終了化）
  - `__tests__/brewSession.test.ts`, `__tests__/pourStateMachine.test.ts`, `__tests__/timemoreScale.test.ts`, `__tests__/recordingService.test.ts`, `__tests__/diagnosticAndStorage.test.ts`
- **受け入れ条件:**
  - §3 の必須テストケース（#1〜#15 のうち Phase B 該当の全件）がユニットテストで緑。
  - 旧 v1.0.0 `session.json` が 100% 欠損なく v2.0.0 へ移行できること。
  - `npm run validate:master && npm run typecheck && npm run lint && npm test` 全合格。

---

### Phase C：UI/UX 改善と画面方向・ライフサイクル整備
- **目的:** 6 原則（Camera First / Video First / Silent AI / Neon Minimal / Record First, Edit Later / Non-destructive）を `APP_THEME` / `BREW_THEME` 維持のまま実装。
- **依存:** Phase B（永続化設定ストア・非3ステージ固定データ契約・BLE上位管理）。
- **主な対象ファイル:**
  - `src/features/camera/screens/CameraScreen.tsx`, `TopStatusHud.tsx`, `MainNavRail.tsx`, `OptionFlyoutOverlay.tsx`, `PlacementGuideOverlay.tsx`, `BottomBrewHud.tsx`, `constants.ts`
    - 偽 AUDIO MONITOR・偽デフォルト豆/重量/投数・無条件 `TFLite/OCR READY`・`SHOT 001`・装飾英語見出し・重複ボタン・固定3ステージ右インスペクター・ダミーのフリッカー/シャッター速度 UI を撤去（またはネイティブ実制御を実装した項目のみ残す）
    - 細いコーナーガイド＋5段階認識表現（録画中非表示）＋ `PLACEMENT_GUIDE_ZONES` 座標統一
    - 実動作する露出補正 EV / タップフォーカス / 音声録音トグル / ガイド表示トグルをフライアウトに整理＆永続化
    - 4K 未対応端末で `"4K"` と偽表示しない実フォーマット表記
    - 未使用コンポーネント（`RecordingControls.tsx`, `CameraToolColumn.tsx`）の整理
    - 録画開始直後の 3 連写 `takePhoto()` を待機時または非競合タイミングへ見直し
  - 初回起動オンボーディング（権限＋3領域ガイド）＋通常起動時の Camera First 維持
  - `ios/`・`android/` 画面方向動的制御（撮影＝横固定、MEDIA/RECORD/MAP/SETTINGS＝縦基本、動画再生＝縦横対応）
  - `src/features/settings/screens/SettingsScreen.tsx`（通常設定と開発者モード分離）
  - `src/app/AppShell.tsx`（非カメラ画面時のカメラ完全停止、録画中遷移保護）
- **受け入れ条件:**
  - 撮影画面のプレビュー視認性が向上し、ダミー表示・内部診断露出がゼロであること。
  - 設定変更がタブ切替・アプリ再起動後も復元されること。
  - 全アイコンボタンに `accessibilityLabel` が付与されていること。
  - UI 変更前後のスクリーンショット比較を報告できること。

---

### Phase D：AI 工程認識（4系統分離＋ネイティブ修復＋撮影後解析）
- **目的:** 既存器具モデルの iOS/Android 実行修復を先決し、状態認識・音響イベント認識・マルチモーダル工程統合を撮影後解析パイプラインとして段階構築する。
- **依存:** Phase B（`observations.json` / `events.json` 契約）。
- **主な対象ファイル:**
  - **D-1（既存器具モデル＆OCR修復）:**
    - `ios/CoffeeVideoMemo.xcodeproj/project.pbxproj`（`mill_classifier.tflite` / `dripper_classifier.tflite` を Copy Bundle Resources へ登録）
    - `VisionCamera.podspec` またはアプリ側独立ネイティブモジュールへの TFLite 推論移設（`#if canImport(TensorFlowLite)` が確実に `true` になる構成へ修復）
    - `android/app/build.gradle`（`com.google.mlkit:text-recognition-japanese` 追加）
    - Android EXIF 向き補正追加（OCR・TFLite クロップ前）
    - `ml/verify_tflite_models.py`（dtype・softmax 合計・クロスプラットフォーム検証強化）＆ `ml/runs/` 管理構造整備
  - **D-2（器具・内容物の状態認識）:** 9状態（`no_dripper` 〜 `pouring` / `unknown`）のデータ設計・学習（実行時は `ml/runs/` 全成果物保存）・撮影後フレームサンプリング推論
  - **D-3（音響イベント認識）:** 元動画音声トラック抽出 → メルスペクトログラム特徴／オンデバイス音響分類モデル（電動/手挽きグラインダー・沸騰・注湯・廃棄・操作音・環境音・不明）
  - **D-4（マルチモーダル工程統合）:** `src/domain/multimodalTimelineEngine.ts`（新規：画像・音声・BLE・時系列を統合して 24 種 `ProcessEvent` 候補を生成、再解析時のユーザー修正保護を単体テストで保証）
- **受け入れ条件:**
  - iOS / Android で同一入力画像から整合する TFLite 推論結果を得られること。
  - マイク権限なし・AI 推論失敗時でも録画・保存が正常完了すること。
  - 再解析を実行しても `confirmed` / `edited` フィールドおよびユーザー削除イベントが保持されること。

---

### Phase E：MEDIA・動画編集・MAP への反映
- **目的:** 24種工程タイムラインを MEDIA 再生・チャプター・切り抜き・レシピ生成・非破壊修正・書き出し・MAP へ全面反映する。
- **依存:** Phase B・C・D。
- **主な対象ファイル:**
  - `src/features/library/screens/LibraryScreen.tsx`（縦画面基本＋横フルスクリーン再生、保存時の再生位置リセットバグ修正、初期シーク整合、工程チャプタージャンプ、グラインド/リンス/注湯ジャンプ、不要区間スキップ・ハイライト切り抜き・レシピ自動生成、Android 未実装書き出しボタンの非表示または明示非対応化）
  - `src/features/library/components/StaggerPlaybackOverlay.tsx` & `BrewCurveChart.tsx`（新スキーマ同期・ネオン最小表現・オーバーレイ項目選択・実長動画同期・ゼロ値誇張修正）
  - `src/features/library/components/RecordMetadataEditor.tsx`（24種工程編集、ミリ秒精度維持、修正履歴 `edits.json` 記録、焙煎日/購入日/ロット/豆袋画像表示、合成ID検索修正、`id_redirects` 解決、レーティング UI）
  - `src/features/library/services/videoExportService.ts` & iOS/Android ネイティブ書き出し（オーバーレイ有無/項目/編集範囲選択、iOS `ph://` 読み込み対応、Android Media3 Transformer 実装可否判断と実装）
  - `src/features/map/screens/MapScreen.tsx` & `mapProjection.ts`（縦画面最適化、`COMMUNITY_PUBLIC_SESSIONS` のデモ明確分離、Android API キー未設定時ガード、ID 基準統計）
- **受け入れ条件:**
  - 原本動画を一切変更せず、工程チャプター再生・修正・レシピ自動生成・選択的書き出しが完結すること。
  - Android で未実装機能を実装済みのように表示しないこと。

---

### Phase F：リリース前実機検証（iOS / Android）
#### 進め方と各段階の終了条件

| 順序 | 作業 | 次へ進む目安 |
| --- | --- | --- |
| F1-A | TES017の重量フレームとTare応答を処理 | モック・公開フレームで確認し、F1-Fで本体表示と照合する |
| F1-B | 重量通知・抽出用途・通信欠損を記録し、湯量を集計 | リンスと計量を除外し、欠損のある投は重量を未確定にする |
| F1-C | 豆袋のOCR原文から項目を抽出 | 未登録の豆袋を読み取り、書かれていない銘柄を補わない |
| F1-D | 専門用語補正と端末内の訂正履歴再利用 | 原文を保持し、同じ項目の誤読を次の読み取りで補正する |
| F1-E | 器具の再試行・複数フレーム判定・診断 | ミル・ドリッパーの機種特定と未判定を確認できる |
| F1-F | 両OS実機で短い試し撮り | 豆袋なし・未知の豆袋、両器具、DOTの重量・流速・Tare・リンスを試し、録画から再起動後の復元まで照合する |
| F2 | [収録・受け渡し手順](./RECOGNITION.md#収録から学習用zipの受け渡しまで)で抽出を1回収録 | PCで学習ZIPを開き、確定した画像と音声の実ファイル、ラベル、時刻を照合できる |
| F3 | [実撮影シナリオ](./LAUNCH_STATUS.md)を手動用途選択あり・なしで繰り返す | セッション別に分割し、対象クラスの不足・重複・許諾を監査。足りない条件を再収録する |
| F4 | 状態・音響モデルを学習し、独立テストで評価 | 採用基準を満たしたモデルのみ配置し、両OSで再ビルド。未達なら誤認例を基にF3へ戻る |
| F5 | 下記の全項目を両OSで通し試験 | 端末・OS・ビルド・実測値・不合格項目を記録し、修正後の再試験まで追跡する |

F1〜F5 は Phase F 内の作業順。検証状況と未実装項目は [LAUNCH_STATUS.md](./LAUNCH_STATUS.md) で管理する。

#### 両OSの検証項目
- **目的:** 全機能の iOS / Android 実機通し試験と性能・品質ゲート確認。
- **検証項目:**
  1. iOS / Android 実機での 4K・30fps 固定録画品質（実測 FPS・フレームドロップ・3〜5分連続録画での発熱・バッテリー）
  2. 両 OS 実機での AE ロック（明暗変化時の固定・解除後の追従・中断/復帰後の再ロック・30fps との共存）
  3. TIMEMORE BLACK MIRROR DOT（TES017）実機 BLE 接続・実パケット検証・Tare ACK・切断復旧
  4. 音声・動画 PTS・BLE 重量の時刻同期精度検証
  5. 自前撮影サイドビュー実写による TFLite 器具・状態・音響・豆 OCR 認識精度評価（透明樹脂ドリッパー再チューニング・商用許諾データ移行含む）
  6. ストレージ不足・強制終了・アプリ再起動・バックアップ復元の障害復旧試験
  7. Google Maps（両 OS API キー設定済み）実タイル・ピン描画・拠点切替確認

---

## 3. 必須テストケース実装マッピング（§16 準拠）

以下の 15 テストケースを該当フェーズで必ず自動テスト化し、CI（`.github/workflows/ci.yml`）で継続検証する。

| # | 必須テストケース | 導入フェーズ | 対象テストファイル |
| --- | --- | --- | --- |
| 1 | リンス 120g ＋ 抽出 250g の場合、総抽出湯量は `250g` | Phase B | `__tests__/pourStateMachine.test.ts` / `brewSession.test.ts` |
| 2 | 豆重量未取得の場合、`15g` を実測値として記録しない（`unknown` / `null`） | Phase B | `__tests__/brewSession.test.ts` |
| 3 | 水温未取得の場合、`92℃` を実測値として記録しない（`unknown` / `null`） | Phase B | `__tests__/brewSession.test.ts` |
| 4 | 1投式、3投式、5投式に対応（3投上限なし） | Phase B | `__tests__/pourStateMachine.test.ts` / `timemoreScale.test.ts` |
| 5 | リンス省略に対応 | Phase B | `__tests__/pourStateMachine.test.ts` |
| 6 | グラインドとリンスの同時進行（イベント時間重複）に対応 | Phase B / D | `__tests__/brewSession.test.ts` / `multimodalTimeline.test.ts` |
| 7 | 浸漬型ドリッパー（`immersion` + `release_valve`）に対応 | Phase B / D | `__tests__/pourStateMachine.test.ts` / `multimodalTimeline.test.ts` |
| 8 | Tare 前後の重量を正しく解釈（開いた注湯区間破壊なし・Tare ACK 連携） | Phase B | `__tests__/pourStateMachine.test.ts` / `timemoreScale.test.ts` |
| 9 | BLE 切断区間を `data_gap`（欠損）として記録し、偽補間しない | Phase B | `__tests__/timemoreScale.test.ts` / `pourStateMachine.test.ts` |
| 10 | マイク権限なしでも動画録画・音響未取得扱いで適切に処理 | Phase B / C | `__tests__/cameraConfig.test.ts` / `screensIntegration.test.tsx` |
| 11 | AI 認識（OCR / TFLite）失敗時も録画・セッション保存が可能 | Phase B / C | `__tests__/beanOcrService.test.ts` / `screensIntegration.test.tsx` |
| 12 | 抽出終了後の映像を `brewDurationMs` に含めない | Phase B | `__tests__/brewSession.test.ts` / `pourStateMachine.test.ts` |
| 13 | ユーザー修正（`confirmed` / `edited` / 論理削除）が再解析で消失しない | Phase B / D | `__tests__/brewSession.test.ts` / `multimodalTimeline.test.ts` |
| 14 | アプリ再起動（コンポーネントアンマウント→再マウント）後も記録・設定が保持される | Phase B / C | `__tests__/brewSession.test.ts` / `screensIntegration.test.tsx` |
| 15 | 旧形式 JSON（`schemaVersion: "1.0.0"`）を新形式（`"2.0.0"`）で読み込み可能 | Phase B | `__tests__/brewSession.test.ts` |

---

## 4. 各フェーズ完了時の必須報告フォーマット

各フェーズ完了時は必ず以下の 9 項目を省略せず報告する：
1. 変更ファイル
2. 変更理由
3. 実装内容
4. 実行したコマンド
5. テスト結果
6. UI 変更前後のスクリーンショット（UI 変更を含むフェーズ）
7. 実機検証の有無（実機未検証は明確に未検証と記載）
8. 残課題
9. 次フェーズへの影響
