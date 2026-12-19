# CoffeeVideoMemo — AI 開発・変更ルール（AGENTS.md）

> Codex / Claude Code / その他の AI コーディングエージェント向け最上位規約。変更前に必ず本書と該当設計書を読むこと。

## 0. 参照すべき設計書体系（単一の正本）

同じ仕様を複数ファイルで重複管理しない。変更時は担当文書のみを更新し、文書間の矛盾を作らない。

| ドキュメント | 役割（正本範囲） |
| --- | --- |
| `AGENTS.md`（本書） | AI 開発の最上位ルール、禁止事項、検証義務、フェーズ報告規約 |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | 技術スタック、Feature-based Architecture、30fps 固定・AE ロック・ネイティブ連携の全体構成 |
| [UIUX.md](./UIUX.md) | 6 原則、デザイン維持（`APP_THEME` / `BREW_THEME`）、情報量削減、画面方向、カメラ設定表示、認識表現 |
| [DATA_SCHEMA.md](./DATA_SCHEMA.md) | `BrewSession` v2 スキーマ、24種工程イベント、センサー時系列、来歴識別、永続化・マイグレーション・障害対策 |
| [RECOGNITION.md](./RECOGNITION.md) | 4系統 AI 認識、リアルタイム vs 撮影後解析、学習・Colab・`ml/runs/`・評価基準 |
| [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) | Phase A〜F の改修順序、対象ファイル、受け入れ条件、15必須テストケース |
| [LAUNCH_STATUS.md](./LAUNCH_STATUS.md) | 実装状況（6分類）と実機検証状況の分離管理（根拠なき進捗率禁止） |
| [README.md](./README.md) | 開発環境、セットアップ、実機起動手順 |

## 1. 最上位プロダクトコンセプトと基本ルール

本アプリは「抽出管理ツール」ではなく、**コーヒー体験を映像として自然に記録し、裏側で信頼できるデータとして蓄積するインテリジェントなカメラアプリ**である。すべての変更は以下の 6 原則に従う（詳細: [UIUX.md](./UIUX.md) §1）：
- **Camera First** / **Video First** / **Silent AI** / **Neon Minimal** / **Record First, Edit Later** / **Non-destructive**

基本開発ルール：
1. 技術スタックは **React Native 0.88 + TypeScript + VisionCamera v4**。`package.json` のインストール済み正確な版を確認する。
2. 変更前に既存ソース・型・テスト・ビルド設定・ネイティブパッチを実物調査する。設計書の記載だけで「実装済み」と決めつけない。
3. **`App.tsx` は 100 行以内。** 役割はエントリーポイントとプロバイダー構成に限定する。
4. ビジネスロジックを UI に実装しない。React 副作用は `hooks/`、純粋ロジックは `domain/`、外部 API・ネイティブ境界は `services/`・`repositories/`・`platform/` とする。
5. アプリ実装コードは原則 `src/`。例外は `App.tsx`、`ios/`、`android/`、`patches/`、`coffee-master/`、`ml/`、`scripts/`、設定、テスト。
6. 不要な依存追加・大規模リファクタリング・既存機能削除を行わない。要求されたフェーズ・範囲に修正を限定する。
7. ネイティブ依存パッケージを導入・変更する**前**に、iOS `pod install`、Info.plist、AndroidManifest、Gradle、Xcode/Android 再ビルドの要否を明示する。
8. 仕様とコードに矛盾があれば、根拠となるファイル名・関数名・行番号を指摘し、影響範囲と最小の解決案を示す。
9. 不明な点を推測で実装しない。未コミットの変更、既存の学習済みモデル、ユーザーデータを破壊しない。

## 2. 厳格な禁止事項

以下を全面禁止する：
- ダミー実装・UI のみの未接続設定を「完成・実装済み」と報告すること
- 実行していない学習やテストを「実行済み・合格」と報告すること
- 未取得の数値を既定値（15g / 92℃ 等）で埋めて実測値（`measured`）として保存すること
- UI 上で固定の成功表示・疑似オーディオモニター・未接続時のダミー数値/銘柄を表示すること
- 実際のネイティブ処理に反映されないカメラ設定を動作する設定として表示すること
- 本番環境で永続保存できない場合に、メモリ保存のみで「保存成功」と報告すること
- 空の `catch {}` で例外・破損 JSON・保存失敗を握りつぶすこと
- 指示されていない UI 要素を安易に追加すること、既存デザインを無断で白基調ミニマル等へ大幅変更すること
- 既存機能を削除して簡略化すること、既存テストを削除または弱体化してテストを通すこと
- 元動画・音声・過去のセッション（旧 `schemaVersion` JSON 含む）およびユーザー確定済みの修正値を破壊・上書きすること
- 実機未検証の機能を製品として完成扱いすること、根拠のない進捗率を使用すること
- ユーザーの動画・音声を本人の許可なく外部 AI サービスや学習環境へ送信すること

