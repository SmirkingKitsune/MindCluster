// Audio helpers for the Audio studio: a waveform's shape, WAV encoding for
// recordings, time displays, and decoding. Decoding needs the browser; the rest runs anywhere.

// A clip's shape, as audio editors draw it: in each of `count` equal stretches,
// the loudest sample (peak) and the average loudness (RMS), scaled so the
// loudest peak is 1. Silence keeps a hairline, so the shape still shows the
// clip's length.
export type Envelope = { peak: number[]; rms: number[] };
const FLOOR = 0.015;

export function envelope(samples: Float32Array, count: number): Envelope {
  const peak = new Array<number>(count).fill(0);
  const rms = new Array<number>(count).fill(0);
  const step = samples.length / count;
  for (let i = 0; i < count && samples.length; i++) {
    const from = Math.floor(i * step);
    const end = Math.max(
      from + 1,
      Math.min(samples.length, Math.ceil((i + 1) * step)),
    );
    let sum = 0;
    for (let j = from; j < end; j++) {
      const v = Math.abs(samples[j]);
      peak[i] = Math.max(peak[i], v);
      sum += v * v;
    }
    rms[i] = Math.sqrt(sum / (end - from));
  }
  const top = Math.max(...peak) || 1;
  const scale = (v: number) => Math.max(FLOOR, Math.min(1, v / top));
  return { peak: peak.map(scale), rms: rms.map(scale) };
}

// The loudest of each run of values, to draw a shape smaller.
export function shrink(values: number[], count: number): number[] {
  if (!values.length) return new Array<number>(count).fill(FLOOR);
  const step = values.length / count;
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor(i * step);
    const end = Math.max(from + 1, Math.ceil((i + 1) * step));
    return Math.max(...values.slice(from, end));
  });
}

// An SVG path for a shape mirrored about the middle of a box `values.length`
// wide and 100 high, one unit per value.
export function area(values: number[]): string {
  if (!values.length) return "";
  const y = (v: number, sign: number) => (50 - sign * v * 48).toFixed(1);
  const top = values.map((v, i) => `L${i + 0.5} ${y(v, 1)}`);
  const bottom = values.map((v, i) => `L${i + 0.5} ${y(v, -1)}`).reverse();
  return `M0 50${top.join("")}L${values.length} 50${bottom.join("")}Z`;
}

// Mono, 16-bit PCM WAV: what speech recognition models read most widely.
export function encodeWav(samples: Float32Array, rate: number): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) =>
    [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // one channel
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); // bytes per second
  view.setUint16(32, 2, true); // bytes per frame
  view.setUint16(34, 16, true); // bits per sample
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, i) => {
    const s = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  });
  return bytes;
}

// Minutes and seconds, as a player shows them.
export function clock(seconds: number) {
  const whole = Math.max(0, Math.round(seconds || 0));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

// Minutes, seconds and tenths, as an editor's time display shows them.
export function timecode(seconds: number) {
  const tenths = Math.max(0, Math.floor((seconds || 0) * 10 + 1e-6));
  const whole = Math.floor(tenths / 10);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}.${tenths % 10}`;
}

// The gap between a ruler's marks: the smallest round step that gives at most
// `marks` of them across `length` seconds.
const STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
export function rulerStep(length: number, marks: number) {
  return STEPS.find((step) => length / step <= marks) ?? 600;
}

type Decoded = { samples: Float32Array; rate: number; duration: number };

// Decodes any format the browser plays, mixed down to one channel at `rate`.
export async function decode(
  bytes: Uint8Array,
  rate: number,
): Promise<Decoded> {
  const audio = await new OfflineAudioContext(1, 1, rate).decodeAudioData(
    bytes.slice().buffer,
  );
  const samples = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const channel = audio.getChannelData(c);
    for (let i = 0; i < channel.length; i++)
      samples[i] += channel[i] / audio.numberOfChannels;
  }
  return { samples, rate, duration: audio.duration };
}
