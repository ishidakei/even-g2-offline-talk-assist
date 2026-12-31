import {
  AudioInputSource,
  CreateStartUpPageContainer,
  ImuReportPace,
  OsEventTypeList,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
  type EvenAppBridge,
} from '@evenrealities/even_hub_sdk';
import {
  ModelArch,
  SttWorkerHost,
  Transcriber,
  type Stream,
  type TranscriptEventListener,
  type TranscriptLine,
} from '@moonshine-ai/moonshine-wasm';
import { getTextWidth, measureTextWrap } from '@evenrealities/pretext';
import app from '../app.json';

const CONTAINER_ID = 1;
const CONTAINER_NAME = 'main';
const CLOCK_ID = 2;
const CLOCK_NAME = 'clock';
// Fits the widest clock ("12/28 08:58 100% R:100%" with its gaps) at the
// glasses' font; the release status on the same row is one symbol, so the main
// text is not covered.
const CLOCK_WIDTH = 236;
// Only bounds memory; what fits on the glasses is cut by fitToScreen.
const MAX_LINES = 50;
const SCREEN_WIDTH = 576;
const SCREEN_HEIGHT = 288;
const MAIN_PADDING = 4;
// The firmware's line height, from @evenrealities/pretext.
const LINE_HEIGHT = 27;
const TEXT_WIDTH = SCREEN_WIDTH - 2 * MAIN_PADDING;
// The SDK does not report whether text overflows, so the row count stays a
// setting the user can lower on the phone.
const ROWS_KEY = 'offline-talk-assist:rows';
const DEFAULT_ROWS = Math.floor((SCREEN_HEIGHT - 2 * MAIN_PADDING) / LINE_HEIGHT);
const SEPARATOR = '／';
const BREAK_GAP_KEY = 'offline-talk-assist:break-gap';
const DEFAULT_BREAK_GAP = 1.5;

interface ShownLine {
  text: string;
  /** Seconds from the start of the stream. */
  start: number;
  end: number;
  /** Fixed when the line completes, so changing the setting leaves shown text alone. */
  before?: string;
  /** Date.now() when the line completed; old lines are removed from this. */
  doneAt?: number;
}
const RATE = 16000;
const EXPIRE_KEY = 'offline-talk-assist:expire-min';
const DEFAULT_EXPIRE_MIN = 3;
const EXPIRE_CHOICES = [1, 3, 5];
const TRANSCRIBER = 'ja';
const STREAM = 'glasses';
const MODEL_FILES = [
  'adapter.ort',
  'cross_kv.ort',
  'decoder_kv.ort',
  'encoder.ort',
  'frontend.model.ort',
  'frontend.weights.ort',
  'streaming_config.json',
  'tokenizer.bin',
];

// Debug builds (`vite --mode debug`, and the dev server) show the version on
// the glasses and write the transcript to the phone page and the console.
// Release builds keep heard text on the glasses only.
// Dev server only: ?demo=1 shows a fixed transcript the way a release build
// draws it, for screenshots in the simulator. ?demo=2 shows another one with a
// line break between utterances.
const DEMO_MODE = import.meta.env.DEV ? new URLSearchParams(location.search).get('demo') : null;
const DEMO = DEMO_MODE === '1' || DEMO_MODE === '2';
const DEBUG = (import.meta.env.DEV && !DEMO) || import.meta.env.MODE === 'debug';

const log = (...args: unknown[]) => {
  // warn, not log: Vite forwards only warn/error to the dev server terminal, the
  // one place a phone's output can be read.
  console.warn('[offline-talk-assist]', ...args);
  if (!DEBUG) return;
  const el = document.getElementById('log');
  if (el) el.textContent = `${args.map(String).join(' ')}\n${el.textContent ?? ''}`.slice(0, 4000);
};

/** Shows on the phone page exactly what was last sent to the glasses. */
function mirror(id: string, text: string) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

/** Copies the shown transcript without the status row. */
function setupCopy() {
  const button = document.getElementById('copy');
  const result = document.getElementById('copy-result');
  const text = document.getElementById('mirror-text');
  if (!button || !result || !text) return;
  button.addEventListener('click', async () => {
    const body = (text.textContent ?? '').split('\n').slice(1).join('\n');
    try {
      await navigator.clipboard.writeText(body);
      result.textContent = 'コピーしました';
    } catch {
      // The webview may refuse the clipboard API; leave the text selected so
      // the system menu can copy it.
      const range = document.createRange();
      range.selectNodeContents(text);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      result.textContent = '選択しました。長押しのメニューからコピーしてください';
    }
  });
}

