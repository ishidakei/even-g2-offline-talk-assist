import { defineConfig, type Plugin } from 'vite';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CAPTURE_DIR = join(import.meta.dirname, 'captures');
const RATE = 16000;

function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

// Dev server only: receives the PCM the phone forwards and keeps it on the Mac
// as captures/<id>.wav, with the speaker role of each frame in <id>.roles.txt.
function capturePlugin(): Plugin {
  return {
    name: 'pcm-capture',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__capture', (req, res) => {
        const url = new URL(req.url ?? '', 'http://x');
        const id = (url.searchParams.get('id') ?? 'unknown').replace(/[^\w-]/g, '');
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          mkdirSync(CAPTURE_DIR, { recursive: true });
          const body = Buffer.concat(chunks);
          if (url.searchParams.has('roles')) {
            appendFileSync(join(CAPTURE_DIR, `${id}.roles.txt`), body);
          } else {
            const wav = join(CAPTURE_DIR, `${id}.wav`);
            let data = Buffer.alloc(0);
            try {
              data = readFileSync(wav).subarray(44);
            } catch {}
            data = Buffer.concat([data, body]);
            writeFileSync(wav, Buffer.concat([wavHeader(data.length), data]));
          }
          res.statusCode = 204;
          res.end();
        });
      });
    },
  };
}

// No COOP/COEP headers: the Even app webview is never cross-origin isolated, so
// the dev server stays non-isolated too and the single-thread wasm is what runs.
export default defineConfig({
  base: './',
  plugins: [capturePlugin()],
  server: { host: true, port: 5174 },
  build: { target: 'esnext' },
  worker: { format: 'es' },
  // Pre-bundling would move moonshine-wasm away from the moonshine.mjs,
  // moonshine.wasm and stt-worker.js it locates through import.meta.url.
  optimizeDeps: { exclude: ['@moonshine-ai/moonshine-wasm'] },
});
