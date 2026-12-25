// What a model is made of, from what goes in to what comes out, and where each part
// sits in its picture. Pure, so its unit test can load it without a window.
import type { ModelCard } from "./data";

export type Kind = "text" | "sound" | "image" | "search" | "part";
export const KINDS: { id: Kind; label: string }[] = [
  { id: "text", label: "Text" },
  { id: "sound", label: "Speech and sound" },
  { id: "image", label: "Images and video" },
  { id: "search", label: "Search and ranking" },
  { id: "part", label: "Drafts and adapters" },
];
const FAMILY_KIND: Record<string, Kind> = {
  llm: "text",
  vlm: "text",
  "diffusion-language": "text",
  omni: "sound",
  tts: "sound",
  asr: "sound",
  audio: "sound",
  "diffusion-media": "image",
  embedding: "search",
  rerank: "search",
  reward: "search",
  decision: "search",
  draft: "part",
  lora: "part",
};
export const kindOf = (family = "llm"): Kind => FAMILY_KIND[family] ?? "text";

export type Port =
  | "Text"
  | "Image"
  | "Video"
  | "Speech"
  | "Voice"
  | "Lyrics"
  | "Style"
  | "Music"
  | "Text and speech"
  | "Vector"
  | "Query"
  | "Documents"
  | "Score";
// Where a part's file is: on this machine, to download, arriving, being loaded into
// memory, left alone by the runtime, or gone from the library.
export type FileState = "have" | "get" | "part" | "load" | "skip" | "missing";
export const STATE_WORDS: Record<FileState, string> = {
  have: "Downloaded",
  get: "Not downloaded",
  part: "Downloading",
  load: "Loading",
  skip: "Not loaded by SGLang",
  missing: "Missing",
};

/** What the daemon read from a checkpoint. A part without bytes is in the files, but
 * its share of them isn't known before the download. */
export type Layout = {
  parts: { role: string; bytes: number | null; files: number }[];
  measured: boolean;
  unloaded?: { file: string; role: string; bytes: number }[];
};
export type Block = {
  id: string;
  label: string;
  bytes?: number;
  from: Port[];
  // Set on a part with a file of its own.
  state?: FileState;
  got?: number;
  // A place where something can be attached.
  empty?: boolean;
};
export type Shape = {
  kind: Kind;
  // The outline around parts that share a checkpoint. A GGUF model has none.
  frame?: "Checkpoint" | "Repository";
  state: FileState;
  got: number;
  bytes: number;
  inputs: Port[];
  output: Port;
  enc: Block[];
  main: Block;
  dec: Block[];
  // Parts under the main one, in the same files: draft layers, and leftover files.
  strips: Block[];
  // Files that attach to the model: a draft, adapters.
  pair: Block[];
  // For a draft or an adapter, the models that use it.
  hosts?: string[];
};
/** A file of its own beside the model: the tokenizer of a GGUF, a draft, an adapter. */
export type Side = {
  id: "tokenizer" | "draft" | "adapter";
  label: string;
  bytes?: number;
  state: FileState;
  got?: number;
};

// Parts too small to matter to a choice, such as the score head of a reranker.
const TINY = 5e6;
const GGUF_QUALITY = /(IQ\d\w*|Q\d\w*|BF16|F16|F32)(?=\.gguf$|-\d{5}-of-)/i;
/** The quality in a GGUF file's name, such as Q4_K_M. */
export const ggufQuality = (file = "") =>
  file.match(GGUF_QUALITY)?.[1].toUpperCase() ?? "";

const MAIN: Record<string, string> = {
  "diffusion-media": "Image model",
  embedding: "Embedding model",
  rerank: "Ranking model",
  lora: "Adapter",
  draft: "Draft model",
};