const LISTENING = '◎';
/** Shown instead of LISTENING while heard speech is not fully transcribed yet. */
const TRANSCRIBING = '●';
/** True from a line's start until it completes. */
let inUtterance = false;

function header(s: string): string {
  if (DEBUG) return `[v${app.version} ${s}]`;
  return s === LISTENING && (inUtterance || partialLine) ? TRANSCRIBING : s;
}

let bridge: EvenAppBridge;
let status = '起動中';
let lines: ShownLine[] = [];
let partialLine: ShownLine | undefined;
let micOn = false;
let ready = false;
function parseGap(value: string | null): number {
  const n = Number(value);
  return value !== null && !Number.isNaN(n) && n >= 0 ? n : DEFAULT_BREAK_GAP;
}

/** Silence of at least this many seconds between utterances starts a new line. */
let breakGap = parseGap(localStorage.getItem(BREAK_GAP_KEY));

/**
 * The selects are right-aligned with direction: rtl, which on iOS shows "3 分"
 * as "分 3". A leading LRM makes the label one left-to-right run.
 */
function keepOptionLabelsLeftToRight() {
  for (const option of document.querySelectorAll<HTMLOptionElement>('.row select option')) {
    option.text = `\u200E${option.text}`;
  }
}

function setupBreakSetting() {
  const select = document.getElementById('break-gap') as HTMLSelectElement | null;
  if (!select) return;
  select.value = String(breakGap);
  select.addEventListener('change', () => {
    breakGap = parseGap(select.value);
    localStorage.setItem(BREAK_GAP_KEY, String(breakGap));
    render();
  });
}

/** A select whose value is kept in localStorage; falls back when the stored value is not an option. */
function storedChoice(key: string, choices: string[], fallback: string): string {
  const v = localStorage.getItem(key);
  return v !== null && choices.includes(v) ? v : fallback;
}

function bindChoice(id: string, key: string, get: () => string, set: (v: string) => void) {
  const select = document.getElementById(id) as HTMLSelectElement | null;
  if (!select) return;
  select.value = get();
  select.addEventListener('change', () => {
    set(select.value);
    localStorage.setItem(key, select.value);
  });
}

const GAIN_KEY = 'offline-talk-assist:gain';
const VAD_KEY = 'offline-talk-assist:vad';
let gain = Number(storedChoice(GAIN_KEY, ['1', '2', '4', '8'], '1'));
// Moonshine's VAD speech probability; lower picks up fainter voices.
const vadThreshold = storedChoice(VAD_KEY, ['0.5', '0.35', '0.2'], '0.5');

function setupAudioSettings() {
  bindChoice('gain', GAIN_KEY, () => String(gain), (v) => (gain = Number(v)));
  // The VAD threshold is fixed when the model loads, so it applies from the next start.
  bindChoice('vad', VAD_KEY, () => vadThreshold, () => {});
}

let levelPeak = 0;
/** Shows the input level after gain, so whether another speaker reaches the app can be seen. */
function showLevel() {
  const el = document.getElementById('level');
  if (el) el.textContent = levelPeak > 0 ? `${(20 * Math.log10(levelPeak)).toFixed(0)} dB` : '-';
  levelPeak = 0;
}

let expireMin = (() => {
  const n = Number(localStorage.getItem(EXPIRE_KEY));
  return EXPIRE_CHOICES.includes(n) ? n : DEFAULT_EXPIRE_MIN;
})();

function setupExpireSetting() {
  const select = document.getElementById('expire') as HTMLSelectElement | null;
  if (!select) return;
  select.value = String(expireMin);
  select.addEventListener('change', () => {
    const n = Number(select.value);
    if (!EXPIRE_CHOICES.includes(n)) return;
    expireMin = n;
    localStorage.setItem(EXPIRE_KEY, String(n));
    dropExpired();
  });
}

/** Removes lines that completed more than expireMin minutes ago. */
function dropExpired() {
  const limit = Date.now() - expireMin * 60_000;
  const kept = lines.filter((l) => (l.doneAt ?? 0) >= limit);
  if (kept.length === lines.length) return;
  lines = kept;
  render();
}

