# COFFEE VIDEO MEMO — 開発進捗・引き継ぎ・ローンチ整理表

> 最終更新: 2026-12-09  
> 本書は、全体構想（Phase 1〜5）における現在の到達点、**次チャットへ必ず引き継ぐ未実施・残課題**、人間が実施すべき作業、およびローンチに向けて詰めるべき論点を整理したものです。

---

## 1. 未実施・残課題（次チャット引き継ぎ必須事項）

### 未実施
- **実機カメラ映像での実機ビルド・推論精度検証**（実機準備後に次フェーズで実施）

### 残課題
1. **透明樹脂ドリッパーの追加チューニング**:
   - Web商品画像ベースの初版モデル（`dripper_classifier.tflite`）では、透明形状が近い `cafec_flower`（検証精度 4/9）と `april_plastic_brewer`（検証精度 2/4）の精度がやや低め。
   - 実機テスト後に、ご自身のサイドビュー実写画像を各10〜20枚追加して `ml/CoffeeVideoMemo_Equipment_TFLite_Colab.ipynb` で再学習すると精度が向上する。
   - **商用配布時は著作権保護のため、Web収集画像を自前撮影または利用許諾済み画像へ差し替えること。**
2. **実機ビルド・実機試験**:
   - iOS / Android 実機で以下を通し検証する必要がある（ユニットテスト合格だけでは完了としない）：
     - 実AEロック（iOS `AVCaptureDevice.exposureMode = .locked` / Android Camera2 `CONTROL_AE_LOCK`）
     - 4K・30fps固定録画の実測FPS（フレームドロップ有無）と発熱・バッテリー消費
     - TIMEMORE BLACK MIRROR DOT（TES017）の BLE 接続・自動再接続・10Hz受信・Tare送信
     - 右枠豆袋の複数フレームOCR & マスター照合
     - TFLite 器具認識（`mill_classifier.tflite` / `dripper_classifier.tflite`）
     - MEDIA 画面での原本MP4実再生・非破壊オーバーレイ同期・オフライン動画書き出し
     - MAP 画面での Google Maps 実タイル描画・ピン集約・クラスタリング
3. **Android オフライン動画書き出し合成**:
   - iOS は `AVVideoCompositionCoreAnimationTool` で合成実装済み。Android 側は現在明示エラー返却となっており、Media3 Transformer による焼き込み合成が未実装。

---

## 2. これまで完了したことが全体のどこに当たるか（Phase 1〜5 マップ）

設計書 §14 の開発ロードマップ全体に対する現在の進捗は以下のとおりです。

| Phase | テーマ | コード実装進捗 | 実機検証・外部連携 | 現在の状態 |
| --- | --- | --- | --- | --- |
| **PHASE 1** | **CAPTURE & RECORD**（個人用の抽出記録アプリ） | **約 95% 完了** | 実機未実施 | 4K・30fps固定、サイドビューガイド、7状態AEロック、TES017 BLE（自動再接続/電池/Tare警告）、抽出状態マシン、JSONサイドカー、原本MP4再生、基本オーバーレイ、削除/容量チェック/実測FPS検証まで実装済み |
| **PHASE 2** | **RECOGNITION & MAP**（自動認識・地理的な蓄積） | **約 90% 完了** | 実機・APIキー未実施 | 複数フレーム豆OCR＋名寄せ、カスタム豆登録、TFLite 2モデル（ミル4クラス93.8% / ドリッパー7クラス73.2%）生成＆配置済み、Google Maps SDK統合、ロースター/農園タブ、HALF/FULLボトムシート、遍歴サマリー＆国/精製フィルター実装済み |
| **PHASE 3** | **VISUAL EXPERIENCE**（映像表現・動画書き出し） | **約 75% 完了** | 実機・Android合成未実施 | Stagger Animation 非破壊オーバーレイ、重量・流速グラフ、シークバー/±5s、サムネイルJPG自動生成、iOSオフライン書き出し合成＋写真保存/共有まで実装済み（地図ズーム演出・Android動画合成は残） |
| **PHASE 4** | **SHARE & COMMUNITY**（公開・コミュニティ） | **約 25% 完了** | バックエンド未構築 | UI側の公開設定（PRIVATE/PUBLIC）、Wi-Fi限定トグル、アップロードキュー状態、MAP他ユーザー公開レイヤー（サンプルデータ）は先行実装済み。認証・サーバーAPI・実アップロード・YouTube連携は未着手 |
| **PHASE 5** | **AUTOMATION & SCALE**（自動動画生成・運用効率化） | **0%（未着手）** | — | Cloud Run/VM動画生成ワーカー、ジョブキュー、YouTube自動投稿パイプライン、レート制御、高度な検索はローンチ後拡張フェーズ |

> **現在地の要約**: **「個人用コーヒー動画記録アプリ（Phase 1〜3）」のソフトウェア実装はほぼ完成**しており、次の最大マイルストーンは **「実機ビルド＆実機通し検証 → v1.0 個人版クローズドベータ / ローンチ準備」** です。

---

## 3. 人間がやるべき作業（AIだけでは完結できない項目）

