# Moonshine の wasm のビルドメモ

Even アプリの WebView で Moonshine を動かすための、wasm のビルドの手順とアプリ側の扱いをまとめる。

## Even アプリの webview の制約

Even アプリの webview の状態は次のとおりである（LAN の http で開いたときも、.ehpk でインストールしたときも同じ）。

- `crossOriginIsolated` は false
- `isSecureContext` は true
- `navigator.serviceWorker` がない

そのため SharedArrayBuffer が使えない。Moonshine の npm 版の wasm はスレッド版（pthreads）で、この webview では読み込みがエラーにならないまま途中で止まる。Service Worker で COOP/COEP のヘッダーを付ける方法（coi-serviceworker など）も、Service Worker がないので使えない。

このアプリでは Moonshine の wasm を1スレッド版（SIMD のみ、pthreads なし）でビルドし直して使う。Moonshine の JS の部分は SharedArrayBuffer を使わないので、差し替えるのは `moonshine.mjs` と `moonshine.wasm` だけである。

## 1スレッド版の Moonshine wasm のビルド

上流の Moonshine は1スレッド版のビルドに対応している。

- `language-bindings/wasm/CMakeLists.txt` は、`MOONSHINE_WASM_SINGLE_THREAD` を付けないときだけ `-pthread -sPTHREAD_POOL_SIZE=navigator.hardwareConcurrency` を足す。
- `core/third-party/onnxruntime/find-ort-library-path.cmake` は、1スレッド版のときに `lib/wasm/libonnxruntime_webassembly_singlethread.a` を使う。
- `scripts/build-wasm.sh` は引数 `single-thread`、`skip-ort`、`skip-core` を受け付ける。

リポジトリに入っている ORT（onnxruntime）の wasm のライブラリはスレッド版だけなので、1スレッド版の ORT を先にビルドする。

### 必要なもの

- ディスクの空き: 数 GB（onnxruntime のソースと emsdk とビルドで約 3 GB）
- Python 3 と、Python のパッケージ `flatbuffers`（onnxruntime のビルドスクリプトが `--include_ops_by_config` で使う）
- cmake

### 手順

1. Moonshine を clone する。Git LFS のファイルのうち、少なくとも次の2つは中身が要る。音声合成と話者分離の部分だが、同じ wasm にまとめてビルドされるので、中身がないとコンパイルが通らない。
   - `core/moonshine-tts/src/zipvoice-voices-data.cpp`（約 11.7 MB）
   - `core/cpp-annote/src/community1_cpp_annote_embedded.cpp`（約 2.5 MB）

   ```sh
   GIT_LFS_SKIP_SMUDGE=1 git clone https://github.com/moonshine-ai/moonshine.git
   git -C moonshine lfs pull --include "core/moonshine-tts/src/zipvoice-voices-data.cpp,core/cpp-annote/src/community1_cpp_annote_embedded.cpp"
   ```

2. onnxruntime v1.23.2 を clone する（submodule も含む）。

   ```sh
   git clone --recursive --depth 1 --branch v1.23.2 https://github.com/microsoft/onnxruntime.git
   ```

3. `flatbuffers` を入れた Python の仮想環境を作る。

   ```sh
   python3 -m venv ort-venv
   ort-venv/bin/pip install flatbuffers
   ```

4. 1スレッド版の ORT を静的ライブラリとしてビルドする。`scripts/build-ort-wasm.sh` はスレッド版を先にビルドするので、onnxruntime の `build.py` を直接呼ぶ。`build.py` は emsdk 4.0.8 を `cmake/external/emsdk` に入れる。

   ```sh
   ort-venv/bin/python onnxruntime/tools/ci_build/build.py \
     --build_dir build-simd --config Release \
     --build_wasm_static_lib --enable_wasm_simd \
     --disable_wasm_exception_catching --enable_wasm_api_exception_catching \
     --minimal_build extended custom_ops \
     --include_ops_by_config moonshine/core/third-party/onnxruntime/moonshine-required-operators.config \
     --disable_ml_ops --skip_tests --parallel --compile_no_warning_as_error \
     --emsdk_version 4.0.8 \
     --cmake_extra_defines onnxruntime_USE_KLEIDIAI=OFF onnxruntime_BUILD_UNIT_TESTS=OFF
   ```

   できたライブラリ（約 59 MB）を Moonshine の置き場所にコピーする。

   ```sh
   cp build-simd/Release/libonnxruntime_webassembly.a \
     moonshine/core/third-party/onnxruntime/lib/wasm/libonnxruntime_webassembly_singlethread.a
   ```

5. Moonshine の wasm を1スレッド版でビルドする。`EMSDK` には手順 4 の emsdk を指定する。

   ```sh
   EMSDK=$PWD/onnxruntime/cmake/external/emsdk \
     bash moonshine/scripts/build-wasm.sh single-thread skip-ort
   ```

   `moonshine/language-bindings/wasm/build` の下に `moonshine.mjs` と `moonshine.wasm` ができる。

6. このアプリの `vendor/moonshine-wasm/dist/` の `moonshine.mjs` と `moonshine.wasm` を、手順 5 でできた2つに差し替える。

## アプリ側の扱い

- Vite の開発サーバーは COOP/COEP のヘッダーを付けない。実機と同じく分離されていない状態で動かすためである。
- 音声認識では Moonshine の `Transcriber` をページのスレッドで動かす。文字にする処理のあいだページは止まり、メガネの音声のイベントはそのあいだ溜まる。
- Moonshine の `SttWorkerHost`（module worker）は `?worker=1` のときだけ使う。Vite のビルドは `stt-worker.js` を、それが読み込むモジュールを含めずにそのままコピーする。実機ではこの worker がエラーを出さずに止まり、シミュレーターでは理由を出さずに起動直後に失敗する。
- シミュレーターは Mac の音声入力をアプリに流す。`?feed=<wav の URL>` でファイルの音声を流して試すときも、Mac のマイクの音声が入ることがある。