function storedInt(key: string, fallback: number, min: number, max: number): number {
  const n = Number(localStorage.getItem(key));
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

let screenRows = storedInt(ROWS_KEY, DEFAULT_ROWS, 2, 30);

function setupScreenSetting() {
  const bind = (id: string, key: string, get: () => number, set: (n: number) => void, min: number, max: number) => {
    const input = document.getElementById(id) as HTMLInputElement | null;
    if (!input) return;
    input.value = String(get());
    input.addEventListener('change', () => {
      const n = Math.round(Number(input.value));
      if (!(n >= min && n <= max)) {
        input.value = String(get());
        return;
      }
      set(n);
      localStorage.setItem(key, String(n));
      render();
    });
  };
  bind('rows', ROWS_KEY, () => screenRows, (n) => (screenRows = n), 2, 30);
}

/** Rows the glasses wrap one paragraph to, measured with the firmware's font metrics. */
function rowCount(text: string): number {
  return text === '' ? 1 : measureTextWrap(text, TEXT_WIDTH).lineCount;
}

/** The longest tail of text that wraps to at most rows rows. */
function tailFitting(text: string, rows: number): string {
  const chars = [...text];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rowCount(chars.slice(mid).join('')) <= rows) hi = mid;
    else lo = mid + 1;
  }
  return chars.slice(lo).join('');
}

/**
 * Keeps the status and as many of the newest rows as fit, dropping older ones.
 * A cut paragraph keeps its tail and is measured again as sent, because the
 * glasses wrap the tail on their own and its rows need not match the rows it
 * had inside the whole paragraph.
 */
function fitToScreen(header: string, body: string): string {
  let left = Math.max(0, screenRows - rowCount(header));
  const paragraphs = body.split('\n');
  const kept: string[] = [];
  for (let i = paragraphs.length - 1; i >= 0 && left > 0; i--) {
    const rows = rowCount(paragraphs[i]);
    kept.unshift(rows <= left ? paragraphs[i] : tailFitting(paragraphs[i], left));
    left -= rows;
  }
  return [header, ...kept].join('\n');
}

// On noise the model can loop on one short unit ("フェイスフェイス…"). Real speech
// rarely repeats a unit this many times in a row, so a run like that is cut
// down. A short unit is kept long enough to still read as said (ははは, not は).
const REPEAT_UNIT_MAX = 10;
const REPEAT_MIN = 4;
const REPEAT_KEEP_CHARS = 3;
const REPEAT_RUN = new RegExp(`(.{1,${REPEAT_UNIT_MAX}}?)\\1{${REPEAT_MIN - 1},}`, 'gu');

function dropRepeats(text: string): string {
  return text
    .replace(REPEAT_RUN, (_run, unit: string) => unit.repeat(Math.ceil(REPEAT_KEEP_CHARS / [...unit].length)))
    .trim();
}

function toShown(line: TranscriptLine): ShownLine {
  return { text: dropRepeats(line.text), start: line.startTime, end: line.startTime + line.duration };
}

function breakBetween(prev: ShownLine, next: ShownLine): string {
  if (breakGap === Infinity) return SEPARATOR;
  const gap = next.start - prev.end;
  // A negative gap means the stream restarted its clock (mic off and on), or
  // the next line overlaps the previous one.
  return gap < 0 || gap >= breakGap ? '\n' : SEPARATOR;
}

function joinLines(shown: ShownLine[]): string {
  let out = '';
  for (let i = 0; i < shown.length; i++) {
    if (i > 0) out += shown[i].before ?? breakBetween(shown[i - 1], shown[i]);
    out += shown[i].text;
  }
  return out;
}

// Like the glasses' own dashboard, the display goes blank when nothing new is
// heard for a while and comes back for the same time when the head tilts.
const HIDE_KEY = 'offline-talk-assist:hide-after';
const HIDE_CHOICES = ['10', '20', '30', '60', '120', 'Infinity'];
let hideAfterSec = Number(storedChoice(HIDE_KEY, HIDE_CHOICES, '30'));
let shownUntil = Infinity;
let hidden = false;
/** Tilt away from the recent pose that brings the display back. */
const WAKE_TILT_DEG = 20;
// The reference pose follows the head over a few seconds, so a display that
// went blank while the head was already up comes back after the head is
// lowered and raised again, while a slow drift never wakes it.
const IMU_FOLLOW_SEC = 3;
let imuOn = false;
let imuBaseline: number[] | undefined;
let imuLastAt = 0;

function keepShown() {
  shownUntil = Date.now() + hideAfterSec * 1000;
  if (!hidden) return;
  hidden = false;
  void setImu(false);
  clockShown = undefined;
  updateClock();
  render();
}

function hideIfIdle() {
  if (hidden || !ready || inUtterance || Date.now() < shownUntil) return;
  hidden = true;
  void setImu(true);
  clockShown = undefined;
  updateClock();
  render();
}

function setupHideSetting() {
  bindChoice('hide-after', HIDE_KEY, () => String(hideAfterSec), (v) => {
    hideAfterSec = Number(v);
    keepShown();
  });
}

// IMU reports are only needed while blank, so they are off the rest of the time
// to spare the BLE link.
async function setImu(on: boolean) {
  if (on === imuOn) return;
  imuOn = on;
  imuBaseline = undefined;
  try {
    const ok = await bridge.imuControl(on, ImuReportPace.P100);
    log(`imuControl(${on}) -> ${ok}`);
  } catch (e) {
    log('imuControl', String(e));
  }
}

