export type Data = Record<string, any>;
export type Worker = Data & {
  id: string;
  node: string;
  state: string;
  online: boolean;
  active: number;
  capacity: number;
  gpus: number[];
};
export type Card = {
  index: number;
  name: string;
  total: number;
  free: number;
  worker?: Worker;
};
export type Peer = Data & {
  id: string;
  online: boolean;
  local: boolean;
  cards: Card[];
  workers: Worker[];
};
export type View =
  | "Home"
  | "Cluster"
  | "Intelligence"
  | "Models"
  | "Card"
  | "Chat"
  | "Agents"
  | "Memory"
  | "Connect"
  | "Settings"
  | "Deploy"
  | "Audio"
  | "Image";
export type ModelCard = {
  id: string;
  name: string;
  family: string;
  repo: string;
  revision: string;
  quantization: string;
  implementation: string;
  adapters?: string[];
  max_rank?: number;
  default_adapter?: string;
  draft?: string;
  // A draft in the model's own repository: its MTP layers, a DSpark head in its
  // weights, or a folder beside them.
  builtin_draft?: { algorithm: string; folder: string };
  // For an adapter or draft that is one of several in its repository.
  folder?: string;
  algorithm?: string;
  specforge?: boolean;
  gguf?: string;
  tokenizer?: { repo: string; revision: string };
  dllm?: string;
  media_kind?: "auto" | "image" | "video";
  parts?: Record<string, ModelCard>;
};
export { familyOf, readsImages } from "./families";
export const omniFamily = (family: string) =>
  ["omni", "audio", "tts", "asr"].includes(family);
export const specialFamily = (family: string) =>
  omniFamily(family) || family === "diffusion-media";
export type Preset = {
  node?: string;
  gpus?: number[];
  worker?: Worker;
  // Models shows these: a type, a family, or a studio branch such as "audio/speak".
  family?: string;
  // A model's page or Deploy, for a card or a built-in model.
  cardId?: string;
  profile?: string;
  // A model's page opens on this part of the diagram, or at its deployments.
  part?: string;
  deployments?: boolean;
  // Models opens Add a model.
  add?: boolean;
  // A studio opens on this branch.
  branch?: string;
  // Deploy starts with this SGLang.
  engine?: string;
};
export type User = { id: string; name: string };
export type App = {
  run: (method: string, data?: Data) => Promise<any>;
  go: (view: View, preset?: Preset) => void;
  status: Data;
  peers: Peer[];
  online: Peer[];
  workers: Worker[];
  tick: number;
};

declare global {
  interface Window {
    mind: {
      invoke: (method: string, data?: Data) => Promise<any>;
      listen: (
        callback: (
          stream: string,
          text: string,
          kind: string,
          index: number,
        ) => void,
      ) => () => void;
    };
  }
}
export const call = window.mind.invoke;
// Runs `request` now, then again `ms` after each run settles, until the
// returned function is called. Each run waits for the one before, so a slow
// daemon isn't sent a backlog. `request` handles its own errors.
export function poll(request: () => Promise<unknown>, ms: number) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const run = () =>
    Promise.resolve()
      .then(request)
      .catch(() => {})
      .finally(() => {
        if (!stopped) timer = setTimeout(run, ms);
      });
  run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
export const reason = (e: unknown) =>
  String((e as Error)?.message ?? e).replace(/^.*?Error: /, "");

// Weight sizes are estimates used to warn before a download that cannot fit.
export const PROFILES: Record<
  string,
  { name: string; gib: number; about: string; first: string }
> = {
  qwen3: {
    name: "Qwen3 8B",
    gib: 15,
    about: "Tools, reasoning and JSON Schema output",
    first: "Supports tools, reasoning and JSON Schema output.",
  },
  "qwen3-small": {
    name: "Qwen3 0.6B",
    gib: 1.5,
    about: "Small validation model with an 8K context window",
    first:
      "A small download for testing deployment, tools and structured output.",
  },
  "gpt-oss": {
    name: "GPT-OSS 120B",
    gib: 61,
    about: "Tools and reasoning, no JSON Schema",
    first:
      "The larger model. Supports tools and reasoning, but not JSON Schema output.",
  },
};
export const STATES: Record<string, [label: string, dot: string]> = {
  provisioning: ["Provisioning", "loading"],
  // Its part of a split model is ready to load, and another machine's isn't yet.
  waiting: ["Waiting", "loading"],
  updating: ["Updating", "loading"],
  // Only from `shown`: the daemon says a part of a split model is updating.
  loading: ["Loading", "loading"],
  starting: ["Starting", "loading"],
  ready: ["Ready", "ready"],
  draining: ["Draining", "idle"],
  unhealthy: ["Not responding", "error"],
  stopped: ["Stopped", "idle"],
  failed: ["Failed", "error"],
  member: ["Part of a group", "idle"],
};

