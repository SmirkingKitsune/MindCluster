// What the library and a model card say about a card's progress: whether its
// checkpoints are pinned to a commit, whether this peer has downloaded them, and
// whether a worker is serving it. LoRA and draft cards are attached to other
// cards, and each card downloads only its own checkpoints.
import { useEffect, useRef, useState } from "react";
import {
  call,
  familyOf,
  plural,
  reason,
  type ModelCard,
  type Worker,
} from "./data";

export type Selection = {
  repo: string;
  revision: string;
  gguf?: string | null;
  tokenizer?: boolean;
  extra?: boolean;
  folder?: string;
};
export type Stored = {
  key: string;
  repo: string;
  revision: string;
  bytes: number;
  selection?: Selection;
};
export type Starter = Pick<
  ModelCard,
  "repo" | "revision" | "name" | "family" | "algorithm" | "media_kind"
>;
export type Catalog = {
  cards: ModelCard[];
  families: Record<string, string>;
  cache: Record<string, boolean>;
  cached_bytes?: Record<string, number>;
  downloads: Stored[];
  examples: Starter[];
  authenticated: boolean;
};
export type Job = {
  key: string;
  card_id: string;
  name: string;
  repo: string;
  bytes: number;
  total: number;
  state: string;
  error: string;
};
export type Jobs = {
  jobs: Job[];
  total: number;
  free: number;
  active: string;
  cached: number;
};
// What the daemon reads from a Hugging Face repository at a revision.
export type HubInfo = {
  revision: string;
  task?: string;
  gated: boolean;
  bytes: number;
  // GGUF files a card can name. A split one is named by its first file.
  gguf: string[];
  // How many files each split GGUF in `gguf` is divided into.
  gguf_parts?: Record<string, number>;
  // Drafts kept as GGUF files for llama.cpp, which SGLang 1.0 can't load.
  gguf_drafts?: { file: string; algorithm: string; parts: number }[];
  downloads?: number;
  likes?: number;
  library?: string;
  modified?: string;
  tags?: string[];
  architectures?: string[];
  model_type?: string;
  context?: number;
  // Folders holding a PEFT adapter, "" for the top of the repository.
  adapter_folders?: string[];
  // Folders holding a checkpoint of their own, such as a draft.
  model_folders?: string[];
  // Drafts SGLang can load from the model's own repository.
  drafts?: BuiltinDraft[];
  // Its config.json describes a vision encoder, so a text generation card reads images.
  vision?: boolean;
};
/** What a text generation card reads, from its checkpoint's config.json. */
export function inputs(info: HubInfo, card: ModelCard) {
  if (!info.vision) return "Text";
  // SGLang loads a GGUF without the vision tower in its mmproj file.
  return card.quantization === "gguf"
    ? "Text. Its vision encoder isn’t loaded from a GGUF"
    : "Text and images";
}

export type BuiltinDraft = {
  kind: "mtp" | "dspark" | "folder";
  algorithm: string;
  folder: string;
};

/** Why SGLang can't load an adapter or draft card's repository, or "". */
export function unloadable(card: ModelCard, info?: HubInfo) {
  if (!info) return "";
  const where = card.folder ? ` in ${card.folder}/` : "";
  if (
    card.family === "lora" &&
    !(info.adapter_folders ?? []).includes(card.folder ?? "")
  )
    return `${card.repo} has no adapter_config.json${where}, so SGLang can’t load it as a LoRA adapter. SGLang loads PEFT adapters: an adapter_config.json beside the adapter’s weights. Weights meant to be merged into a model with the repository’s own scripts won’t load.`;
  if (
    card.family === "draft" &&
    card.folder &&
    !(info.model_folders ?? []).includes(card.folder)
  )
    return `${card.repo} has no checkpoint${where}: a config.json beside safetensors weights.`;
  return "";
}

