#!/usr/bin/env bash
set -euo pipefail

# Google Colab等で学習・ダウンロードした .tflite を iOS / Android の規定配置先へコピーするスクリプト
# 使い方: bash ml/install_models_to_app.sh ml/output

SRC_DIR="${1:-ml/output}"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

MILL_SRC="${SRC_DIR}/mill_classifier.tflite"
DRIPPER_SRC="${SRC_DIR}/dripper_classifier.tflite"

if [[ ! -f "${MILL_SRC}" || ! -f "${DRIPPER_SRC}" ]]; then
  echo "[ERROR] モデルファイルが見つかりません。"
  echo "  必要: ${MILL_SRC}"
  echo "  必要: ${DRIPPER_SRC}"
  exit 1
fi

ANDROID_ASSETS_DIR="${ROOT_DIR}/android/app/src/main/assets"
IOS_MODELS_DIR="${ROOT_DIR}/ios/CoffeeVideoMemo/Models"

mkdir -p "${ANDROID_ASSETS_DIR}" "${IOS_MODELS_DIR}"

cp -f "${MILL_SRC}" "${ANDROID_ASSETS_DIR}/mill_classifier.tflite"
cp -f "${DRIPPER_SRC}" "${ANDROID_ASSETS_DIR}/dripper_classifier.tflite"

cp -f "${MILL_SRC}" "${IOS_MODELS_DIR}/mill_classifier.tflite"
cp -f "${DRIPPER_SRC}" "${IOS_MODELS_DIR}/dripper_classifier.tflite"

echo "[OK] Android assets へ配置完了: ${ANDROID_ASSETS_DIR}"
echo "[OK] iOS Models へ配置完了   : ${IOS_MODELS_DIR}"
echo ""
echo "次の実機ビルド手順:"
echo "  1. iOS: Xcode で ios/CoffeeVideoMemo.xcworkspace を開き、"
echo "     ios/CoffeeVideoMemo/Models/ 配下の 2 つの .tflite を"
echo "     Target 'CoffeeVideoMemo' -> Build Phases -> Copy Bundle Resources へ追加"
echo "  2. iOS: cd ios && pod install && cd ..  (TensorFlowLiteSwift をリンク)"
echo "  3. Android: npx react-native run-android (build.gradle に tensorflow-lite 設定済み)"
