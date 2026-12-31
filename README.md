# オフライン会話アシスト（Offline Talk Assist）

Even G2 のマイクで拾った声を、スマートフォンの中だけで文字にして、メガネに出す Even Hub アプリ。音声認識には [Moonshine](https://github.com/moonshine-ai/moonshine) の日本語のストリーミングモデル（Tiny Streaming）を使う。音声も聞き取った内容も外部に送らず、スマートフォンに保存もしない。モデルはアプリに含めているので、スマートフォンが機内モードでも動く。

## メガネの表示

- いちばん上の行の左に状態、右に日付と時刻とメガネの電池の残量を出す。R1 リングの電池の残量（「R:96%」の形）も出せる。右に出す 4 つはそれぞれスマートフォンの画面で出すかどうかを選べ、初めは R1 リングの電池だけ出さない。
- 状態は、◎ が聞いている、● が聞き取った声を文字にしている途中である。止めているときは「停止中 タップで再開」と出る。
- メガネのつるをタップすると、聞き取りを止めたり始めたりする。ダブルタップするとアプリを終える。
- 発話と発話の間の無音が設定の秒数（初めは 1.5 秒）以上なら改行し、それより短ければ「／」でつなぐ。話している途中の発話には末尾に「…」を付ける。
- 画面に収まらなくなったら、古い行から消す。何文字で折り返すかはメガネのフォントの文字幅から計算する。行数はいちばん上の行を含めて初めは 10 行である。
- 言い終わってから設定の時間（1 分、3 分、5 分。初めは 3 分）が過ぎた発話は、メガネとスマートフォンの画面の両方から消す。
- 同じ 1〜10 文字の並びが 4 回以上続いたら、3 文字以上になる最小の回数まで縮める。雑音で、モデルが同じ語を繰り返し出すことがあるためである。
- 新しい発話がないまま設定の時間（初めは 30 秒）が過ぎると、メガネの表示を消す。頭を傾けるか、つるをタップするか、新しい発話があるか、メガネをかけ直すか、アプリが前面に戻ると、また同じ時間だけ表示する。表示が消えているときのタップは、表示を戻すだけで、聞き取りは止めない。表示を消さない設定もある。

## スマートフォンの画面

画面の上にはメガネに出しているのと同じ内容を出す。表示中の文字は長押しで選ぶか「表示中の文字をコピー」のボタンでコピーできる。メガネから消えた内容はスマートフォンの画面にも残さない。

設定できるのは次の項目である。

- 表示: 改行する無音の長さ、発話の表示時間、会話が途切れたら消灯、表示行数
- 右上に出すもの: 日付、時刻、メガネの電池、R1 リングの電池
- 音声: 音量の増幅（なし、2 倍、4 倍、8 倍）、声を拾う感度（標準、高い、とても高い）。声を拾う感度は次にアプリを起動したときから効く。

スマートフォンに保存するのは、これらの設定だけである。

## ビルドとインストール

リポジトリには `app.json` を含めず、ひな形の `app.example.json` を置いている。ビルドする前に `app.example.json` を `app.json` に写し、`package_id` を自分のアプリの識別子に書き換える。`app.json` がないとビルドできない。

```sh
cp app.example.json app.json   # package_id を書き換える
npm install
npm run fetch-model   # 日本語 Tiny Streaming のモデルを public/models に置く
npm run build
npx evenhub pack app.json dist -o offline-talk-assist.ehpk
```

- モデルは `download.moonshine.ai` から取得し、アプリと同じオリジンから読む。実行時に Moonshine の CDN には接続しない。
- `npm run build:debug` はデバッグ用のビルドで、メガネにバージョン番号を出し、聞き取った内容と動作のログをスマートフォンの画面と console に出す。`npm run dev` の開発サーバーも同じ扱いである。
- 開発中は `npm run dev`（ポート 5174）で開き、`npm run qr -- "http://<Mac の IP>:5174/"` の QR コードをスマートフォンの Even アプリで読む。スマートフォンと Mac は同じ Wi-Fi に置く。
- 開発サーバーで開いたときは、メガネから届いた音声を Mac の `captures/` に WAV で保存する。リリース用のビルドでは保存しない。
- シミュレーターでは `npm run simulate` で開く。

開発用に、次の URL のパラメーターがある。

- `?feed=<WAV の URL>`: マイクの代わりに、16 kHz、モノラル、16 bit の WAV を流す。
- `?demo=1`、`?demo=2`: 開発サーバーで、決まった文章をリリース用のビルドと同じ形で出す。`1` は「／」でつなぐ形、`2` は発話ごとに改行する形である。
- `?worker=1`: 音声認識を module worker で動かす。実機では動かない。

## Even アプリの WebView と 1 スレッド版の wasm

Even アプリの WebView では `crossOriginIsolated` が false で、Service Worker もないため、SharedArrayBuffer が使えない。npm 版の Moonshine の wasm はスレッド版で、この WebView ではエラーを出さずに読み込みが止まる。

そのため、`vendor/moonshine-wasm/` には Moonshine v0.1.6 のリリースの wasm パッケージを置き、そのうち `moonshine.mjs` と `moonshine.wasm` を 1 スレッド版（SIMD のみ）でビルドし直したものに替えている。ビルドの手順は [BUILD-NOTES.md](BUILD-NOTES.md) にある。

## ライセンス

このアプリは MIT License である（[LICENSE](LICENSE)）。

このリポジトリには次のものを含む。

- `vendor/moonshine-wasm/`: Moonshine（MIT License。`vendor/moonshine-wasm/LICENSE`）。wasm には ONNX Runtime（MIT License。`vendor/moonshine-wasm/LICENSE.onnxruntime`）が静的にリンクされている。ほかに wasm に入るライブラリのライセンスは、Moonshine のリポジトリの `core/third-party/` にある。

ビルドしたアプリには Even Hub SDK（`@evenrealities/even_hub_sdk`）と `@evenrealities/pretext` が含まれる。どちらも MIT License である。

モデル（tiny-streaming-ja）はリポジトリには含めず、`npm run fetch-model` で取得する。Moonshine のストリーミングのモデルは MIT License である。