/** What a draft in the model's own repository is, in words. */
export function builtinName(d: { algorithm: string; folder: string }) {
  if (d.folder) return `Draft in ${d.folder}/, ${d.algorithm}`;
  return d.algorithm === "DSPARK"
    ? "DSpark head in this checkpoint"
    : d.algorithm === "NEXTN"
      ? "MTP layers in this checkpoint"
      : `Draft in this checkpoint, ${d.algorithm}`;
}

const DRAFT_KINDS: Record<string, string> = {
  NEXTN: "MTP",
  DFLASH: "DFlash",
  DSPARK: "DSpark",
  EAGLE3: "EAGLE-3",
};

/** The kinds of draft among GGUF drafts, in words: "DFlash and MTP". */
export function draftKinds(drafts: { algorithm: string }[]) {
  const kinds = [
    ...new Set(drafts.map((d) => DRAFT_KINDS[d.algorithm] ?? d.algorithm)),
  ];
  return kinds.length > 1
    ? `${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]}`
    : (kinds[0] ?? "");
}

/** The GGUF file a new card starts with: a 4-bit K-quant when there is one. */
export const defaultGguf = (files: string[]) =>
  files.find((f) => /q4_k_m/i.test(f)) ??
  files.find((f) => /q4_k/i.test(f)) ??
  files.find((f) => /q4/i.test(f)) ??
  files[0];

// The one file a split GGUF (name-00001-of-00003.gguf) is joined into.
export const ggufName = (file = "") =>
  file.replace(/-\d{5}-of-\d{5}\.gguf$/, ".gguf");

export const AUXILIARY = ["lora", "draft"];
export const auxiliary = (family: string) => AUXILIARY.includes(family);
const SPECIAL = ["omni", "tts", "asr", "audio", "diffusion-media"];
export const isPinned = (revision = "") => /^[0-9a-f]{40}$/.test(revision);
export const shortRevision = (revision = "") =>
  isPinned(revision) ? revision.slice(0, 10) : revision;
export const ACTIVE = ["starting", "downloading", "pausing", "cancelling"];
export const PARTIAL = ["paused", "failed", "interrupted"];
export const JOB_WORDS: Record<string, string> = {
  starting: "Starting",
  downloading: "Downloading",
  paused: "Paused",
  pausing: "Pausing",
  cancelling: "Cancelling",
  cancelled: "Cancelled",
  completed: "Downloaded",
  failed: "Failed",
  interrupted: "Interrupted",
};
// Short names for the family filters and card headers.
export const FAMILY_SHORT: Record<string, string> = {
  llm: "Text generation",
  "diffusion-language": "Diffusion language",
  "diffusion-media": "Image and video",
  omni: "Omni",
  tts: "Text-to-speech",
  asr: "Speech recognition",
  audio: "Audio",
  embedding: "Embedding",
  rerank: "Rerank",
  reward: "Reward",
  decision: "Decision",
  draft: "Draft",
  lora: "LoRA",
};

export function gigabytes(bytes?: number) {
  if (!bytes) return "";
  if (bytes >= 1e12) return (bytes / 1e12).toFixed(1) + " TB";
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(1) + " GB";
  if (bytes >= 1e6) return Math.round(bytes / 1e6) + " MB";
  return Math.max(1, Math.round(bytes / 1e3)) + " KB";
}

export type Checkpoint = {
  key: string;
  role: string;
  repo: string;
  revision: string;
  selection: Selection;
  // The card this checkpoint comes from, when it's a draft or an adapter.
  card?: ModelCard;
  // One the card downloads itself: its model and tokenizer, not what's attached.
  own?: boolean;
  // A draft or adapter the card names that the library no longer has.
  missing?: string;
  stored?: Stored;
};

const sameSelection = (stored: Stored, want: Selection) => {
  const has = stored.selection;
  if (!has)
    return stored.repo === want.repo && stored.revision === want.revision;
  return (
    has.repo === want.repo &&
    has.revision === want.revision &&
    (has.gguf ?? null) === (want.gguf ?? null) &&
    !!has.tokenizer === !!want.tokenizer &&
    !!has.extra === !!want.extra &&
    (has.folder ?? "") === (want.folder ?? "")
  );
};

