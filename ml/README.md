# COFFEE VIDEO MEMO — 器具識別 TFLite モデル学習ガイド

`mill_classifier.tflite`（ミル3機種＋未配置）と `dripper_classifier.tflite`（ドリッパー6機種＋未配置）を、**Google Colab 無料GPU（T4）** で転移学習（MobileNetV2）し、iOS / Android アプリへ組み込む手順です。

## 1. クラス定義（[labels.json](./labels.json) と厳密一致）

### `mill_classifier.tflite`（4クラス・左エリア）
| index | フォルダ名 / ラベル | アプリ表示名 |
| --- | --- | --- |
| 0 | `comandante` | Comandante |
| 1 | `timemore` | TIMEMORE |
| 2 | `1zpresso` | 1Zpresso |
| 3 | `none_or_other` | 未判定（未配置／その他） |

### `dripper_classifier.tflite`（7クラス・中央エリア）
| index | フォルダ名 / ラベル | アプリ表示名 | 自動設定される形状 |
| --- | --- | --- | --- |
| 0 | `hario_v60` | HARIO V60 | 円錐 |
| 1 | `hario_switch` | HARIO V60 Immersion Switch | 円錐（浸漬） |
| 2 | `kalita_wave` | Kalita Wave | フラットボトム |
| 3 | `timemore_b75` | TIMEMORE B75 | フラットボトム |
| 4 | `cafec_flower` | CAFEC フラワードリッパー | 円錐 |
| 5 | `april_plastic_brewer` | April Plastic Brewer | フラットボトム |
| 6 | `none_or_other` | 未判定（未配置／その他） | — |

## 2. 最短ワークフロー（Google Colab 無料GPU）

1. [CoffeeVideoMemo_Equipment_TFLite_Colab.ipynb](./CoffeeVideoMemo_Equipment_TFLite_Colab.ipynb) を [Google Colab](https://colab.research.google.com/) へアップロードして開きます。
2. メニュー「ランタイム」→「ランタイムのタイプを変更」→ **T4 GPU** を選択します。
3. セル 1〜2 を実行すると、Google Drive に `CoffeeVideoMemo_Dataset/mill/...` と `CoffeeVideoMemo_Dataset/dripper/...` のフォルダ雛形が自動作成されます。
4. 各フォルダへ **1クラスあたり 30〜50枚（最低10枚以上）** の画像をアップロードします。
5. セル 3〜7 を順番に実行すると、約3〜5分で学習・混同行列レポート・契約検証が完了し、`mill_classifier.tflite` と `dripper_classifier.tflite` が自動ダウンロードされます。
6. ダウンロードした2ファイルを `ml/output/` へ置き、次を実行します：
   ```bash
   bash ml/install_models_to_app.sh ml/output
   ```

## 3. 識別精度を高める撮影・収集のコツ

透明・樹脂ドリッパー（**HARIO V60 / CAFEC フラワードリッパー / TIMEMORE B75 / April Plastic Brewer**）は輪郭が似ているため、以下を意識すると実機精度が大きく上がります。

- **サイドビュー（横からのアングル）を中心に撮る**: アプリ本番と同じ高さ（サーバーに乗せた状態・スケールの上）を多めに入れる。
- **照明と背景を3パターン以上混ぜる**: 自然光（昼）、暖色LED（夜）、白背景／木目テーブル背景。
- **ドリッパーの状態バリエーションを含める**: 空のドリッパー、ペーパーを敷いた状態、粉が入った状態の3パターンを各クラスに混ぜる。
- **`none_or_other` を必ず充実させる**: 何も置いていないテーブル、マグカップだけ、ケトルだけ、手が映り込んだ写真などを 30〜50 枚入れると誤検出が激減します。
- **ミルの識別ポイント**: Comandante（木目/黒ボディ＋木玉ハンドル）、TIMEMORE（格子ローレット加工の円筒ボディ）、1Zpresso（調整ダイヤル＋独特のクランク形状）が画面に収まる構図を含める。

## 4. ネイティブ推論契約（アプリ側実装と一致）

- 入力テンソル: `[1, 224, 224, 3]` / `float32` / 値域 `[-1.0, 1.0]`（`(RGB - 127.5) / 127.5`）
- 出力テンソル: `[1, 4]`（mill）または `[1, 7]`（dripper） / `float32` / `softmax`
- 信頼度しきい値: `0.60` 未満および `none_or_other` は未判定（`null`）扱い（設計書 §04.3）。
