# CoffeeVideoMemo — アーキテクチャ設計書（ARCHITECTURE.md）

> 最終更新: 2026-12-19（基準コミット: `87e0ddb22250a0fc63287c3baf76c698e815ad76`）  
> 対象: React Native 0.88 / TypeScript / react-native-vision-camera v4 / iOS・Android  
> 位置づけ: システム全体構造、レイヤー責務、カメラ（30fps 固定・AE ロック）、ネイティブ連携、BLE・動画・永続化の技術構成の正本。  
> 詳細仕様の正本: UI/UX は [UIUX.md](./UIUX.md)、データ・永続化は [DATA_SCHEMA.md](./DATA_SCHEMA.md)、AI 認識・学習は [RECOGNITION.md](./RECOGNITION.md)、改修計画は [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)、実装・検証実態は [LAUNCH_STATUS.md](./LAUNCH_STATUS.md)、AI 規約は [AGENTS.md](./AGENTS.md) を参照。

---

## 1. 技術スタック（`package.json` 実確認済み）

| 項目 | 現行採用パッケージ / バージョン | 備考・制約 |
| --- | --- | --- |
| フレームワーク | `react-native` `0.88.0` / `react` `19.3.0` | New Architecture（Fabric / TurboModules）有効 |
| 言語 | `typescript` `^6.0.3` | `npm run typecheck` (`tsc --noEmit`) |
| カメラ | `react-native-vision-camera` `^4.5.3` | `patches/react-native-vision-camera+4.5.3.patch` でネイティブ拡張 |
| 動画再生 | `react-native-video` `^6.20.0` | MEDIA 画面の原本 MP4 再生 |
| 地図 | `react-native-maps` `^1.29.11` | Google Maps SDK（iOS は `GOOGLE_MAPS_API_KEY` 未設定時 Apple Maps フォールバック） |
| BLE スケール | `react-native-ble-plx` `^3.5.1` | TIMEMORE BLACK MIRROR DOT（TES017）GATT 0xFFF0 連携 |
| セーフエリア | `react-native-safe-area-context` `^5.5.2` | — |
| オンデバイス AI | iOS: `TensorFlowLiteSwift` `2.17.0` / Vision OCR<br>Android: `tensorflow-lite` `2.16.1` | ※iOS の Pod 参照・Xcode バンドル登録および Android ML Kit 依存に要修復箇所あり（[RECOGNITION.md](./RECOGNITION.md) §1.3） |
| Frame Processor | **未導入** | `react-native-worklets-core` 未導入。現行の自動注湯検知は BLE スケール入力のみ |
| テスト / Lint / CI | Jest `^29.6.3`, ESLint `^8.19.0`, GitHub Actions (`ubuntu-latest`) | `validate:master` / `typecheck` / `lint` / `jest`（ネイティブビルドは CI 外） |

---

## 2. 全体構造（Feature-based Architecture）

本プロジェクトは、撮影（`camera`）・閲覧/編集（`library`）・地図（`map`）・設定（`settings`）の 4 機能を独立モジュールとして整理する **Feature-based Architecture** を採用している。

### 2.1 単方向依存ルール

```text
App.tsx (≤100行)
 ↓
src/app/ (AppShell: 画面遷移・共通セッションストア・上位ライフサイクル調停)
 ↓
src/features/ (camera / library / map / settings)
 ├──→ src/domain/       (React・ネイティブ非依存の純粋データモデル・ロジック)
 ├──→ src/repositories/ (ローカル JSON/JSONL 永続化・設定永続化境界)
 ├──→ src/platform/     (複数機能共有のストレージ・OS/メディア基盤)
 └──→ src/shared/       (特定機能に依存しないテーマ・共通ナビ・診断ログ)

repositories → domain
platform     → domain（必要な場合のみ）
shared       → アプリ固有層（features/domain/repositories）へ依存しない
```

禁止事項:
- feature 間の内部ファイル直接参照（例: `features/map/` → `features/camera/hooks/`）
- `domain/` の React コンポーネント・ネイティブモジュール依存
- 循環依存、`shared/` への無秩序なファイル投入

### 2.2 現行ディレクトリ構成（実ファイル一致）