### A. 実機ビルド・実機テスト（最優先）
1. **Xcode での iOS バンドル登録と `pod install`**:
   - Xcode で `ios/CoffeeVideoMemo.xcworkspace` を開き、`ios/CoffeeVideoMemo/Models/` 配下の `mill_classifier.tflite` / `dripper_classifier.tflite` を Target `CoffeeVideoMemo` → `Copy Bundle Resources` へ追加。
   - `cd ios && pod install && cd ..`（`react-native-maps/Google` / `TensorFlowLiteSwift` / `react-native-ble-plx` 等をリンク）。
   - Apple Developer アカウントの署名設定（Team / Bundle ID）をして実機 iPhone へビルド。
2. **Google Maps API キーの取得・設定**:
   - Google Cloud Console で Maps SDK for iOS / Maps SDK for Android を有効化し、API キーを取得。
   - iOS `Info.plist` の `GOOGLE_MAPS_API_KEY`、Android `gradle.properties` の `GOOGLE_MAPS_API_KEY` に設定（キー制限・課金アラート設定も必須）。
3. **実機ハードウェアでの通し試験（iPhone / Android ＋ TES017 ＋ 実器具）**:
   - 実際にドリップしながら 4K・30fps 録画（3〜5分連続）を実施し、発熱・フレームドロップ・AEロック挙動・50Hz/60Hzフリッカーを確認。
   - TIMEMORE BLACK MIRROR DOT（TES017）を底面3秒長押しペアリングし、実パケットのバイト列（重量・流速・電池・Tare ACK）が `timemoreScaleProtocol.ts` と一致するか確認（差異があれば実パケットログを共有して即修正可能）。
4. **自前撮影データによる ML モデルの仕上げ**:
   - 実機で撮影した各器具（特に透明ドリッパー：`cafec_flower` / `april_plastic_brewer` / `hario_v60` / `timemore_b75`）のサイドビュー画像を各20〜30枚追加し、商用利用可能なデータセットで再学習。

### B. ストア公開・運用・法務（ローンチ前）
5. **ストア開発者アカウント登録**:
   - Apple Developer Program（年額 $99）、Google Play Console（初回 $25）。
6. **ブランドアセット作成**:
   - アプリアイコン、スプラッシュ画面、App Store / Google Play 用スクリーンショット（横向き撮影UI・MEDIAオーバーレイ・MAP画面）。
7. **プライバシーポリシー・利用規約・権限説明文の確定**:
   - カメラ・マイク・写真ライブラリ・Bluetooth の利用目的（iOS `Info.plist` 文言の最終確認）と、公開用プライバシーポリシーURLの用意。
8. **豆・ロースター・農園マスタデータの拡充**:
   - 正規化マスタ `coffee-master/`（193ロースター・227拠点すべてOpenStreetMap座標付与済・83農園/産地・8初期商品）へ移行・アプリ接続済み。今後、他地域のロースター・商品マスタ（`coffees.json`）を順次拡充する。

---

## 4. ローンチに向けて詰めていく重要ポイント

1. **v1.0 のリリース範囲を「ローカルファースト個人版（Phase 1〜3）」に絞る判断**:
   - Phase 4〜5（サーバー・アカウント・YouTube自動投稿）まで一度に作るとインフラ運用・審査・開発期間が数倍に膨らむ。
   - 設計書 §01.2 / §10.1 の思想どおり、**v1.0 はアカウント不要・完全ローカル完結（撮影＋スケール記録＋認識＋MEDIA再生/書き出し＋自分のコーヒーMAP）で最速ローンチ**し、実ユーザーのフィードバックを得てから Phase 4（コミュニティ）へ進むのが最も低リスクで高品質。
2. **「未実装・準備中機能」のストア審査対策**:
   - Apple App Store 審査では「動作しないダミーボタン」や「サンプルデータの紛れ込み」がリジェクト理由（Guideline 2.1）になりやすい。
   - v1.0 ローンチ前には、Phase 4 用の `COMMUNITY_PUBLIC_SESSIONS`（サンプル公開記録）や未接続の Wi-Fi アップロードキュー表示を **フィーチャーフラグで隠すか、明確に「Phase 4 予定」と分離** する必要がある。
3. **4K 30fps 録画時の端末負荷・ストレージ・熱暴走対策**:
   - 4K 30fps は 3分の抽出で約 600MB〜1.2GB 消費する。実機で長回し試験を行い、必要に応じて「1080p 30fps 省容量モード（30fps固定維持）」を設定オプションにするか判断する。
4. **データバックアップ／エクスポート導線**:
   - ローカルファーストでは機種変更・アプリ削除で `Documents/BrewSessions/` の `session.json` が消えるリスクがある。v1.0〜v1.1 で JSON バックアップ書き出し／復元機能があるとユーザー信頼性が大きく上がる。
5. **Android 側の動画書き出し合成（Media3 Transformer）の扱い**:
   - iOS 単独先行ローンチにするか、Android も同時ローンチして Media3 Transformer を実装するか、対象OS戦略を決める。
6. **クラッシュレポート・計測の導入**:
   - ローンチ直前の仕上げとして、個人情報やフレーム画像を送らない軽量クラッシュ収集（例: Sentry / Firebase Crashlytics）を入れておくと、端末固有のカメラ/BLE不具合を即座に検知できる。