function angleDeg(a: number[], b: number[]): number {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const len = Math.hypot(...a) * Math.hypot(...b);
  return len ? (Math.acos(Math.max(-1, Math.min(1, dot / len))) * 180) / Math.PI : 0;
}

// The SDK does not document the IMU axes or units. Treating the report as a
// gravity vector, a quick tilt in any direction wakes the display.
function onImu(x: number, y: number, z: number) {
  if (!hidden) return;
  const v = [x, y, z];
  const now = performance.now();
  if (!imuBaseline) {
    imuBaseline = v;
    imuLastAt = now;
    return;
  }
  const tilt = angleDeg(imuBaseline, v);
  if (DEBUG) log(`imu ${x.toFixed(2)} ${y.toFixed(2)} ${z.toFixed(2)} tilt ${tilt.toFixed(0)}°`);
  if (tilt >= WAKE_TILT_DEG) {
    keepShown();
    return;
  }
  const k = 1 - Math.exp(-(now - imuLastAt) / 1000 / IMU_FOLLOW_SEC);
  imuLastAt = now;
  imuBaseline = imuBaseline.map((b, i) => b + (v[i] - b) * k);
}

// A blank rather than empty string: an empty upgrade may be ignored by the glasses.
const BLANK = ' ';

let renderTimer: ReturnType<typeof setTimeout> | undefined;
function render() {
  if (renderTimer) return;
  // Coalesce bursts of updates; each upgrade is a BLE round trip.
  renderTimer = setTimeout(async () => {
    renderTimer = undefined;
    const shown = partialLine ? [...lines, { ...partialLine, text: `${partialLine.text}…` }] : lines;
    const content = fitToScreen(header(status), joinLines(shown));
    // The phone keeps the text while the glasses are blank, so it can still be copied.
    mirror('mirror-text', content);
    await bridge.textContainerUpgrade(
      new TextContainerUpgrade({ containerID: CONTAINER_ID, containerName: CONTAINER_NAME, content: hidden ? BLANK : content }),
    );
  }, 120);
}

/** Glasses battery in percent; undefined until the app reports it. */
let glassesBattery: number | undefined;
/** Status pushes also come for the ring, so only this serial is taken. */
let glassesSn: string | undefined;
let glassesWorn: boolean | undefined;
/** R1 ring battery in percent; undefined while no ring is connected. */
let ringBattery: number | undefined;

function setGlassesBattery(level: number | undefined) {
  if (level === undefined || !Number.isFinite(level)) return;
  glassesBattery = Math.round(level);
  updateClock();
}

async function watchGlassesBattery() {
  bridge.onDeviceStatusChanged((s) => {
    if (!glassesSn) return;
    if (s.sn === glassesSn) {
      // Putting the glasses back on brings a blank display back.
      if (s.isWearing && !glassesWorn) keepShown();
      if (s.isWearing !== undefined) glassesWorn = s.isWearing;
      setGlassesBattery(s.batteryLevel);
      return;
    }
    // A status has no model field; the ring is the only other device that reports.
    const level = s.batteryLevel;
    const next = s.isDisconnected() || level === undefined || !Number.isFinite(level) ? undefined : Math.round(level);
    if (DEBUG) log(`ring ${s.connectType} ${level ?? '-'}%`);
    if (next === ringBattery) return;
    ringBattery = next;
    updateClock();
  });
  try {
    const info = await bridge.getDeviceInfo();
    if (info?.isGlasses()) {
      glassesSn = info.sn;
      setGlassesBattery(info.status.batteryLevel);
    }
  } catch (e) {
    log('getDeviceInfo', String(e));
  }
}

// The text container has no alignment option, so the clock is right-aligned by
// padding on the left. The font has no thin space, and every
// missing glyph is drawn as a 4 px blank; that blank is the fine step of the
// padding and, doubled, a gap about 1.5 times a normal space.
const NARROW = ' ';
const CLOCK_GAP = NARROW + NARROW;

// In the simulator one pixel of slack still wrapped the widest clock onto a
// second row; three did not.
const CLOCK_SLACK = 3;

/** Pads s on the left to the widest string that still fits on one clock row. */
function rightAligned(s: string): string {
  const room = CLOCK_WIDTH - CLOCK_SLACK;
  let best = s;
  let bestWidth = getTextWidth(s);
  if (bestWidth > room) return s;
  for (let spaces = 0; getTextWidth(' '.repeat(spaces) + s) <= room; spaces++) {
    for (let narrows = 0; ; narrows++) {
      const padded = ' '.repeat(spaces) + NARROW.repeat(narrows) + s;
      const width = getTextWidth(padded);
      if (width > room) break;
      if (width > bestWidth) {
        best = padded;
        bestWidth = width;
      }
    }
  }
  return best;
}

