// Downloads the Japanese Tiny Streaming model into public/models so the app
// loads it from its own origin and never reaches the Moonshine CDN at run time.
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = 'https://download.moonshine.ai/model/tiny-streaming-ja/quantized_26_08_23/';
// Sizes come from core/moonshine-model-file-metadata.generated.cpp.
const FILES = {
  'adapter.ort': 1318472,
  'cross_kv.ort': 1288120,
  'decoder_kv.ort': 19717336,
  'encoder.ort': 7772792,
  'frontend.model.ort': 27608,
  'frontend.weights.ort': 2093288,
  'streaming_config.json': 509,
  'tokenizer.bin': 101836,
};

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'models', 'tiny-streaming-ja');
await mkdir(out, { recursive: true });

for (const [name, size] of Object.entries(FILES)) {
  const path = join(out, name);
  const have = await stat(path).catch(() => undefined);
  if (have?.size === size) {
    console.log(`skip ${name}`);
    continue;
  }
  const res = await fetch(BASE + name);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== size) throw new Error(`${name}: got ${buf.length} bytes, expected ${size}`);
  await writeFile(path, buf);
  console.log(`${name} ${buf.length}`);
}