```text
CoffeeVideoMemo/
├── App.tsx                                     # エントリー/SafeArea/初期Props透過（30行）
├── AGENTS.md / ARCHITECTURE.md / UIUX.md / DATA_SCHEMA.md / RECOGNITION.md / IMPLEMENTATION_PLAN.md / LAUNCH_STATUS.md / README.md
├── .github/workflows/ci.yml                    # Linux無料枠CI: validate:master / typecheck / lint / jest
├── scripts/
│   ├── apply-patches.js                        # postinstall パッチ適用（※失敗時非ゼロ終了化が Phase B 課題）
│   └── validate-coffee-master.js               # coffee-master/ 自動検証
├── coffee-master/                              # 正規化マスター（件数は metadata.json 参照。拠点座標の出典は各 location.sourceUrl、調査記録は roaster-sources.md 参照）
├── ml/                                         # 器具分類 TFLite 学習・検証・配置ツール＋初版 .tflite 2本
├── patches/
│   └── react-native-vision-camera+4.5.3.patch  # VisionCamera v4 拡張パッチ（※要同期修復）
├── ios/                                        # iOS ネイティブプロジェクト（CocoaPods 97ポッド）
├── android/                                    # Android ネイティブプロジェクト
├── src/
│   ├── app/
│   │   └── AppShell.tsx                        # 4画面調停・ローカルセッション状態管理
│   ├── domain/
│   │   ├── coffeeMaster.ts                     # 正規化マスター統合・IDリダイレクト・拠点解決・項目別OCR照合
│   │   ├── beanBagOcr.ts                       # 豆袋の項目抽出・用語補正・訂正再利用
│   │   ├── beanMatcher.ts                      # 旧カタログ互換の照合ロジック
│   │   ├── brewSession.ts                      # BrewSessionモデル・タイムライン解決・事後修正・書き出し仕様
│   │   ├── communityBrewSamples.ts             # MAPデモ用サンプルデータ（実ユーザーデータと分離）
│   │   ├── pourStateMachine.ts                 # BLE重量・流速からの注湯状態マシン（Phase B で拡張対象）
│   │   └── timemoreScaleProtocol.ts            # TES017 BLEフレームデコーダ・CRC検証・移動平均流速
│   ├── repositories/
│   │   └── brewSessionRepository.ts            # BrewSession JSON サイドカー保存/読込（※Phase B で大幅強化）
│   ├── platform/
│   │   └── storageService.ts                   # 空き容量確認・一時ファイル安全削除・実測FPS検査・写真保存
│   ├── shared/
│   │   ├── theme.ts                            # APP_THEME カラーシステム
│   │   ├── components/GlobalNavRail.tsx        # 共通ナビゲーションレール
│   │   └── diagnostics/diagnosticLogger.ts     # PII自動マスク付き構造化診断ログ（100件リングバッファ）
│   └── features/
│       ├── camera/                             # screens / components / hooks / services / constants.ts / types.ts
│       ├── library/                            # screens / components / services (MEDIA再生・RECORD編集・動画書き出し)
│       ├── map/                                # screens / mapProjection.ts (ロースター/農園MAP)
│       └── settings/                           # screens (システム設定・診断ログ)
├── __mocks__/                                  # react-native-maps / video / vision-camera / safe-area-context
└── __tests__/                                  # 全13スイート・78ユニット/画面統合テスト
```

---

## 3. カメラ基盤仕様：30fps 固定 & AE ロック

### 3.1 30fps 固定仕様（変更禁止）
- `src/features/camera/constants.ts` の `TARGET_FPS = 30`、`PREFERRED_VIDEO_WIDTH = 3840`、`PREFERRED_VIDEO_HEIGHT = 2160` を唯一の定義元とする。
- `select30FpsFormat`（`src/features/camera/hooks/useCameraConfig.ts`）は `minFps <= 30 && maxFps >= 30` を満たすフォーマットのみから 4K 優先で選択し、24fps/60fps へのフォールバックを一切行わない。
- `<Camera fps={30} lowLightBoost={false} videoHdr={false} />` を渡し、30fps 非対応端末では録画を禁止する。
- 実選択フォーマットが 4K 未満（例: 1080p@30fps）の場合は、UI にも実解像度を正直に表示する（Phase C 修正対象）。