## 3. 30fps 固定 — 変更禁止の要件

- `src/features/camera/constants.ts` の `TARGET_FPS = 30` を唯一の設定元とする。
- VisionCamera v4 の `Camera` に渡す `fps` は単一数値 `30` とする。FPS 範囲配列や 24fps/60fps 等への自動フォールバックを実装しない。
- `format.minFps <= 30 && format.maxFps >= 30` の対応確認を事前に行う。
- 30fps 非対応端末では撮影を開始させず、理由を画面に表示する。
- `lowLightBoost` やその他の設定で可変 FPS を招かないようにする。
- 録画 30fps と解析頻度（Frame Processor やサンプリング）を混同しない。負荷が高い場合は解析頻度だけを間引き、録画 FPS は変更しない。
- 実機のフレームドロップまでは設定値だけで保証できないため、録画結果を実機で検証する。

## 4. AE（自動露出）ロック — 必須要件

- 対象: **Android / iOS の両方**。React Native / TypeScript 側の呼び出し API は共通化する。
- **VisionCamera v4 の公開 JS API だけで AE ロックできると仮定しない。** `Camera.exposure` は露出補正であり AE ロックではない。
- `src/features/camera/services/exposureLockService.ts` に `isSupported()` / `lock()` / `unlock()` の共通境界を実装する。
- `src/features/camera/hooks/useExposureLock.ts` は 7 状態（`unavailable / unsupported / unlocked / locking / locked / unlocking / error`）を管理する。
- iOS は VisionCamera が使用する同一 `AVCaptureDevice` の `exposureMode = .locked`、Android は同一 VisionCamera セッション内で Camera2 の `CONTROL_AE_LOCK` を使用する。別セッションを勝手に開いてはならない。
- ハードウェア対応判定と、ロックが**実際に適用されたことの確認**を分ける。成功を確認するまで `locked` を返さない。
- カメラ再構成、アプリ中断、復帰、切替時はロック状態を再評価し、二重呼出し・競合を防ぐ。
- 映像ベースの自動注湯検出付き録画は AE ロック成立時のみ開始する。AE 未成立時の通常録画モードを設ける場合は、仕様変更として事前承認を得る（[UIUX.md](./UIUX.md) §6 参照）。
- **iOS / Android の実機で検証が終わるまで「AE ロック実装完了」と報告しない。**

## 5. リアルタイム解析・Frame Processor・AI 認識境界

- リアルタイム解析を導入する場合も、Worklet から React State を直接更新せず、フレーム全体の不要な CPU コピー・同期的高負荷計算・毎フレームの JS ブリッジ通知・無制限ログを避ける。
- 解析負荷より 4K・30fps 録画品質の安定を最優先し、重い AI 解析（状態認識・音響イベント認識・マルチモーダル統合）は撮影後解析へ分離する（詳細: [RECOGNITION.md](./RECOGNITION.md) §3）。
- 検知サンプルは単調増加時刻基準・映像 PTS 同期を前提とし、`フレーム数 / 30` だけで時刻同期を行わない。
- AI・OCR・Frame Processor の失敗時も、録画と元動画保存を妨げない。また故障を黙殺して偽の成功イベントを生成しない。

## 6. テストおよび検証義務

- `domain/` の新規・修正ロジックには単体テストを必ず追加する。
- カメラフォーマット選択は **30fps 以外にフォールバックしない**ことをテストする。
- AE ロックサービス／フックは成功・非対応・失敗・二重呼出し・セッション破棄をモックで検証する。
- [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) §3 に定義する **15 の必須テストケース**（リンス除外・15g/92℃非捏造・1/3/5投・リンス省略・同時進行・浸漬・Tare・BLE欠損・マイク権限なし・AI失敗時録画継続・抽出後時間除外・再解析時のユーザー修正保護・再起動永続化・旧 JSON 移行）を該当フェーズで確実に実装する。
- 変更時は `npm run validate:master`、`npm run typecheck`、`npm run lint`、`npm test -- --watchAll=false` を実行し、実施結果と未実施（実機試験等）を明確に区別して報告する。
- iOS / Android のカメラ・30fps・AE ロック・BLE・AI 推論は**実機試験が必須**。ユニットテスト合格だけで完了と報告しない。