/** Every checkpoint a card needs, in the order the card page lists them. */
export function checkpoints(card: ModelCard, catalog: Catalog): Checkpoint[] {
  const byId = (id: string) => catalog.cards.find((c) => c.id === id);
  const stored = (selection: Selection) =>
    catalog.downloads.find((d) => sameSelection(d, selection));
  const list: Checkpoint[] = [];
  const add = (
    key: string,
    role: string,
    selection: Selection,
    extra: Partial<Checkpoint> = {},
  ) =>
    list.push({
      key,
      role,
      repo: selection.repo,
      revision: selection.revision,
      selection,
      stored: stored(selection),
      ...extra,
    });
  add(
    "target",
    card.family === "lora"
      ? "Adapter"
      : card.family === "draft"
        ? "Draft"
        : "Model",
    {
      repo: card.repo,
      revision: card.revision,
      gguf: card.quantization === "gguf" ? card.gguf : null,
      tokenizer: false,
      extra: SPECIAL.includes(card.family),
      ...(card.folder ? { folder: card.folder } : {}),
    },
    { own: true },
  );
  if (card.quantization === "gguf" && card.tokenizer)
    add(
      "tokenizer",
      "Tokenizer",
      { ...card.tokenizer, tokenizer: true },
      { own: true },
    );
  const part = (id: string, role: string, family: string) => {
    const found = byId(id);
    if (found?.family === family)
      add(
        family === "draft" ? "draft" : "adapter-" + id,
        role,
        {
          repo: found.repo,
          revision: found.revision,
          ...(found.folder ? { folder: found.folder } : {}),
        },
        { card: found },
      );
    else
      list.push({
        key: "missing-" + id,
        role,
        repo: "",
        revision: "",
        selection: { repo: "", revision: "" },
        missing: id,
      });
  };
  if (familyOf(card.family) === "llm" && card.draft)
    part(card.draft, "Draft", "draft");
  if (familyOf(card.family) === "llm")
    for (const id of card.adapters ?? []) part(id, "LoRA adapter", "lora");
  return list;
}

export type Life = {
  aux: boolean;
  parts: Checkpoint[];
  unpinned: Checkpoint[];
  broken: Checkpoint[];
  // Its own checkpoints are pinned, so it can download in advance.
  pinned: boolean;
  // Its own checkpoints are on this peer.
  downloaded: boolean;
  // Attached adapters and drafts that aren't on this peer yet.
  waiting: Checkpoint[];
  // Cards an adapter or draft is attached to.
  attachedTo: ModelCard[];
  // Workers running this card, or for an adapter or draft, a card using it.
  deployments: Worker[];
  serving: Worker[];
  starting: Worker[];
  failed: Worker[];
  job?: Job;
};

const usesPart = (w: Worker, id: string) =>
  w.card?.draft === id || (w.card?.adapters ?? []).includes(id);

export function lifeOf(
  card: ModelCard,
  catalog: Catalog,
  workers: Worker[],
  jobs?: Job[],
): Life {
  const aux = auxiliary(card.family);
  const parts = checkpoints(card, catalog);
  const deployments = workers.filter((w) =>
    aux ? usesPart(w, card.id) : w.card?.id === card.id,
  );
  const online = deployments.filter((w) => w.online);
  // The newest job for this card that still has something to say.
  const job = jobs
    ?.filter((j) => j.card_id === card.id && j.state !== "cancelled")
    .sort((a, b) => +ACTIVE.includes(b.state) - +ACTIVE.includes(a.state))[0];
  return {
    aux,
    parts,
    unpinned: parts.filter((p) => !p.missing && !isPinned(p.revision)),
    broken: parts.filter((p) => p.missing),
    pinned: parts.filter((p) => p.own).every((p) => isPinned(p.revision)),
    downloaded: catalog.cache[card.id] === true,
    waiting: parts.filter((p) => !p.own && !p.missing && !p.stored),
    attachedTo: aux
      ? catalog.cards.filter(
          (c) =>
            c.id !== card.id &&
            (c.draft === card.id || (c.adapters ?? []).includes(card.id)),
        )
      : [],
    deployments,
    serving: online.filter((w) => w.state === "ready"),
    starting: online.filter((w) =>
      ["provisioning", "starting", "member"].includes(w.state),
    ),
    failed: online.filter((w) => ["failed", "unhealthy"].includes(w.state)),
    job,
  };
}