const CLOCK_ITEMS_KEY = 'offline-talk-assist:clock-items';
type ClockItem = 'date' | 'time' | 'glasses' | 'ring';
const DEFAULT_CLOCK_ITEMS: Record<ClockItem, boolean> = { date: true, time: true, glasses: true, ring: false };
const clockItems: Record<ClockItem, boolean> = (() => {
  const items = { ...DEFAULT_CLOCK_ITEMS };
  try {
    const stored = JSON.parse(localStorage.getItem(CLOCK_ITEMS_KEY) ?? '{}');
    for (const k of Object.keys(items) as ClockItem[]) if (typeof stored[k] === 'boolean') items[k] = stored[k];
  } catch {
    // A broken stored value falls back to the defaults.
  }
  return items;
})();

function setupClockItems() {
  for (const k of Object.keys(clockItems) as ClockItem[]) {
    const box = document.getElementById(`clock-${k}`) as HTMLInputElement | null;
    if (!box) continue;
    box.checked = clockItems[k];
    box.addEventListener('change', () => {
      clockItems[k] = box.checked;
      localStorage.setItem(CLOCK_ITEMS_KEY, JSON.stringify(clockItems));
      updateClock();
    });
  }
}

function clockString(): string {
  const now = new Date();
  const date = `${now.getMonth() + 1}/${now.getDate()}`;
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const parts: string[] = [];
  if (clockItems.date) parts.push(date);
  if (clockItems.time) parts.push(time);
  if (clockItems.glasses && glassesBattery !== undefined) parts.push(`${glassesBattery}%`);
  if (clockItems.ring && ringBattery !== undefined) parts.push(`R:${ringBattery}%`);
  if (!parts.length) return NO_CLOCK;
  return rightAligned(parts.join(CLOCK_GAP));
}

const NO_CLOCK = BLANK;
let clockShown: string | undefined = NO_CLOCK;

/** Shows the time once the model is ready; nothing while loading or blank. */
function updateClock() {
  const text = ready ? clockString() : NO_CLOCK;
  const want = hidden ? NO_CLOCK : text;
  mirror('mirror-clock', text);
  if (want === clockShown) return;
  clockShown = want;
  void bridge.textContainerUpgrade(
    new TextContainerUpgrade({ containerID: CLOCK_ID, containerName: CLOCK_NAME, content: want }),
  );
}

function startClock() {
  const tick = () => {
    updateClock();
    // Wake just after the next minute boundary instead of polling every second.
    setTimeout(tick, 60_000 - (Date.now() % 60_000) + 200);
  };
  tick();
}

/** Release builds show progress only as 準備中; `keep` passes errors and idle states through. */
function setStatus(s: string, keep = false) {
  status = DEBUG || keep ? s : '準備中';
  render();
}

function idleStatus() {
  if (!ready) return;
  // A line cut off by stopping the mic never completes.
  if (!micOn) inUtterance = false;
  updateClock();
  if (DEBUG) setStatus(micOn ? '聞いています(タップで停止)' : '停止中(タップで開始)');
  else setStatus(micOn ? LISTENING : '停止中 タップで再開', true);
}

const listener: TranscriptEventListener = {
  onLineStarted: () => {
    inUtterance = true;
    keepShown();
    render();
  },
  onLineTextChanged: ({ line }) => {
    const shown = toShown(line);
    partialLine = shown.text ? shown : undefined;
    keepShown();
    render();
  },
  onLineCompleted: ({ line }) => {
    logLine(line);
    partialLine = undefined;
    inUtterance = false;
    keepShown();
    const shown = toShown(line);
    if (shown.text) {
      const prev = lines.at(-1);
      if (prev) {
        shown.before = breakBetween(prev, shown);
        if (DEBUG) log(`gap ${(shown.start - prev.end).toFixed(2)} s -> ${shown.before === '\n' ? '改行' : SEPARATOR}`);
      }
      shown.doneAt = Date.now();
      lines.push(shown);
      if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES);
    }
    render();
  },
  onError: ({ error }) => {
    log('error', error.message);
    setStatus(`エラー: ${error.message.slice(0, 60)}`, true);
  },
};

interface Engine {
  load(files: Record<string, string>, options: Record<string, string>): Promise<void>;
  addAudio(samples: Float32Array): void;
  /** Completes the open line and starts a new one. */
  flush(): Promise<void>;
  queuedSeconds(): number;
}