// The same states the daemon ignores when it reserves GPUs and ports.
export const holds = (w: Worker) =>
  !["stopped", "failed", "staged"].includes(w.state);
export const shown = (w: Worker): string =>
  w.members && w.state === "updating" ? "loading" : w.state;
export const short = (id = "") => id.slice(0, 8);
// What each machine calls itself, from the latest status. A machine running a version
// before 0.6.0 doesn't say.
let machineNames: Record<string, string> = {};
// How the app names a machine: by its hostname, with its ID when two share one.
export function called(id = "") {
  const name = machineNames[id];
  if (!name) return short(id);
  const twins = Object.values(machineNames).filter((other) => other === name);
  return twins.length > 1 ? `${name} (${short(id)})` : name;
}
// Whether one SGLang release came after another.
export const newer = (a = "", b = "") =>
  a.localeCompare(b, "en", { numeric: true }) > 0;
// The SGLang new deployments on these machines use: the newest that all of them do. A
// machine running a version before 0.6.1 doesn't say, and knows only 1.0.0.
export const engineOf = (peers: Peer[]): string =>
  peers
    .map((p): string => p.engine?.version ?? "1.0.0")
    .sort((a, b) => (newer(a, b) ? 1 : -1))[0] ?? "1.0.0";
// When a part of a split model fails, the others stop and only say which one it was.
export const blames = (w: Worker) =>
  /^(The part on|Another part) /.test(w.error ?? "");
export const fellOn = (w: Worker) =>
  (w.ran ? "It stopped on " : "It didn’t start on ") + called(w.node);
export const size = (bytes: number) =>
  bytes === 0
    ? "0 bytes"
    : bytes < 1024 ** 3
      ? (bytes / 1024 ** 2).toFixed(1) + " MiB"
      : (bytes / 1024 ** 3).toFixed(1) + " GiB";
export const gib = (mib: number) => (mib / 1024).toFixed(1);
export const count = (n = 0) => Math.round(n).toLocaleString("en-US");
export const plural = (n: number, one: string) =>
  `${count(n)} ${one}${n === 1 ? "" : "s"}`;
const WORDS =
  "no one two three four five six seven eight nine ten eleven twelve".split(
    " ",
  );
export const word = (n: number) => WORDS[n] ?? String(n);
export const capital = (s: string) => s[0].toUpperCase() + s.slice(1);
export const list = (items: (string | number)[]) =>
  items.length < 2
    ? items.join("")
    : items.slice(0, -1).join(", ") + " and " + items.at(-1);
export const gpuList = (gpus: number[] = []) =>
  (gpus.length === 1 ? "GPU " : "GPUs ") + gpus.join(", ");
export const day = (seconds: number) =>
  new Date(seconds * 1000).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
export function ago(ms: number) {
  const minutes = Math.floor((Date.now() - ms) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h ago`;
  return day(ms / 1000);
}
export const lastSeen = (ms: number) =>
  ms ? "last seen " + ago(ms) : "not seen since this daemon started";

export function peersOf(status: Data): Peer[] {
  machineNames = Object.fromEntries(
    Object.entries<Data>(status.peers || {}).map(([id, n]) => [id, n.name]),
  );
  const peers = Object.entries<Data>(status.peers || {}).map(([id, n]) => {
    const workers = Object.entries<Data>(n.workers || {}).map(
      ([alias, w]) =>
        ({
          active: 0,
          capacity: 1,
          gpus: [],
          ...w,
          state: w.state,
          id: alias,
          node: id,
          online: n.online,
        }) as Worker,
    );
    const hw = n.hardware || {};
    // Unified-memory GPUs report no memory of their own, so use the system's.
    const cards = (hw.gpus || []).map((g: Data) => ({
      index: g.index,
      name: g.name,
      total: g.total_mib || (hw.unified ? hw.ram_mib : 0),
      free: g.total_mib ? g.free_mib : hw.unified ? hw.available_mib : 0,
      worker: workers.find((w) => holds(w) && w.gpus.includes(g.index)),
    }));
    return { ...n, id, cards, workers } as Peer;
  });
  const rank = (p: Peer) => (p.local ? 0 : p.online ? 1 : 2);
  return peers.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}
export const sum = <T>(items: T[], value: (item: T) => number) =>
  items.reduce((total, item) => total + (value(item) || 0), 0);
export const modelName = (w: Worker) =>
  w.fake
    ? "Simulated model"
    : w.external
      ? "External server"
      : (w.card?.name ?? PROFILES[w.profile]?.name ?? w.profile);
