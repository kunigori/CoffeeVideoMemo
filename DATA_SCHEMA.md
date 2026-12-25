# CoffeeVideoMemo — データアーキテクチャ＆スキーマ設計書（DATA_SCHEMA.md）

> 最終更新: 2026-12-19（基準コミット: `87e0ddb22250a0fc63287c3baf76c698e815ad76`）  
> 位置づけ: `BrewSession` スキーマ、24種工程イベント、センサー時系列、AI観測、来歴管理（実測/推定/入力）、物理ファイル構成、マイグレーション、永続化・障害対策の**単一の正本**。  
> 関連文書: [AGENTS.md](./AGENTS.md) / [ARCHITECTURE.md](./ARCHITECTURE.md) / [UIUX.md](./UIUX.md) / [RECOGNITION.md](./RECOGNITION.md) / [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md)

---

## 1. 現行データ構造（`schemaVersion: "1.0.0"`）のコード検証済み問題箇所

[src/domain/brewSession.ts](./src/domain/brewSession.ts)、[src/domain/pourStateMachine.ts](./src/domain/pourStateMachine.ts)、[src/domain/timemoreScaleProtocol.ts](./src/domain/timemoreScaleProtocol.ts)、[src/repositories/brewSessionRepository.ts](./src/repositories/brewSessionRepository.ts) の実コード調査で判明した問題は以下の通り。

| # | 問題カテゴリ | 該当箇所 | 具体的な問題 |
| --- | --- | --- | --- |
| 1 | **既定値による実測値の捏造** | `brewSession.ts:246-247` (`createBrewSessionFromCapture`) | 未取得の豆重量に `15` (g)、未取得の水温に `92` (℃) を既定値で強制代入し、実測値と区別不能のまま保存している。 |
| 2 | **総注湯量の誤算出** | `brewSession.ts:259-263` | 全サンプルの最大重量 `maxWeight` をそのまま `totalWaterGrams` にしている。リンス水、未Tareの器具重量、誤接触がそのまま総抽出湯量に混入する。 |
| 3 | **抽出時間の誤算出** | `brewSession.ts:273-275, 691-695`, `pourStateMachine.ts:450-457` | `brewDurationMs = video.durationMs - brewStartOffsetMs` として録画停止時刻＝抽出終了時刻とみなしており、落ち切り後の映像が抽出時間へ算入される。 |
| 4 | **疑似1投目の自動生成** | `useTimemoreScale.ts:340-346, 404-424` | 録画開始時に `{ stageNumber: 1, timestampMs: 0 }` を無条件生成し、注湯未検知でも 1 投イベントを捏造する。 |
| 5 | **固定3投・3ステージ前提** | `timemoreScaleProtocol.ts:86-93` (`1 \| 2 \| 3`), `useTimemoreScale.ts:230-235`, `brewSession.ts:225-236` (3投目=`DRAW DOWN`), `constants.ts:104-150`, `CameraScreen.tsx:105,693` | 1投式や4〜5投式（4:6メソッド等）で4投目以降のマーカーが切り捨てられ、3投目が誤って `DRAW DOWN` と名付けられる。 |
| 6 | **来歴（Provenance）の欠如と破壊** | `brewSession.ts:519-520, 618-619, 728, 733` | `measured / estimated / user_entered / configured / unknown` の区別がなく、手動入力時に `ocrConfidence: 1.0` / `status: 'detected'` で上書きしてしまう。 |
| 7 | **時刻基準のズレ** | `recordingService.ts:302-314`, `CameraScreen.tsx:453, 503-546, 573` | REC 押下時刻と実 MP4 フレーム 0（PTS）のズレ（150〜600ms+）を補正せず、`videoMetrics.durationMs` も破棄して壁時計時間を保存している。 |
| 8 | **スケール情報の欠落・Tare不具合** | `timemoreScaleProtocol.ts:50-65`, `useTimemoreScale.ts:274-301`, `pourStateMachine.ts:203-221` | `isStable`・`batteryPercent`・BLE切断区間が未保存。`tare()` は ACK 前に `0.0g` へ強制上書きし、`pourStateMachine` の開いた注湯区間を閉じずに重量を 0 にして `pouredGrams` を破壊する。 |
| 9 | **豆スナップショットと修正履歴の欠如** | `brewSession.ts:63-75`, `CameraScreen.tsx:380-384, 446-464` | 焙煎日・購入日・ロット・豆袋画像パス・生OCRテキスト・ユーザー修正履歴が保存されず、撮影した豆袋画像も直後に削除される。 |
| 10 | **永続化・障害対策の欠陥** | `brewSessionRepository.ts:42-88, 124-138`, `patches/...:444, 1597, 1618, 1809` | 未リンク時に本番でも `memory-fallback` で成功扱い。Android 書き込みが非原子的。破損 JSON を無音スキップ。iOS で `ph://` パスを `exportComposedVideo` に渡すと `fileExists` で必ず失敗。絶対パス保存のためアプリアップデート時にサンドボックス UUID 変化でリンク切れを起こす。 |