export function shapeOf(
  card: Pick<ModelCard, "family" | "repo"> & Partial<ModelCard>,
  {
    layout,
    state = "get",
    got = 0,
    bytes = 0,
    sides = [],
    hosts,
    edit = false,
  }: {
    layout?: Layout;
    state?: FileState;
    got?: number;
    // The model's own files, when the layout doesn't say.
    bytes?: number;
    sides?: Side[];
    hosts?: string[];
    // Offers a place to attach a draft and an adapter.
    edit?: boolean;
  } = {},
): Shape {
  const { family } = card;
  const kind = kindOf(family);
  const gguf = card.quantization === "gguf";
  const found = new Map(
    (layout?.parts ?? [])
      .filter((p) => p.bytes === null || p.bytes >= TINY || p.role === "main")
      .map((p) => [p.role, p]),
  );
  const part = (
    role: string,
    id: string,
    label: string,
    from: Port[] = [],
  ): Block[] => {
    const p = found.get(role);
    return p ? [{ id, label, bytes: p.bytes ?? undefined, from }] : [];
  };
  const video = card.media_kind === "video";
  const music = family === "tts" && /music|song|yue/i.test(card.repo);
  const edits = kind === "image" && /edit|i2v|kontext/i.test(card.repo);
  const pictures: Port[] = ["Image"];

  let inputs: Port[] = ["Text"];
  let output: Port = "Text";
  const enc: Block[] = [];
  const dec: Block[] = [];
  if (kind === "image") {
    inputs = edits ? ["Text", "Image"] : ["Text"];
    output = video ? "Video" : "Image";
    enc.push(...part("text", "text", "Text encoder", inputs));
    enc.push(...part("vision", "vision", "Vision encoder", pictures));
    dec.push(...part("vae", "vae", video ? "Video decoder" : "VAE"));
  } else {
    if (family === "asr") inputs = ["Speech"];
    if (family === "omni") inputs = ["Speech", "Image", "Text"];
    if (family === "audio") inputs = ["Speech"];
    if (family === "tts") inputs = music ? ["Lyrics", "Style"] : ["Text"];
    if (family === "rerank") inputs = ["Query", "Documents"];
    enc.push(...part("hearing", "hearing", "Audio encoder", ["Speech"]));
    enc.push(...part("vision", "vision", "Vision encoder", pictures));
    if (found.has("vision") && !inputs.includes("Image")) inputs.push("Image");
    // A voice model's audio encoder reads the voice it should copy.
    if (family === "tts" && found.has("hearing")) {
      enc[0].from = ["Voice"];
      inputs.push("Voice");
    } else if (found.has("hearing") && !inputs.includes("Speech"))
      inputs.push("Speech");
    const speaks = music ? "Music decoder" : "Audio decoder";
    dec.push(...part("speech", "speech", speaks));
    dec.push(...part("vae", "vae", "Wave decoder"));
    dec.push(...part("codec", "codec", "Codec"));
    dec.push(...part("score", "score", "Score head"));
    if (family === "tts") output = music ? "Music" : "Speech";
    if (family === "audio") output = "Speech";
    if (family === "omni" && (found.has("speech") || found.has("codec")))
      output = "Text and speech";
    if (family === "embedding") output = "Vector";
    if (["rerank", "reward", "decision"].includes(family)) output = "Score";
  }
  for (const side of sides)
    if (side.id === "tokenizer")
      enc.push({ ...side, from: ["Text"] as Port[] });
  const unloaded = layout?.unloaded ?? [];
  const eyes = unloaded.find((f) => f.role === "vision");
  if (eyes) {
    const quality = ggufQuality(eyes.file);
    enc.unshift({
      id: "mmproj",
      label: ("mmproj " + quality).trim(),
      bytes: eyes.bytes,
      from: ["Image"],
      state: "skip",
    });
    if (!inputs.includes("Image")) inputs.push("Image");
  }

  const own = found.get("main");
  const whole =
    (layout?.parts ?? []).reduce((n, p) => n + (p.bytes ?? 0), 0) || bytes;
  const quality = ggufQuality(card.gguf);
  const main: Block = {
    id: "main",
    label: gguf
      ? ("Model " + quality).trim()
      : video
        ? "Video model"
        : (MAIN[family] ?? "Language model"),
    bytes: own ? (own.bytes ?? undefined) : bytes || undefined,
    from: [],
    ...(gguf ? { state, got } : {}),
  };
  const strips = [
    ...part("draft", "mtp", "Draft layers"),
    ...part("other", "other", "Other files"),
  ];
  const pair: Block[] = [];
  if (kind === "text") {
    const drafts = sides.filter((s) => s.id === "draft");
    const adapters = sides.filter((s) => s.id === "adapter");
    pair.push(...drafts.map((s) => ({ ...s, from: [] })));
    if (adapters.length === 1) pair.push({ ...adapters[0], from: [] });
    if (adapters.length > 1) {
      // The one that needs attention speaks for all.
      const order: FileState[] = ["missing", "part", "get", "load", "have"];
      pair.push({
        id: "adapter",
        label: `${adapters.length} adapters`,
        bytes: adapters.reduce((n, a) => n + (a.bytes ?? 0), 0) || undefined,
        from: [],
        state: order.find((s) => adapters.some((a) => a.state === s)),
      });
    }
    if (edit) {
      const place = (id: string, label: string) =>
        pair.push({ id, label, from: [], empty: true });
      if (!drafts.length) place("draft", "Add a draft model");
      if (!adapters.length) place("adapter", "Add an adapter");
      pair.sort((a, b) => +(b.id === "draft") - +(a.id === "draft"));
    }
  }
  return {
    kind,
    ...(gguf
      ? {}
      : { frame: kind === "image" ? "Repository" : ("Checkpoint" as const) }),
    state,
    got,
    bytes: whole,
    inputs,
    output,
    enc,
    main,
    dec,
    strips,
    pair,
    hosts,
  };
}

