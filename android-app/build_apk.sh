#!/usr/bin/env bash
set -euo pipefail

export ANDROID_HOME=/opt/android-sdk
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/build-tools/34.0.0:$PATH"

if [ ! -d "$ANDROID_HOME/platforms/android-34" ]; then
  apt-get update -qq >/dev/null
  apt-get install -y -qq unzip wget >/dev/null
  mkdir -p "$ANDROID_HOME/cmdline-tools"
  wget -q -O /tmp/cmdline-tools.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
  unzip -q /tmp/cmdline-tools.zip -d "$ANDROID_HOME/cmdline-tools"
  mv "$ANDROID_HOME/cmdline-tools/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest"
  rm -f /tmp/cmdline-tools.zip
  yes | sdkmanager --licenses >/dev/null 2>&1 || true
  sdkmanager "platforms;android-34" "build-tools;34.0.0" >/dev/null
fi

PROJ=/workspace/android-app/app/src/main
BUILD=/tmp/amul-build
OUT=/workspace/public/downloads
mkdir -p "$BUILD/gen" "$BUILD/obj" "$BUILD/compiled" "$BUILD/apk" "$OUT"

echo "1/6 Compiling resources with aapt2..."
aapt2 compile --dir "$PROJ/res" -o "$BUILD/compiled.zip"

echo "2/6 Linking resources and generating R.java..."
aapt2 link \
  -o "$BUILD/apk/unsigned.apk" \
  -I "$ANDROID_HOME/platforms/android-34/android.jar" \
  --manifest "$PROJ/AndroidManifest.xml" \
  --java "$BUILD/gen" \
  "$BUILD/compiled.zip" \
  --auto-add-overlay

echo "3/6 Compiling Java sources..."
javac -source 11 -target 11 \
  -cp "$ANDROID_HOME/platforms/android-34/android.jar" \
  -d "$BUILD/obj" \
  "$BUILD/gen/com/amul/partner/R.java" \
  "$PROJ/java/com/amul/partner/MainActivity.java"

echo "4/6 Converting bytecode to DEX with d8..."
d8 --lib "$ANDROID_HOME/platforms/android-34/android.jar" \
  --output "$BUILD/apk" \
  $(find "$BUILD/obj" -name '*.class')

echo "5/6 Adding classes.dex and aligning APK..."
cd "$BUILD/apk"
jar uf unsigned.apk classes.dex
zipalign -f -p 4 unsigned.apk aligned.apk

KEYSTORE=/workspace/android-app/amul-debug.keystore
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v \
    -keystore "$KEYSTORE" \
    -alias amul \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass amul1234 -keypass amul1234 \
    -dname "CN=Amul, OU=Mobile, O=Amul Partner, L=Anand, S=Gujarat, C=IN" >/dev/null 2>&1
fi

echo "6/6 Signing APK with apksigner..."
apksigner sign \
  --ks "$KEYSTORE" \
  --ks-pass pass:amul1234 \
  --key-pass pass:amul1234 \
  --ks-key-alias amul \
  --out "$OUT/amul-app.apk" \
  aligned.apk

apksigner verify --print-certs "$OUT/amul-app.apk"
ls -lh "$OUT/amul-app.apk"
echo "APK_BUILD_SUCCESS"