---

## 2. 論理データ分離と新スキーマ（`schemaVersion: "2.0.0"`）

1 回のコーヒー体験を 1 セッション（`sessionId`）として扱い、以下の **8 つの論理ドメイン**に分離する。

1. **セッション基本情報（Core / Session Meta）**
2. **元動画・音声（Media Reference & Timing Sync）**
3. **実測センサーデータ（Telemetry: Scale / BLE / Tare / Gaps）**
4. **AI 観測結果（Observations: Vision / OCR / Audio 生観測・根拠）**
5. **工程イベント（Events: 24種タイムライン）**
6. **抽出レシピ・集計情報（Target Recipe vs Measured/Computed Summary）**
7. **ユーザー修正情報（Edits & Revision History — 再解析保護）**
8. **動画編集・書き出し設定（Export / Chapter / Clip Edits）**

### 2.1 実測値と推定値の厳格な識別（`ValueProvenance`）

すべての主要数値・分類項目は以下の `TrackedValue<T>` 契約で来歴を保持する。**未取得の数値を既定値で埋めて `measured` として保存することを禁止する。**

```ts
export type ValueSource =
  | 'measured'      // センサー等による実測（BLEスケール、映像メタデータ等）
  | 'estimated'     // AI推論や時系列計算による推定
  | 'user_entered'  // ユーザーによる手入力・修正
  | 'configured'    // ユーザーが事前設定した目標レシピ値・設定値
  | 'unknown';      // 未取得（value は null）

export type ConfirmationStatus =
  | 'unconfirmed'   // AI自動生成・未確認
  | 'confirmed'     // ユーザー確認済み（再解析で上書き禁止）
  | 'edited';       // ユーザー修正済み（再解析で上書き禁止）

export interface TrackedValue<T> {
  readonly value: T | null;
  readonly source: ValueSource;
  readonly confidence?: number | null;             // AI推定時のみ（計算不能なら null）
  readonly modelVersion?: string | null;           // AI推定時のモデル版・SHA短縮等
  readonly evidenceIds?: readonly string[];        // observations.json の根拠ID参照
  readonly confirmationStatus: ConfirmationStatus;
  readonly updatedAtIso?: string | null;
}
```

- **目標レシピ（`targetRecipe`）と実測結果（`actualSummary`）の分離:**
  - `targetRecipe`: ユーザーが設定した目標（例: 15g / 92℃ を `source: 'configured'` として保持するのは許容）。
  - `actualSummary`: 当該セッションで実際に得られた値。豆重量・水温を計測も入力もしていなければ `{ value: null, source: 'unknown', confirmationStatus: 'unconfirmed' }` とする。

---

## 3. コーヒー体験全体の工程イベント仕様（24種）

抽出工程を単一の固定順序状態マシンや固定3投に縛らず、**重複・同時進行（例: グラインド＋リンス）・順序入れ替え・省略・1投〜N投・浸漬型ドリッパー**を許容するイベント配列として定義する。

### 3.1 工程イベント種別（`BrewProcessEventType`）

| `eventType` | 内容 | `eventType` | 内容 |
| --- | --- | --- | --- |
| `weigh_beans` | 豆の計量 | `bloom_pour` | 蒸らし注湯 |
| `adjust_grind_setting` | 挽き目の調整 | `bloom_wait` | 蒸らし待機 |
| `grinding` | グラインド | `brew_pour` | 本抽出の注湯 |
| `weigh_grounds` | 粉の計量 | `brew_wait` | 注湯間の待機 |
| `heat_water` | 湯沸かし | `agitation` | 攪拌・スワリング |
| `set_filter` | ペーパーセット | `immersion` | 浸漬（Switch 等） |
| `paper_rinse` | ペーパーリンス | `release_valve` | 浸漬型ドリッパーの開放 |
| `discard_rinse_water` | リンス水の廃棄 | `drawdown` | 落ち切り |
| `add_grounds` | 粉の投入 | `remove_dripper` | ドリッパー取り外し |
| `level_grounds` | 粉のならし | `weigh_beverage` | 抽出液の計量 |
| `tare` | スケールの風袋引き | `serve` | カップへの移し替え |
| `tasting` | テイスティング | `unknown` | 不明な工程 |