/* Geometry. x runs from 0 to 100 across the picture, and y is in pixels. */

const clamp = (n: number, low: number, high: number) =>
  Math.min(high, Math.max(low, n));
const total = <T>(items: T[], f: (item: T) => number) =>
  items.reduce((n, item) => n + f(item), 0);
export type Box = { x: number; y: number; w: number; h: number };
export type Line = { d: string; off: boolean };
export type Spot = { x: number; y: number; off: boolean };
export type PortSpot = { port: Port; y: number; out: boolean; off: boolean };
const wire = (x1: number, y1: number, x2: number, y2: number) => {
  const [a, b] = [x1 * 10, x2 * 10];
  const half = (a + b) / 2;
  return Math.abs(y1 - y2) < 1
    ? `M${a} ${y1}L${b} ${y2}`
    : `M${a} ${y1}C${half} ${y1} ${half} ${y2} ${b} ${y2}`;
};

export type Drawing = {
  height: number;
  frame?: Box;
  parts: {
    block: Block;
    box: Box;
    look: "main" | "strip" | "beside" | "host" | "";
  }[];
  lines: Line[];
  dots: Spot[];
  ports: PortSpot[];
};

/** The diagram at full size. */
export function draw(s: Shape, small = false): Drawing {
  const box = s.frame ? (small ? 40 : 46) : 60;
  const gap = small ? 8 : 12;
  const top = small ? 12 : 20;
  const direct = s.inputs.filter((i) => !s.enc.some((e) => e.from.includes(i)));
  const y0 = top + (s.frame ? 40 : 0);
  const tall = (n: number) => n * box + Math.max(0, n - 1) * gap;
  const lanes = s.enc.length && direct.length ? gap + direct.length * 26 : 0;
  const H = Math.max(
    small ? 84 : 108,
    tall(s.enc.length) + lanes,
    tall(s.dec.length),
  );
  const left = s.enc.length ? 39 : 16;
  const right = s.dec.length ? 62 : 85;
  const mid = y0 + H / 2;
  const out: Drawing = {
    height: 0,
    parts: [],
    lines: [],
    dots: [],
    ports: [],
  };
  const add = (
    block: Block,
    x: number,
    w: number,
    y: number,
    h: number,
    look: Drawing["parts"][number]["look"] = "",
  ) => out.parts.push({ block, box: { x, y, w, h }, look });
  const dot = (x: number, y: number, off = false) =>
    x > 8 && x < 96 && out.dots.push({ x, y, off });
  const join = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    off = false,
  ) => {
    out.lines.push({ d: wire(x1, y1, x2, y2), off });
    dot(x1, y1, off);
    dot(x2, y2, off);
  };
  const port = (name: Port, y: number, off = false, end = false) =>
    out.ports.push({ port: name, y, out: end, off });

  if (s.kind === "part") {
    // Its own file, beside the model it attaches to.
    const hosts = s.hosts ?? [];
    add(s.main, 10, 32, y0, H, "main");
    out.frame = { x: 8.6, y: top, w: 34.8, h: 40 + H + 12 };
    add(
      {
        id: "host",
        label: !hosts.length
          ? "Attach to a model"
          : hosts.length > 1
            ? `${hosts.length} models`
            : hosts[0],
        from: [],
      },
      60,
      32,
      y0,
      H,
      "host",
    );
    if (hosts.length) join(42, mid, 60, mid);
    out.height = top + 40 + H + 12 + top;
    return out;
  }
  const encTop = lanes ? y0 : mid - tall(s.enc.length) / 2;
  s.enc.forEach((e, i) => {
    const y = encTop + i * (box + gap);
    const off = e.state === "skip";
    add(e, 16, 18, y, box);
    e.from.forEach((name, k) => {
      const py = y + box / 2 + (k - (e.from.length - 1) / 2) * 34;
      port(name, py, off);
      join(5, py, 16, y + box / 2, off);
    });
    join(34, y + box / 2, left, y + box / 2, off);
  });
  direct.forEach((name, i) => {
    const y = lanes
      ? y0 + H - 13 - (direct.length - 1 - i) * 26
      : mid + (i - (direct.length - 1) / 2) * 34;
    port(name, y);
    join(5, y, left, y);
  });
  add(s.main, left, right - left, y0, H, "main");
  let end = mid;
  const decTop = mid - tall(s.dec.length) / 2;
  s.dec.forEach((d, i) => {
    const y = decTop + i * (box + gap);
    add(d, 67, 18, y, box);
    if (!i) join(right, y + box / 2, 67, y + box / 2);
    else out.lines.push({ d: `M760 ${y - gap}L760 ${y}`, off: false });
    end = y + box / 2;
  });
  port(s.output, end, false, true);
  join(85, end, 97, end);

  let bottom = y0 + H;
  for (const strip of s.strips) {
    add(strip, left, right - left, bottom + 6, 32, "strip");
    bottom += 38;
  }
  if (s.frame) {
    bottom += 12;
    const x = s.enc.length ? 14.6 : left - 1.4;
    out.frame = {
      x,
      y: top,
      w: (s.dec.length ? 86.4 : right + 1.4) - x,
      h: bottom - top,
    };
  }
  if (s.pair.length) {
    const h = s.pair.some((p) => !p.empty) ? 48 : 36;
    const w = (right - left - 2) / 2;
    s.pair.slice(0, 2).forEach((p, i) => {
      const x = left + i * (w + 2);
      const y = bottom + 22;
      if (p.empty) add(p, x, w, y + (h - 36) / 2, 36);
      else {
        add(p, x, w, y, h, "beside");
        const c = x + w / 2;
        const off = p.state === "skip" || p.state === "missing";
        out.lines.push({ d: `M${c * 10} ${bottom}L${c * 10} ${y}`, off });
        dot(c, bottom, off);
        dot(c, y, off);
      }
    });
    bottom += 22 + h;
  }
  out.height = bottom + top;
  return out;
}