export const stageWords = (aux: boolean) =>
  aux ? ["Pinned", "Attached", "Serving"] : ["Pinned", "Downloaded", "Serving"];

/** How far each stage is, from 0 to 1. A download in progress fills part of one. */
export function stages(life: Life): number[] {
  const job = life.job;
  const partial =
    job && job.total > 0 && [...ACTIVE, ...PARTIAL].includes(job.state)
      ? Math.min(0.97, job.bytes / job.total)
      : 0;
  const own = life.parts.filter((p) => p.own);
  const pins = own.filter((p) => isPinned(p.revision)).length;
  return [
    life.pinned ? 1 : own.length > 1 ? pins / own.length : 0,
    life.aux ? (life.attachedTo.length ? 1 : 0) : life.downloaded ? 1 : partial,
    life.serving.length ? 1 : 0,
  ];
}

/** The library's one-line summary of a card. */
export function summary(life: Life, card: ModelCard): string {
  const job = life.job;
  if (life.broken.length)
    return "Missing " + life.broken.map((p) => p.missing).join(", ");
  if (life.serving.length)
    return life.aux
      ? "Loaded by " + unique(life.serving.map((w) => w.id)).join(", ")
      : "Serving as " + unique(life.serving.map((w) => w.id)).join(", ");
  if (life.failed.length)
    return "Failed on " + plural(life.failed.length, "peer");
  if (life.starting.length) return "Starting";
  if (job && ACTIVE.includes(job.state))
    return job.total
      ? `${JOB_WORDS[job.state]} ${Math.floor((100 * job.bytes) / job.total)}%`
      : JOB_WORDS[job.state];
  if (job && PARTIAL.includes(job.state)) return JOB_WORDS[job.state];
  if (life.aux) {
    const where = life.attachedTo.length
      ? "Attached to " + life.attachedTo.map((c) => c.name).join(", ")
      : life.pinned
        ? "Pinned, not attached"
        : "Not pinned";
    return life.downloaded ? where + ", downloaded" : where;
  }
  if (life.downloaded) return "Downloaded";
  if (life.pinned) return "Pinned";
  if (!isPinned(card.revision)) return "Follows " + card.revision;
  const roles = [...new Set(life.unpinned.map((p) => p.role))];
  return roles.join(" and ") + " not pinned";
}

const unique = (items: string[]) => [...new Set(items)];

/** The three-stage track. Large on a card page, small in a library row. */
export function Track({
  life,
  size = "sm",
}: {
  life: Life;
  size?: "sm" | "lg";
}) {
  const words = stageWords(life.aux);
  const fill = stages(life);
  return (
    <ol
      className={"track track-" + size}
      aria-label={words
        .map(
          (w, i) =>
            w +
            (fill[i] >= 1 ? ": yes" : fill[i] > 0 ? ": in progress" : ": no"),
        )
        .join(", ")}
    >
      {words.map((word, i) => (
        <li
          key={word}
          className={fill[i] >= 1 ? "done" : fill[i] > 0 ? "part" : ""}
          style={{ ["--fill" as string]: fill[i] }}
        >
          <i />
          {size === "lg" && <span>{word}</span>}
        </li>
      ))}
    </ol>
  );
}