### 3.2 イベントデータ契約（`ProcessEvent`）

```ts
export interface ProcessEvent {
  readonly eventId: string;
  readonly eventType: BrewProcessEventType;
  /** 元動画の共通タイムライン基準（ms）。瞬間イベントは startMs === endMs を許容 */
  readonly startMs: number;
  readonly endMs: number | null;
  /** 注湯イベント（bloom_pour / brew_pour）のみ 1 始まりの連番。それ以外は null */
  readonly pourIndex: number | null;
  readonly metrics: {
    readonly startWeightGrams?: number | null;
    readonly endWeightGrams?: number | null;
    readonly deltaWeightGrams?: number | null;
    readonly avgFlowRateGramsPerSec?: number | null;
    readonly maxFlowRateGramsPerSec?: number | null;
    readonly weighingPurpose?: WeighingPurpose | null;
  };
  readonly source: ValueSource;
  readonly confidence: number | null;
  readonly evidenceIds: readonly string[];
  readonly recognitionModelVersion: string | null;
  readonly confirmationStatus: ConfirmationStatus;
  readonly revision: number;
  /** ユーザーが削除（論理削除）したAIイベントを再解析で復活させないためのフラグ */
  readonly deletedByUser?: boolean;
}
```

---

## 4. 重量・流速・計量用途・時刻同期の設計

### 4.1 テレメトリ記録契約（`telemetry.jsonl` / `TelemetryRecord`）

取得できたセンサー事実のみを追記し、未取得データを補完したふりをしない。

```ts
export type WeighingPurpose =
  | 'beans'
  | 'grounds'
  | 'rinse_water'
  | 'brew_water'
  | 'beverage'
  | 'equipment'
  | 'unknown';

export type TelemetryRecord =
  | {
      readonly kind: 'weight_sample';
      readonly receivedAtMonotonicMs: number;
      readonly receivedAtEpochMs: number;
      readonly videoOffsetMs: number | null;     // 映像PTS同期済み相対時刻
      readonly weightGrams: number;
      readonly deviceFlowRateGramsPerSec: number | null;
      readonly computedFlowRateGramsPerSec: number | null;
      readonly isStable: boolean | null;
      readonly zeroOffsetGrams: number | null;
      readonly batteryPercent: number | null;
      readonly weighingPurpose: WeighingPurpose;
    }
  | {
      readonly kind: 'tare_request' | 'tare_ack';
      readonly receivedAtMonotonicMs: number;
      readonly videoOffsetMs: number | null;
      readonly preTareWeightGrams: number | null;
    }
  | {
      readonly kind: 'ble_connection';
      readonly state: 'connected' | 'disconnected' | 'reconnecting' | 'reconnected';
      readonly receivedAtMonotonicMs: number;
      readonly videoOffsetMs: number | null;
      readonly deviceModel: string | null;
      readonly deviceId: string | null;
      readonly resolutionGrams: number | null;   // 例: 0.1
    }
  | {
      readonly kind: 'data_gap';
      readonly startVideoOffsetMs: number;
      readonly endVideoOffsetMs: number;
      readonly reason: 'ble_disconnect' | 'packet_timeout' | 'app_background';
    };
```

### 4.2 総抽出湯量・抽出時間の厳密定義
- **総抽出湯量（`totalBrewWaterGrams`）:**
  - `maxWeight` の流用を廃止する。
  - `eventType` が `bloom_pour` または `brew_pour`（かつ `deletedByUser !== true`）の確定イベントの `deltaWeightGrams` 合計から算出する。
  - `paper_rinse` の注湯量・`discard_rinse_water`・器具の着脱重量・Tare 前の重量は**絶対に総抽出湯量に含めない**。
  - 通信欠損に接する投の注湯量は未確定とし、前後の重量差を跨いで加算しない。ACKはTareの証跡として保存し、重量サンプルは重量通知から記録する。
  - スケール未接続や Tare 欠損で確定不能な場合は `source: 'estimated'` または `source: 'unknown'`（`value: null`）とする。