## 7. エラー処理とライフサイクル

- 権限拒否、カメラ初期化失敗、30fps 非対応、AE 未対応/失敗、録画失敗、ストレージ不足、JSON 書き込み失敗・破損、動画保存失敗、アプリ強制終了、BLE 切断、OCR/AI 失敗を明示的に扱う。
- カメラが inactive、アプリが background、他画面へ遷移、画面 unmount、デバイス切替となった場合はカメラ・録画・AE 状態を安全に終了または無効化する。
- エラーメッセージはユーザー向け（原因＋解決策を簡潔に）と開発者診断向けを区別し、個人情報やフレーム画像を不用意にログへ出力しない。

## 8. Feature-based Architecture 規約

1. 新規機能は原則 `src/features/<feature-name>/` 内に実装する。
2. 機能固有の UI（`screens/`, `components/`）・`hooks/`・`services/`・`constants.ts`・`types.ts` はその機能内に配置する。
3. 複数機能で共有する概念（データモデル・純粋ドメインロジック）のみ `src/domain/` 等に切り出す。
4. `src/shared/` を何でも入れるディレクトリにしない（特定機能に依存しない純粋な共通 UI・テーマ・汎用ユーティリティに限定）。
5. 他の feature の内部ファイルへの直接依存を避ける。
6. 機能間共有は公開 API または共通層（`domain/`, `repositories/`, `platform/`）を通じて設計する。
7. 循環依存を禁止する。
8. 既存のカメラ仕様（4K・30fps 固定、フォールバック禁止）・AE ロック仕様（7 状態管理・二重呼出し防止）・録画仕様を維持する。
9. 過剰な抽象化を避ける。
10. 未実装機能の雛形（空ディレクトリやダミーファイル）を無意味に増やさない。

## 9. 開発フェーズと報告フォーマット

改修は [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) の **Phase A → B → C → D → E → F** の順で段階的に実施する（コミュニティ・クラウド・YouTube 自動投稿等の新規開発は Phase F 基盤完成後）。

- **通常の変更報告:** (1) 変更内容、(2) 設計への影響、(3) ネイティブ作業、(4) 検証結果（実施/未実施区別）、(5) 残課題。
- **フェーズ完了報告:** [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md) §4 の 9 項目（変更ファイル・変更理由・実装内容・実行コマンド・テスト結果・UI前後スクリーンショット・実機検証の有無・残課題・次フェーズへの影響）を必ず報告する。

## 10. 未実施・残課題（次チャット引き継ぎ事項 — 必読）

以下の未実施・残課題はユーザーが実機準備・段階改修と並行して着手予定のため、**新しいチャット開始時や関連作業の報告時に流れないよう常に意識し、必要に応じて再提示すること**（全機能の 6 分類・実機検証状況は [LAUNCH_STATUS.md](./LAUNCH_STATUS.md) を参照）。

- **未実施:**
  - iOS / Android 実機ビルドおよび実機カメラ映像での推論精度・30fps・AE ロック・TES017 BLE・音声/動画/重量同期の通し検証（Phase F で実施予定）
- **残課題（優先順）:**
  - **パッチ同期欠落・iOS TFLite リンク破損・Android ML Kit/EXIF 欠落の修復:** `patches/react-native-vision-camera+4.5.3.patch` の欠落ハンク修復、iOS `project.pbxproj` への `.tflite` 追加および `TensorFlowLiteSwift` リンク構造修正、Android の `text-recognition-japanese` 依存追加と EXIF 向き補正。
  - **データ正確性・永続化基盤の再整備（Phase B）:** 15g/92℃/maxWeight/録画終了=抽出終了の解消、24種工程イベントスキーマ v2 移行、本番 `memory-fallback` 禁止、iOS `ph://`・Android `content://` 対応、相対パス化。
  - **透明樹脂ドリッパーの追加チューニング＆商用データ移行:** 初版 `dripper_classifier.tflite`（Web 画像学習・学習ログ未保存）の検証精度改善のため、実機サイドビュー実写を各クラス追加して `ml/runs/` 成果物保存付きで再学習し、商用配布時は自前撮影・利用許諾済み画像へ完全置換すること。
  - **Android 動画書き出し合成:** iOS は `AVVideoCompositionCoreAnimationTool` で実装済み（要 `ph://` 対応修正）、Android 側（Media3 Transformer 等）は未実装。