/** A family guessed from what the Hub says about a repository, with the reason. */
export function guessFamily(hit: {
  repo: string;
  task?: string;
  tags?: string[];
  library?: string;
}): { family: string; reason: string } {
  const tags = hit.tags ?? [];
  const name = hit.repo.toLowerCase();
  if (
    hit.library === "peft" ||
    tags.includes("lora") ||
    tags.some((t) => t.startsWith("base_model:adapter:"))
  )
    return { family: "lora", reason: "The Hub lists it as an adapter." };
  if (/eagle|speculator|dflash|-draft\b|_draft\b/.test(name))
    return { family: "draft", reason: "Its name marks a speculative draft." };
  if (/omni/.test(name) && hit.task === "any-to-any")
    return { family: "omni", reason: "An any-to-any omni model." };
  if (/llada|dream-|diffusion.*(lm|language)/.test(name))
    return {
      family: "diffusion-language",
      reason: "Its name marks a diffusion language model.",
    };
  const tasks: Record<string, string> = {
    "text-generation": "llm",
    // Vision-language models are text generation models that read images.
    "image-text-to-text": "llm",
    "image-to-text": "llm",
    "text-to-image": "diffusion-media",
    "text-to-video": "diffusion-media",
    "image-to-image": "diffusion-media",
    "image-to-video": "diffusion-media",
    "text-to-speech": "tts",
    "text-to-audio": "tts",
    "automatic-speech-recognition": "asr",
    "feature-extraction": "embedding",
    "sentence-similarity": "embedding",
    "text-ranking": "rerank",
    "text-classification": "rerank",
    "audio-to-audio": "audio",
    "any-to-any": "omni",
  };
  if (/reward/.test(name) && hit.task === "text-classification")
    return {
      family: "reward",
      reason: "A reward model for scoring responses.",
    };
  if (hit.task && tasks[hit.task])
    return {
      family: tasks[hit.task],
      reason: `The Hub task is ${hit.task}.`,
    };
  return {
    family: "llm",
    reason: "The Hub names no task, so pick the family.",
  };
}

/** Base models a repository names in its tags. */
export function baseModels(tags: string[] = []) {
  return [
    ...new Set(
      tags
        .filter((t) => t.startsWith("base_model:"))
        .map((t) => t.split(":").pop()!)
        .filter((repo) => repo.includes("/")),
    ),
  ];
}

export const relative = (iso?: string) => {
  if (!iso) return "";
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86400000);
  if (days < 1) return "today";
  if (days < 2) return "yesterday";
  if (days < 60) return days + " days ago";
  if (days < 730) return Math.round(days / 30) + " months ago";
  return Math.round(days / 365) + " years ago";
};
export const compact = (n = 0) =>
  n >= 1e6
    ? (n / 1e6).toFixed(1) + "M"
    : n >= 1e3
      ? Math.round(n / 1e3) + "k"
      : String(n);

const inspected = new Map<string, { at: number; info: Promise<HubInfo> }>();
/** What Hugging Face says about a repository at a revision, with its architecture.
 * A pinned commit never changes, so its answer is kept; a branch's for a minute. */
export function inspectRepo(repo: string, revision: string): Promise<HubInfo> {
  const key = repo + "@" + revision;
  const kept = inspected.get(key);
  if (kept && (isPinned(revision) || Date.now() - kept.at < 60000))
    return kept.info;
  const info: Promise<HubInfo> = call("huggingface", {
    repo,
    revision,
    architecture: true,
  });
  inspected.set(key, { at: Date.now(), info });
  info.catch(() => inspected.delete(key));
  return info;
}

/** Polls this peer's downloads every second while one is moving. */
export function useJobs(onFinish?: () => void) {
  const [jobs, setJobs] = useState<Jobs>();
  const [error, warn] = useState("");
  const [nudge, refresh] = useState(0);
  const finish = useRef(onFinish);
  finish.current = onFinish;
  useEffect(() => {
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    let moving = false;
    async function update() {
      try {
        const next: Jobs = await call("cards", { action: "downloads" });
        if (stale) return;
        const now = next.jobs.some((j) => ACTIVE.includes(j.state));
        // A download that just stopped changed what the catalog has cached.
        if (moving && !now) finish.current?.();
        moving = now;
        setJobs(next);
        warn("");
        if (now) timer = setTimeout(update, 1000);
      } catch (e) {
        if (!stale) warn(reason(e));
      }
    }
    update();
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [nudge]);
  return { jobs, error, refresh: () => refresh((n) => n + 1), setJobs };
}