- **独立した 4 つの時間指標（`summary.json` / `timing`）:**
  - `recordingDurationMs`: 実 MP4 コンテナ長（`inspectVideoMetrics` / `<Video onLoad>` 優先）
  - `brewDurationMs`: 最初の抽出注湯（`bloom_pour` or 最初の `brew_pour`）の `startMs` から、抽出終了イベント（`drawdown.endMs` / `remove_dripper.startMs` / ユーザー確定終了時刻）までの時間。抽出終了が特定できない場合は録画終了をそのまま抽出終了とせず `estimated` または `unknown` とする。
  - `grindDurationMs`: `grinding` イベントの合計時間（未検知時は `null`）
  - `bloomDurationMs`: `bloom_pour.startMs` から `bloom_wait.endMs`（または2投目開始）まで（未検知時は `null`）

### 4.3 映像 PTS・音声・BLE・AI 観測の時刻同期
- `フレーム数 / 30` だけの時刻同期を禁止する。
- `recordingSync` に以下を記録し、共通時間軸（動画フレーム 0 = `0 ms`）へ対応付ける：
  - `recButtonPressedMonotonicMs`（JS ボタン押下時刻）
  - `nativeRecordingStartedMonotonicMs`（ネイティブ `AVAssetWriter` / `MediaRecorder` 開始コールバック時刻）
  - `videoFirstFramePtsMs`（取得可能な場合の実映像先頭 PTS オフセット）
  - `syncPrecision`: `'pts_aligned' | 'native_callback_aligned' | 'js_button_fallback'`

---

## 5. コーヒーマスターと購入豆スナップショットの分離

既存の [coffee-master/](./coffee-master/) を正規化マスターとして維持する。各データの件数と版は [metadata.json](./coffee-master/metadata.json) を参照。

新しい撮影では [豆袋OCR](./RECOGNITION.md) で読めた項目を撮影時のスナップショットに保存する。読み取った項目は `estimated`、未取得は `null` とする。旧セッションのマスターID、MAP用地理情報、購入豆スナップショットは互換性のため保持する。

```ts
export interface SessionBeanSnapshot {
  // マスター参照（未登録豆の場合はすべて null 可）
  readonly masterDataVersion: string | null;
  readonly coffeeId: string | null;
  readonly roasterId: string | null;
  readonly roasterLocationId: string | null;
  readonly originIds: readonly string[];

  // 撮影当時の個別スナップショット（手入力・未登録豆も完全に保持）
  readonly productName: TrackedValue<string>;
  readonly roasterName: TrackedValue<string>;
  readonly roasterLocationName: TrackedValue<string>;
  readonly country: TrackedValue<string>;
  readonly region: TrackedValue<string>;
  readonly farmOrProducer: TrackedValue<string>;
  readonly varieties: readonly string[];
  readonly process: TrackedValue<string>;
  readonly roastLevel: TrackedValue<string>;
  readonly roastDate: TrackedValue<string>;       // YYYY-MM-DD
  readonly purchaseDate: TrackedValue<string>;    // YYYY-MM-DD
  readonly lotNumber: TrackedValue<string>;

  // 証跡（非破壊保存）
  readonly bagImageRelativePath: string | null;   // 例: "bag_snapshot.jpg"
  readonly rawOcrLines: readonly string[];
  readonly ocrFields?: BeanBagFields;            // 項目ごとのOCR原文と補正値
  readonly ocrCorrections?: readonly BeanBagCorrection[]; // RECORDで確定した訂正ペア
  readonly ocrCandidates: readonly BrewSessionBeanCandidate[];
  readonly bagRecognitionStage:
    | 'none'
    | 'bag_detected'
    | 'ocr_succeeded'
    | 'master_matched'
    | 'user_confirmed';
}
```

### 5.1 農園・精製所・生産者組合を独立して記録する案（検討中、未実装）

**推奨方針**　1回の抽出で使った豆に対し、農園・精製所・生産者組合をそれぞれ任意で1件まで指定する。たとえば「Kieni Factory と Mugaga 組合が判明し、農園名は不明」という記録では、農園欄を空欄のまま保存できる。商品マスターやロースター別の銘柄一覧は必要としない。

#### 現行の制約

- [recordBeanSelection.ts](src/domain/recordBeanSelection.ts) の `BeanSelection` は `originId` を1件保持する。`saveRecordBean` は産地変更時に `originIds` を1件または空配列に置き換える。
- [brewSession.ts](src/domain/brewSession.ts) の `BrewSession.farm` は1地点分。[mapProjection.ts](src/features/map/mapProjection.ts) の `extractPlace` も1件だけを参照する。`originIds` にIDを追加するだけでは、種別、記録時の名称・座標、個別の解除を復元できない。

