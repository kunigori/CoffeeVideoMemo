# `ml/runs/` — オンデバイス学習・評価成果物保存規約

[RECOGNITION.md](../../RECOGNITION.md) §4 に従い、実際にモデルの再学習または新規学習（器具識別・状態認識・音響イベント認識）を実行した場合は、1 実行ごとに `ml/runs/<YYYYMMDD_HHMMSS>_<task>/` を作成し、以下の成果物を漏れなく保存する。

## 必須ファイル一覧

| ファイル名 | 内容 |
| --- | --- |
| `run_manifest.json` | 実行環境（`colab` / `local` 明記）、実行日時、GPU情報、Python/TensorFlow版、データセット取得元・利用許諾、クラス別件数、Train/Val/Test 3分割方法（セッションID単位でリーク防止）、ハイパーパラメータ、出力 `.tflite` の SHA-256、ラベル順、入出力テンソル仕様、前処理仕様 |
| `metrics.json` | Epoch 別 `train_loss` / `val_loss` / `train_acc` / `val_acc`、独立テストセット（`test`）の Loss / Accuracy / Macro & Per-class Precision・Recall・F1、混同行列 |
| `train.log` | 学習・量子化・評価の標準出力ログ |
| `*.ipynb` または `train_snapshot.py` | 実行済みノートブック（出力セル保持）または実行時スクリプト |
| `*.tflite` | 書き出し済みオンデバイスモデル（`verify_tflite_models.py` で契約検証済み） |

## 注意事項
- 未実行のノートブックやテスト結果のないモデルは「学習完了」として扱わない。
- ユーザーの動画・音声を本人の明示許可なく外部環境へ送信してはならない。
- 商用配布時は自前撮影・利用許諾済みデータセットへ完全移行すること。