function workerEngine(): Engine {
  const host = new SttWorkerHost();
  host.onProgress = (_id, loaded, total) => {
    if (total) setStatus(`モデル読み込み ${Math.floor((loaded / total) * 100)}%`);
  };
  host.onPass = (_id, ms) => {
    if (ms > 50) log(`pass ${ms.toFixed(0)} ms`);
  };
  host.setListener(STREAM, listener);
  return {
    async load(files, options) {
      setStatus(`モデル読み込み開始 COI=${self.crossOriginIsolated}`);
      await host.loadTranscriber({ transcriberId: TRANSCRIBER, modelArch: ModelArch.TinyStreaming, options, source: { kind: 'urls', files } });
      setStatus('ストリーム作成中');
      await host.createStream(TRANSCRIBER, STREAM);
      await host.start(STREAM);
    },
    addAudio: (samples) => host.addAudio(STREAM, samples, RATE),
    async flush() {
      // stop() runs a final pass, which completes the open line.
      await host.stop(STREAM);
      await host.start(STREAM);
    },
    queuedSeconds: () => host.queuedSeconds(STREAM),
  };
}

// Runs the engine on the page's own thread. A pass blocks the page while it
// runs; glasses audio events queue up meanwhile.
function mainThreadEngine(): Engine {
  let stream: Stream | undefined;
  let passTimer: ReturnType<typeof setTimeout> | undefined;
  return {
    async load(files, options) {
      setStatus('モデル読み込み開始 (ページ)');
      const t = await Transcriber.loadFromUrls(files, {
        modelArch: ModelArch.TinyStreaming,
        options,
        onProgress: (loaded, total) => {
          if (total) setStatus(`モデル読み込み ${Math.floor((loaded / total) * 100)}%`);
        },
      });
      stream = t.createStream();
      stream.addListener(listener);
      stream.start();
    },
    addAudio(samples) {
      stream?.addAudio(samples, RATE);
      if (passTimer) return;
      passTimer = setTimeout(() => {
        passTimer = undefined;
        const t0 = performance.now();
        stream?.transcribe();
        const ms = performance.now() - t0;
        if (ms > 50) log(`pass ${ms.toFixed(0)} ms`);
      }, 0);
    },
    async flush() {
      stream?.stop();
      stream?.start();
    },
    queuedSeconds: () => 0,
  };
}

// ?threads=N overrides what the wasm runtime sizes its thread pool and ONNX
// Runtime's intra-op threads from. Only reaches the main-thread engine.
const threadsParam = new URLSearchParams(location.search).get('threads');
if (threadsParam) {
  const n = Number(threadsParam);
  Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => n });
}

// The worker is opt-in (?worker=1): Vite copies stt-worker.js as a bare asset
// without the modules it imports, and on the device the broken worker hangs
// instead of raising an error.
const engine = new URLSearchParams(location.search).get('worker') === '1' ? workerEngine() : mainThreadEngine();

function logLine(line: TranscriptLine) {
  if (!DEBUG) return;
  log(`line ${line.startTime.toFixed(2)}+${line.duration.toFixed(2)} s, latency ${line.lastTranscriptionLatencyMs} ms: ${line.text}`);
}

/** pcm: s16le bytes. */
function toFloat(pcm: Uint8Array): Float32Array {
  const n = pcm.length >> 1;
  const view = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

// Dev server only: sends the PCM exactly as the Even app delivered it (before
// gain) to the Mac, to hear whether other speakers' voices arrive intact.
const CAPTURE = import.meta.env.DEV;
const captureId = new Date().toISOString().replace(/[:.]/g, '-');
let captureChunks: Uint8Array[] = [];
let captureRoles: string[] = [];
let captureSamples = 0;
function capture(pcm: Uint8Array, role: string) {
  captureRoles.push(`${(captureSamples / RATE).toFixed(2)} ${role}`);
  captureSamples += pcm.length >> 1;
  captureChunks.push(pcm.slice());
}
async function flushCapture() {
  if (!captureChunks.length) return;
  const body = new Blob(captureChunks as BlobPart[]);
  const roles = captureRoles.join('\n') + '\n';
  captureChunks = [];
  captureRoles = [];
  try {
    await fetch(`/__capture?id=${captureId}`, { method: 'POST', body });
    await fetch(`/__capture?id=${captureId}&roles=1`, { method: 'POST', body: roles });
  } catch (e) {
    log(`capture failed: ${e}`);
  }
}
if (CAPTURE) setInterval(() => void flushCapture(), 3000);

let pushed = 0;
const roleCounts = new Map<string, number>();
function pushPcm(pcm: Uint8Array) {
  if (!ready) return;
  pushed += pcm.length >> 1;
  const samples = toFloat(pcm);
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] * gain));
    samples[i] = s;
    peak = Math.max(peak, Math.abs(s));
  }
  levelPeak = Math.max(levelPeak, peak);
  engine.addAudio(samples);
}