export type MiniBlock = {
  box: Box;
  main?: boolean;
  // Drawn as an outline: a file the runtime skips, or the model a part attaches to.
  ghost?: boolean;
  state: FileState;
  got: number;
  bytes?: number;
};
export type Mini = { blocks: MiniBlock[]; lines: Line[]; ports: PortSpot[] };
export const MINI_HEIGHT = 120;
// A block's height follows its size on disk.
const height = (bytes = 0) => clamp(13 + Math.sqrt(bytes / 170e9) * 70, 14, 84);

/** The same picture for a tile. */
export function mini(s: Shape): Mini {
  const mid = MINI_HEIGHT / 2;
  const out: Mini = { blocks: [], lines: [], ports: [] };
  const block = (
    x: number,
    w: number,
    y: number,
    h: number,
    more: Partial<MiniBlock> = {},
  ) =>
    out.blocks.push({
      box: { x, y, w, h },
      state: s.state,
      got: s.got,
      ...more,
    });
  const join = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    off = false,
  ) => {
    out.lines.push({ d: wire(x1, y1, x2, y2), off });
  };
  if (s.kind === "part") {
    const h = height(s.main.bytes) + 8;
    block(8, 30, mid - h / 2, h, { bytes: s.main.bytes });
    block(58, 34, mid - 34, 68, { ghost: true });
    if (s.hosts?.length) join(38, mid, 58, mid);
    return out;
  }
  const direct = s.inputs.filter((i) => !s.enc.some((e) => e.from.includes(i)));
  const left = s.enc.length ? 40 : 18;
  const right = s.dec.length ? 62 : 84;
  const h = height(s.main.bytes);
  const inner = s.strips.some((b) => b.id === "mtp");
  const beside = s.pair.find((b) => !b.empty);
  const y = mid - (h + (inner ? 11 : 0) + (beside ? 17 : 0)) / 2;
  const c = y + h / 2;
  const into = (v: number) => clamp(v, y + 4, y + h - 4);
  const column: { h: number; e?: Block; name?: Port }[] = [
    ...s.enc.map((e) => ({ h: height(e.bytes), e })),
    ...direct.map((name) => ({ h: 12, name })),
  ];
  const gap = column.length > 2 ? 3 : 6;
  let top = clamp(
    c - (total(column, (x) => x.h) + (column.length - 1) * gap) / 2,
    8,
    60,
  );
  for (const { h: tall, e, name } of column) {
    const yy = top + tall / 2;
    if (e) {
      const off = e.state === "skip";
      block(18, 16, top, tall, {
        ghost: off,
        ...(e.state && !off ? { state: e.state } : {}),
      });
      e.from.forEach((port, k) => {
        const py = yy + (k - (e.from.length - 1) / 2) * 20;
        out.ports.push({ port, y: py, out: false, off });
        join(8, py, 18, yy, off);
      });
      join(34, yy, left, into(yy), off);
    } else {
      out.ports.push({ port: name!, y: yy, out: false, off: false });
      join(8, yy, left, into(yy));
    }
    top += tall + gap;
  }
  block(left, right - left, y, h, { main: true, bytes: s.main.bytes });
  if (inner) block(left, right - left, y + h + 3, 8);
  if (beside) {
    const dy = y + h + (inner ? 11 : 0) + 5;
    block(left + 6, right - left - 12, dy, 12, {
      state: beside.state ?? "have",
      ghost: beside.state === "missing",
      got: beside.got ?? 0,
    });
    out.lines.push({
      d: `M${(left + right) * 5} ${dy - 5}L${(left + right) * 5} ${dy}`,
      off: false,
    });
  }
  let end = c;
  let at =
    c - (total(s.dec, (d) => height(d.bytes)) + (s.dec.length - 1) * 5) / 2;
  s.dec.forEach((d, i) => {
    const tall = height(d.bytes);
    block(67, 17, at, tall);
    end = at + tall / 2;
    if (!i) join(right, into(end), 67, end);
    else out.lines.push({ d: `M755 ${at - 5}L755 ${at}`, off: false });
    at += tall + 5;
  });
  join(84, end, 93, end);
  out.ports.push({ port: s.output, y: end, out: true, off: false });
  return out;
}

const spoken = (items: string[]) =>
  items.length < 2
    ? items.join("")
    : items.slice(0, -1).join(", ") + " and " + items[items.length - 1];

/** The diagram in words, for a screen reader. */
export function describe(s: Shape, size: (bytes?: number) => string) {
  if (s.kind === "part")
    return [
      [s.main.label, size(s.bytes), STATE_WORDS[s.state].toLowerCase()]
        .filter(Boolean)
        .join(", "),
      s.hosts?.length
        ? "Used by " + spoken(s.hosts)
        : "Not attached to a model",
    ].join(". ");
  const blocks = [...s.enc, s.main, ...s.dec, ...s.strips, ...s.pair];
  return [
    `${spoken(s.inputs)} in, ${s.output.toLowerCase()} out`,
    ...(s.frame ? [`${s.frame}, ${STATE_WORDS[s.state].toLowerCase()}`] : []),
    ...blocks
      .filter((b) => !b.empty)
      .map((b) =>
        [b.label, size(b.bytes), b.state && STATE_WORDS[b.state].toLowerCase()]
          .filter(Boolean)
          .join(", "),
      ),
  ].join(". ");
}