### 3.2 AE ロック共通境界（iOS / Android）
- JS 境界: `src/features/camera/services/exposureLockService.ts`（`isSupported` / `lock` / `unlock`）と `src/features/camera/hooks/useExposureLock.ts`（7 状態管理: `unavailable / unsupported / unlocked / locking / locked / unlocking / error`、二重呼出し防止、非アクティブ時セッション無効化）。
- **iOS ネイティブ:** VisionCamera の同一 `CameraSession` が保持する `AVCaptureDevice` に対し `CameraQueues.cameraQueue` 上で `exposureMode = .locked` / `.continuousAutoExposure` を設定し、`device.exposureMode == .locked` を確認する。
- **Android ネイティブ:** 同一 CameraX セッションに対し `Camera2CameraInfo`（`CONTROL_AE_LOCK_AVAILABLE`）および `Camera2CameraControl`（`CaptureRequest.CONTROL_AE_LOCK`）を適用する。
- **注意:** `Camera.exposure`（EV 補正）やソフトウェア明度補正は AE ロックではない。フリッカー対策・シャッター速度固定は現在ネイティブ未実装（UI のみのダミー状態）であり、実機で 30fps 共存確認ができるまで動作設定として露出しない（[UIUX.md](./UIUX.md) §7）。

---

## 4. ネイティブ拡張ブリッジの現状と課題

現在、VisionCamera v4 へのパッチ（`patches/react-native-vision-camera+4.5.3.patch`）を通じて以下のネイティブメソッドを `CameraView` / `CameraViewManager` に同居させている：

| 機能カテゴリ | メソッド | iOS 実装状況 | Android 実装状況 | 既知の重大課題 |
| --- | --- | --- | --- | --- |
| AE ロック | `isExposureLockSupported` / `setExposureLocked` | 実装済（実機未検証） | 実装済（実機未検証） | Android パッチに `activeCameraView` フォールバック欠落 |
| 動画永続化 | `saveVideoToPhotoLibrary` | `PHPhotoLibrary`（`.addOnly`） | `MediaStore` | Android 失敗時 `IS_PENDING=1` 残留リスク。一時 MP4 削除が no-op |
| 豆袋 OCR | `recognizeTextInRegion` | Vision / MLKit 分岐 | MLKit（未依存） | Android `build.gradle` に `text-recognition-japanese` 欠落＋EXIF 回転未補正 |
| 器具 TFLite | `checkEquipmentModels` / `classifyEquipmentInRegions` | 実装あり（**ビルド時無効化**） | TFLite 2.16.1 実装済 | iOS `.tflite` が `project.pbxproj` 未登録＋`VisionCamera.podspec` が `TensorFlowLiteSwift` 未参照。Android EXIF 回転未補正 |
| JSON サイドカー | `writeSessionSidecar` / `readAllSessionSidecars` / `deleteSessionSidecar` | `Documents/BrewSessions/` 原子的書込 | 非原子的 `writeText` | Android 原子的書込化、相対パス化、分割ファイル対応が必要 |
| 動画サムネイル・検査 | `generateVideoThumbnail` / `inspectVideoMetrics` | `AVAssetImageGenerator` / `nominalFrameRate` | `MediaMetadataRetriever` / `MediaExtractor` | `ph://` / `content://` 読込非対応、絶対パス保存 |
| 動画書き出し合成 | `exportComposedVideo` | `AVVideoCompositionCoreAnimationTool` | **未実装（明示エラー）** | iOS も永続化済み `ph://` で `fileExists` 失敗するバグあり |
| ストレージ管理 | `getAvailableStorageBytes` / `deleteTempFile` | 実装済 | 実装済 | パッチに Swift `import` ハンク欠落（クリーンビルドで破綻） |

**構造改善方針（Phase B / D）:**
1. まず Phase B でパッチの欠落ハンクを修復し、`scripts/apply-patches.js` の失敗時サイレント通過を修正する。
2. AE ロック以外の非カメラ処理（TFLite 推論、JSON/JSONL 永続化、画面方向制御、動画書き出し等）は、VisionCamera Pod 内の肥大化と Pod 依存制約（`TensorFlowLiteSwift` 不可視問題）を避けるため、必要に応じてアプリ本体側の独立ネイティブモジュールへ段階分離する。

---

## 5. データ・BLE・AI・UI への責務委譲

- **UI/UX（6原則・画面方向・情報量削減・認識表示）:** [UIUX.md](./UIUX.md)
- **データモデル（v2 スキーマ・24種工程イベント・実測/推定分離・時刻同期・障害復旧）:** [DATA_SCHEMA.md](./DATA_SCHEMA.md)
- **AI 認識（4系統分離・リアルタイム vs 撮影後解析・学習・`ml/runs/` 評価基準）:** [RECOGNITION.md](./RECOGNITION.md)
- **段階的改修計画と 15 必須テストケース:** [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)
- **現行機能の 6 分類および実機検証状況:** [LAUNCH_STATUS.md](./LAUNCH_STATUS.md)