// The page reports how far the worker lags behind, so a stalled worker shows up
// as a growing queue while the page itself keeps ticking.
setInterval(() => {
  if (ready && DEBUG && roleCounts.size) {
    // Which speaker the Even app thinks each frame is, and the glasses' direction tag.
    log(`roles ${[...roleCounts].map(([k, n]) => `${k}:${n}`).join(' ')}`);
    roleCounts.clear();
  }
  if (ready && DEBUG) log(`tick pushed ${(pushed / RATE).toFixed(1)} s, queued ${engine.queuedSeconds().toFixed(1)} s, partial "${partialLine?.text ?? ''}"`);
}, 2000);

async function loadModel() {
  const base = new URL('./models/tiny-streaming-ja/', location.href);
  const files = Object.fromEntries(MODEL_FILES.map((f) => [f, new URL(f, base).href]));
  const t0 = performance.now();
  // Non-Latin scripts emit more tokens per second than the repetition guard
  // expects, so the default threshold cuts valid Japanese lines short.
  await engine.load(files, { max_tokens_per_second: '13.0', return_audio_data: 'false', vad_threshold: vadThreshold });
  ready = true;
  log(`ready in ${(performance.now() - t0).toFixed(0)} ms, hardwareConcurrency=${navigator.hardwareConcurrency}`);
}

// Development aid: ?feed=<wav url> streams a 16 kHz mono s16le WAV into the
// same path as glasses audio, in 100 ms events like the device sends.
async function feedWav(url: string) {
  const buf = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const view = new DataView(buf.buffer);
  let p = 12;
  while (p + 8 <= buf.length) {
    const id = String.fromCharCode(...buf.subarray(p, p + 4));
    const size = view.getUint32(p + 4, true);
    if (id === 'data') {
      const pcm = buf.subarray(p + 8, p + 8 + size);
      log(`feeding ${url}: ${(pcm.length / 32000).toFixed(2)} s`);
      // Trailing silence lets the VAD close the line.
      const padded = new Uint8Array(pcm.length + 32000);
      padded.set(pcm);
      for (let off = 0; off < padded.length; off += 3200) {
        pushPcm(padded.subarray(off, off + 3200));
        await new Promise((r) => setTimeout(r, 100));
      }
      log('feed done');
      return;
    }
    p += 8 + size + (size & 1);
  }
  log(`feed: no data chunk in ${url}`);
}

async function setMic(on: boolean) {
  const ok = await bridge.audioControl(on, AudioInputSource.Glasses);
  micOn = on && ok;
  log(`audioControl(${on}) -> ${ok}`);
  if (!on) await engine.flush();
  idleStatus();
}

const DEMO_LINES = [
  'こんにちは、お待たせしました',
  'いえ、私も今着いたところです',
  'このあたりは平日でも人が多いですね',
  '駅前の通りなのでお昼どきはいつもこんな感じです',
  'ところで来週の打ち合わせの資料はもうできましたか',
  'だいたいできていて、あとはグラフを入れるだけです',
  'じゃあ金曜日までに一度見せてもらえますか',
  'わかりました、木曜日の夕方には送ります',
  'ありがとうございます、助かります',
  'それと会議室の予約もお願いしてもいいですか',
  'はい、午後の2時からで取っておきますね',
  '人数は全部で6人くらいになると思うので',
];

const DEMO_LINES_WITH_BREAKS = [
  'お疲れさまです、今から戻りですか',
  'はい、さっきの打ち合わせが早めに終わったので',
  '先方の反応はどうでしたか',
  'おおむね好評でした、細かい修正がいくつかあります',
  'よかったです、修正は今週中にできそうですか',
  '金曜日の午前中には出せると思います',
  'では、そのあとで一緒に確認しましょう',
  'わかりました、時間はあとで連絡します',
];

function showDemo() {
  const withBreaks = DEMO_MODE === '2';
  const demoLines = withBreaks ? DEMO_LINES_WITH_BREAKS : DEMO_LINES;
  // Each utterance ends 1 s before the next starts, so a 1 s gap breaks the line.
  breakGap = withBreaks ? 1 : Infinity;
  hideAfterSec = Infinity;
  glassesBattery ??= 85;
  const done = demoLines.slice(0, -1);
  const before = withBreaks ? '\n' : SEPARATOR;
  lines = done.map((text, i) => ({ text, start: i * 3, end: i * 3 + 2, before, doneAt: Infinity }));
  partialLine = { text: demoLines.at(-1) ?? '', start: done.length * 3, end: done.length * 3 + 2 };
  ready = true;
  micOn = true;
  keepShown();
  idleStatus();
}