#### 保存案

次の任意フィールドを `SessionBeanSnapshot` に持たせる。下記は設計例で、現在の型や保存ファイルには適用していない。

```ts
interface RecordedOrigin {
  id: string;
  name: string;
  countryCode: string;
  location: GeoLocationInfo | null;
  resolvedFromOriginId: string | null;
  masterDataVersion: string;
}

interface OriginSelections {
  farm: TrackedValue<RecordedOrigin>;
  processor: TrackedValue<RecordedOrigin>;
  cooperative: TrackedValue<RecordedOrigin>;
  area: TrackedValue<RecordedOrigin>;
}
// SessionBeanSnapshot に originSelections?: OriginSelections を追加する案
```

| 欄 | 対象の origin.type | 役割 |
|---|---|---|
| 農園 | farm、estate | 栽培した農園 |
| 精製所 | washing_station、factory、mill | 加工施設 |
| 生産者組合 | cooperative | 生産者組織、連合会 |
| 産地 | region、village、country | 既存の地域指定、地域だけ判明した場合 |

- マスターのIDを正本として選択を検証し、確定時の名前・位置・精度・参照元・版・来歴を欄ごとに保持する。名称や読みの変更で過去の記録を更新しない。親地域は位置の補完専用とする。
- 同じセッションでの併記はその豆についてのみ有効。農園と精製所、精製所と組合はいずれも多対多になり得る。恒久的な関係をマスターに持たせる場合は別途、両端のID、関係種別、出典、確認日、有効期間を記録する。名称の部分一致・地理的近接・過去の併記を根拠に所属や委託を自動確定しない。
- 既存の候補選択を各欄で再利用する。未選択文字列、異なる種別のID、単一産地で国が矛盾する新規選択は確定させない。消去は指定欄のみ、未編集欄は維持する。OCR原文と訂正履歴は独立して保存し、再解析で確定済みの値や明示的な解除を復活・上書きしない。ブレンドの複数産地指定は別途検討する。

#### 互換性と移行順序

1. 読み取り側を先に導入する。新フィールドがない記録だけ、既存の `originIds` と `farm.id` を照合し、リダイレクト解決後の種別が確定する場合に該当欄へ仮表示する。起動時の一括書き換えはしない。解決不能・同じ役割の複数ID・自由入力・OCR文字列は原文と元IDを保持し推測しない。
2. 新規保存時は各欄を同一トランザクションで更新する。互換用 `originIds` は農園、精製所、組合、産地の順で重複を除いて生成し、移行できなかった旧IDは保持する。`farm` は旧表示用の代表地点として同じ優先順で投影する。新フィールドが存在し、ある欄が空の場合は旧値を補わない。旧版が再保存で情報を落とすため、書き込み開始前にスキーマ版と旧版への復帰手順を決める。
3. 地図は役割ごとのピンを返し、同じ代表座標を共有する施設もIDで区別する。抽出回数はセッションIDで重複を除く。施設と地域代表点の違いを表示する。
4. 受け入れ試験には、3欄の同時保存・再起動、精製所だけの記録、1欄の変更・解除、取消、旧データ読込と再保存、未解決ID、所属変更、OCR再解析、地図集計、保存失敗時の復元を含める。

---

## 6. 物理ファイル保存構成・パス参照・障害対策

### 6.1 目標ディレクトリ構成（`Documents/BrewSessions/<sessionId>/`）

既存の `BrewSessions/<sessionId>/session.json` 構造を後方互換を保ったまま段階拡張する。

```text
Documents/BrewSessions/<sessionId>/
├── session.json        # コアメタデータ・schemaVersion・動画参照・豆スナップショット・保存状態
├── video.mp4           # （任意・ローカル管理時）または PhotoLibrary/MediaStore 外部参照
├── thumbnail.jpg       # 一覧用サムネイル（セッション内相対パス "thumbnail.jpg" で参照）
├── bag_snapshot.jpg    # 豆袋静止画スナップショット（相対パス参照・任意）
├── telemetry.jsonl     # 10Hz BLE重量・流速・Tare・接続・欠損ログ（1行1JSONで追記耐性確保）
├── observations.json   # AI生観測結果（器具分類・状態認識・音響イベント・OCR生結果）
├── events.json         # 24種工程タイムラインイベント配列
├── summary.json        # 集計済み抽出サマリー・目標レシピ vs 実測値
└── edits.json          # ユーザー修正履歴（修正前/修正後/タイムスタンプ）＆動画書き出し設定
```