// An absent eventType means CLICK, but only when the envelope itself exists;
// otherwise every audio frame would look like a tap.
function eventTypeOf(envelope: { eventType?: OsEventTypeList } | undefined): OsEventTypeList | undefined {
  if (!envelope) return undefined;
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT;
}

async function main() {
  log(`crossOriginIsolated=${self.crossOriginIsolated}, SharedArrayBuffer=${typeof SharedArrayBuffer}`);
  bridge = await waitForEvenAppBridge();
  keepOptionLabelsLeftToRight();
  setupBreakSetting();
  setupExpireSetting();
  setupHideSetting();
  setupClockItems();
  setInterval(hideIfIdle, 1_000);
  setupAudioSettings();
  setInterval(showLevel, 500);
  setInterval(dropExpired, 5_000);
  setupScreenSetting();
  setupCopy();
  if (DEBUG) document.getElementById('debug')?.removeAttribute('hidden');
  const mainText = new TextContainerProperty({
    xPosition: 0,
    yPosition: 0,
    width: SCREEN_WIDTH,
    height: SCREEN_HEIGHT,
    containerID: CONTAINER_ID,
    containerName: CONTAINER_NAME,
    content: DEBUG ? header('起動中') : '準備中',
    isEventCapture: 1,
    paddingLength: MAIN_PADDING,
  });
  const clockText = new TextContainerProperty({
    xPosition: 576 - CLOCK_WIDTH,
    yPosition: 0,
    width: CLOCK_WIDTH,
    height: 40,
    containerID: CLOCK_ID,
    containerName: CLOCK_NAME,
    content: NO_CLOCK,
    isEventCapture: 0,
    // No padding, so the right-aligned clock ends at the screen edge.
    paddingLength: 0,
  });
  const result = await bridge.createStartUpPageContainer(
    new CreateStartUpPageContainer({ containerTotalNum: 2, textObject: [mainText, clockText] }),
  );
  log('createStartUpPageContainer', result);
  if (result !== StartUpPageCreateResult.success) {
    // After a page reload the startup page already exists and create reports
    // invalid, so the page has to be rebuilt instead.
    const rebuilt = await bridge.rebuildPageContainer(
      new RebuildPageContainer({ containerTotalNum: 2, textObject: [mainText, clockText] }),
    );
    log('rebuildPageContainer', rebuilt);
    if (!rebuilt) return;
  }
  startClock();
  void watchGlassesBattery();
  // An installed .ehpk sends its console nowhere, so the glasses are the only
  // place this can be read.
  const env = `COI=${self.crossOriginIsolated} SC=${self.isSecureContext} SW=${'serviceWorker' in navigator}`;
  setStatus(`起動中 ${env}`);
  if (DEMO) {
    showDemo();
    return;
  }

  bridge.onEvenHubEvent((event) => {
    if (event.audioEvent) {
      if (DEBUG) {
        const key = `${event.audioEvent.source}:${event.audioEvent.speakerRole}/${event.audioEvent.direction ?? '-'}`;
        roleCounts.set(key, (roleCounts.get(key) ?? 0) + 1);
        if (CAPTURE && ready) capture(event.audioEvent.audioPcm, key);
      }
      pushPcm(event.audioEvent.audioPcm);
      return;
    }
    const type = eventTypeOf(event.sysEvent) ?? eventTypeOf(event.textEvent);
    if (type === OsEventTypeList.IMU_DATA_REPORT) {
      const d = event.sysEvent?.imuData;
      if (d) onImu(d.x ?? 0, d.y ?? 0, d.z ?? 0);
    } else if (type === OsEventTypeList.CLICK_EVENT) {
      // A tap on a blank display only brings it back, so listening is not stopped unseen.
      const wasHidden = hidden;
      keepShown();
      if (!wasHidden && ready) void setMic(!micOn);
    } else if (type === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      void bridge.shutDownPageContainer(1);
    } else if (type === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
      keepShown();
      // Capture may have been dropped while in the background.
      if (micOn) void setMic(true);
    }
  });

  try {
    await loadModel();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log('load failed', message);
    setStatus(`読み込み失敗: ${message.slice(0, 60)}`, true);
    return;
  }
  keepShown();
  idleStatus();
  // With a feed the mic stays closed, so the run needs no audio device.
  const feed = new URLSearchParams(location.search).get('feed');
  if (feed) void feedWav(new URL(feed, location.href).href);
  else void setMic(true);
}

main().catch((err) => log('fatal', err));