- **相対パス参照の採用:** サンドボックス内ファイル（`thumbnail.jpg`, `bag_snapshot.jpg`, `exported.mp4`, サイドカー群）は **端末固有の絶対パス（`/var/mobile/Containers/Data/Application/<UUID>/...`）を保存せず、`BrewSessions/<sessionId>/...` の相対パス**で保持し、実行時に `Documents` ルートと結合する。これにより iOS アプリ更新・バックアップ復元・機種変更でのリンク切れを防ぐ。
- **動画ファイルの参照:** 写真フォルダへ永続化した動画（iOS `ph://<localIdentifier>` / Android `content://...`）については、iOS の `exportComposedVideo` / サムネイル生成 / `inspectVideoMetrics` が `PHAsset.fetchAssets(withLocalIdentifiers:)` → `PHImageManager.requestAVAsset` 経由で読み出せるよう修正し（現行の `FileManager.fileExists("ph://...")` 失敗バグを解消）、Android も `ContentResolver` 経由の `MediaMetadataRetriever` / `FileDescriptor` 読み出しへ統一する。
- **SQLite 検索インデックス方針:** セッション件数増大で一覧検索・MAP フィルターが重くなった場合のみ、SQLite を**再構築可能な読み取り専用キャッシュ／検索インデックス**として導入する。**正本は常に JSON / JSONL ファイル群**とし、JSON と SQLite の二重正本を作らない。

### 6.2 スキーマ管理とマイグレーション
- すべての `session.json` に `schemaVersion`（現行 `"1.0.0"` → 新 `"2.0.0"`）を必須化する。
- `migrateBrewSession(raw: unknown): { session: BrewSessionV2; warnings: string[]; migratedFrom: string | null }` を純粋関数として実装し、読み込み時に実行時バリデーション＋自動マイグレーションを行う。
- 旧 v1.0.0 セッションを読み込んだ場合、`doseGrams: 15` / `waterTempC: 92` 等の旧既定値は `source: 'estimated'` または `legacy_default` 注記付きで安全に変換し、**旧形式の記録を 1 件も失わない**。
- 破損 JSON を無音で握りつぶす現行 `catch {}`（`brewSessionRepository.ts:133`）を廃止し、破損ファイル一覧を診断ログ＋復旧可能な通知として返却する。

### 6.3 永続化・障害対策ルール
1. **本番環境での `memory-fallback` 禁止:**
   - 現行 `brewSessionRepository.ts:84` の暗黙 `memory-fallback` は**ユニットテスト（`__tests__` で明示注入）のみ**に限定する。
   - 本番ランタイムでネイティブファイル I/O ブリッジが利用不可の場合は、**保存成功を返さず明示エラー**とする。
2. **原子的書き込み（Atomic Write）:**
   - iOS は `.atomic` 書き込みを維持し、Android も一時ファイル（`session.json.tmp`）へ書き込み＋`fsync`＋`renameTo` による原子的置換へ修正する。
   - 同一 `sessionId` への並行更新を直列化し、`CameraScreen.tsx:538` のような後続非同期処理によるユーザー編集上書きレースを防ぐ。
3. **動画と JSON の独立保存状態管理:**
   - `persistenceState: { video: 'temporary' | 'persisted' | 'missing' | 'failed'; metadata: 'draft' | 'saved' | 'failed'; telemetry: 'recording' | 'flushed' | 'failed' }` を分離管理し、双方が永続化されたことを確認してから一時 MP4 を安全削除する（現行の no-op `deleteTemporaryVideo` を実処理へ修正）。
4. **録画中のチェックポイント＆クラッシュ復旧:**
   - `telemetry.jsonl` は録画中も一定間隔で追記フラッシュし、アプリ強制終了後に再起動した際は未完了の `draft` セッションを検出して復旧または破棄をユーザーへ案内する。
5. **再解析からのユーザー修正保護:**
   - 撮影後の再解析（新しい AI モデルでの再推論等）は、`confirmationStatus === 'confirmed' || 'edited'` のフィールドおよび `deletedByUser === true` のイベントを**絶対に上書き・復活させない**。修正前後の履歴は `edits.json` に保持する。
6. **バックアップ・エクスポート:**
   - 1 セッションフォルダ（`BrewSessions/<sessionId>/`）および全セッションを ZIP 等でまとめて書き出し・復元できる構造を目標とする。
