// Add a model: find a repository on Hugging Face (or paste one, or start from a
// tested card), check what it is, and make its card.
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  CircleCheck,
  LoaderCircle,
  Search,
  TriangleAlert,
} from "lucide-react";
import { call, omniFamily, plural, reason, type ModelCard } from "./data";
import { Flow, pictureOf, useLayout } from "./flow";
import { ggufQuality, kindOf, type Block } from "./flow-model";
import { memory } from "./memory-bar";
import { PartPanel } from "./part-panel";
import { needs, spotName, usePlan } from "./placement";
import { Button, Field, Working } from "./ui";
import {
  FAMILY_SHORT,
  auxiliary,
  baseModels,
  compact,
  defaultGguf,
  gigabytes,
  guessFamily,
  inputs,
  inspectRepo,
  isPinned,
  lifeOf,
  relative,
  shortRevision,
  unloadable,
  useJobs,
  type Catalog,
  type HubInfo,
  type Starter,
} from "./lifecycle";
type Hit = {
  repo: string;
  task?: string;
  downloads: number;
  likes?: number;
  library?: string;
  created?: string;
  tags?: string[];
};
type Choice = { repo: string; revision: string; hit?: Hit; starter?: Starter };

const REPO = /^[\w-][\w.-]*\/[\w-][\w.-]*$/;
/** A repository ID from what was typed or pasted: owner/model or a Hub URL. */
function repoOf(text: string) {
  const t = text
    .trim()
    .replace(/^https?:\/\/(www\.)?(huggingface\.co|hf\.co)\//, "")
    .replace(/\/(tree|blob|resolve)\/.*$/, "")
    .replace(/\/$/, "");
  return REPO.test(t) && !t.includes("..") ? t : "";
}
// Search choices. SGLang loads safetensors; its GGUF support is experimental.
const FORMATS: [string, string][] = [
  ["sglang", "Safetensors, for SGLang"],
  ["gguf", "GGUF (experimental)"],
  ["any", "Any format"],
];
const TASKS: [string, string][] = [
  ["", "Any task"],
  ["text-generation", "Text generation"],
  ["image-text-to-text", "Vision-language"],
  ["text-to-image", "Image generation"],
  ["text-to-video", "Video generation"],
  ["any-to-any", "Omni multimodal"],
  ["text-to-speech", "Text-to-speech"],
  ["automatic-speech-recognition", "Speech recognition"],
  ["feature-extraction", "Embeddings"],
  ["text-ranking", "Reranking"],
  ["text-classification", "Classification and reward"],
];
const SORTS: [string, string, string][] = [
  ["downloads", "Most downloaded", "most downloaded first"],
  ["trendingScore", "Trending", "trending first"],
  ["likes", "Most liked", "most liked first"],
  ["lastModified", "Recently updated", "recently updated first"],
  ["createdAt", "Newest", "newest first"],
];
// The Hub task that matches a library family, so Add a model starts there.
const FAMILY_TASK: Record<string, string> = {
  llm: "text-generation",
  "diffusion-media": "text-to-image",
  omni: "any-to-any",
  tts: "text-to-speech",
  asr: "automatic-speech-recognition",
  embedding: "feature-extraction",
  rerank: "text-ranking",
  reward: "text-classification",
};
type Options = { format: string; task: string; sort: string };
/** What a list of results holds, in words. */
function describe({ format, task, sort }: Options) {
  const kind =
    format === "sglang"
      ? "Safetensors repositories"
      : format === "gguf"
        ? "GGUF repositories"
        : "Repositories in any format";
  const what = TASKS.find(([value]) => value === task)?.[1];
  const order = SORTS.find(([value]) => value === sort)?.[2];
  return `${kind}${task && what ? ` for ${what.toLowerCase()}` : ""}, ${order}.`;
}

const words = (task = "") =>
  task ? task[0].toUpperCase() + task.slice(1).replace(/-/g, " ") : "";
const SPECIAL = ["omni", "tts", "asr", "audio", "diffusion-media"];

/** The folder an adapter or draft card loads when its repository is read. */
function defaultFolder(family: string, info?: HubInfo) {
  if (!info) return undefined;
  if (family === "lora") {
    const found = info.adapter_folders ?? [];
    return found.includes("") || !found.length ? undefined : found[0];
  }
  if (family === "draft") {
    const found = info.model_folders ?? [];
    // A config.json at the top makes the top a checkpoint of its own.
    return info.architectures?.length || !found.length ? undefined : found[0];
  }
  return undefined;
}
export function AddModel({
  catalog,
  family,
  engine,
  starter,
  back,
  created,
}: {
  catalog?: Catalog;
  family: string;
  // The SGLang that would run it.
  engine: string;
  starter?: Starter;
  back: () => void;
  created: (card: ModelCard) => void;
}) {
  const [query, type] = useState("");
  const [hits, setHits] = useState<{ query: string; rows: Hit[] } & Options>();
  const [options, setOptions] = useState<Options>({
    format: "sglang",
    task: FAMILY_TASK[family] ?? "",
    sort: "downloads",
  });
  const [searching, setSearching] = useState(false);
  const [error, warn] = useState("");
  const [choice, choose] = useState<Choice | undefined>(
    starter && { repo: starter.repo, revision: starter.revision, starter },
  );
  // The newest search wins; an older one still on its way is ignored.
  const latest = useRef(0);

  async function search(event?: FormEvent, chosen = options) {
    event?.preventDefault();
    const text = event ? query.trim() : (hits?.query ?? "");
    if (!text) return;
    const repo = repoOf(text);
    // A pasted repository opens straight away; anything else is a search.
    if (event && repo && (text.includes("/") || text.startsWith("http"))) {
      choose({ repo, revision: "main" });
      return;
    }
    const id = ++latest.current;
    setSearching(true);
    warn("");
    try {
      const result = await call("huggingface", { query: text, ...chosen });
      if (id === latest.current)
        setHits({ query: text, rows: result.results, ...chosen });
    } catch (e) {
      if (id === latest.current) warn(reason(e));
    } finally {
      if (id === latest.current) setSearching(false);
    }
  }
  // Changing a choice searches again for what was last searched.
  const refine = (change: Partial<Options>) => {
    const next = { ...options, ...change };
    setOptions(next);
    if (hits) search(undefined, next);
  };

  if (!catalog) return <Working>Opening the library</Working>;
  if (choice)
    return (
      <Review
        key={choice.repo + "@" + choice.revision}
        choice={choice}
        catalog={catalog}
        engine={engine}
        back={() => choose(undefined)}
        backLabel={
          choice.starter
            ? "Tested cards"
            : hits
              ? "Search results"
              : "Add a model"
        }
        created={created}
      />
    );

  const used = new Set(catalog.cards.map((c) => c.repo));
  const starters = catalog.examples
    .filter(
      (s) =>
        !family ||
        s.family === family ||
        !catalog.examples.some((x) => x.family === family),
    )
    .filter(
      (s) =>
        !catalog.cards.some(
          (c) => c.repo === s.repo && c.revision === s.revision,
        ),
    );
  return (
    <div className="page mc add">
      <header className="stack">
        <Button variant="ghost" className="mc-back" onClick={back}>
          <ArrowLeft size={15} />
          Models
        </Button>
        <h1 className="display">Add a model</h1>
        <p className="muted">
          Search Hugging Face, paste a repository, or start from a tested card.
        </p>
      </header>
      <form className="add-search" onSubmit={search} role="search">
        <label className="mc-search add-search-field">
          <Search size={16} aria-hidden="true" />
          <input
            aria-label="Search Hugging Face"
            placeholder="Model name, owner/model or a Hugging Face link"
            value={query}
            autoFocus
            onChange={(e) => type(e.target.value)}
          />
        </label>
        <Button
          type="submit"
          variant="primary"
          disabled={!query.trim() || searching}
        >
          {repoOf(query) && query.includes("/") ? "Open repository" : "Search"}
        </Button>
      </form>
      <div className="add-filters" role="group" aria-label="Search options">
        <Field label="Weights">
          <select
            className="in"
            value={options.format}
            onChange={(e) => refine({ format: e.target.value })}
          >
            {FORMATS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Task">
          <select
            className="in"
            value={options.task}
            onChange={(e) => refine({ task: e.target.value })}
          >
            {TASKS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Sort by">
          <select
            className="in"
            value={options.sort}
            onChange={(e) => refine({ sort: e.target.value })}
          >
            {SORTS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <p className="muted">
        {catalog.authenticated
          ? "The daemon has a Hugging Face token, so gated and private repositories it can read are included."
          : "Public repositories only. Add a Hugging Face token in Settings to include gated and private ones."}
      </p>
      {error && (
        <p className="bad wrap" role="alert">
          {error}
        </p>
      )}
      {searching && <Working>Searching Hugging Face</Working>}

      {hits && !searching && (
        <section className="library-section" aria-labelledby="hits-heading">
          <div className="library-section-head">
            <h2 className="title" id="hits-heading">
              {hits.rows.length
                ? `Results for “${hits.query}”`
                : `Nothing on Hugging Face matches “${hits.query}”`}
            </h2>
            <p className="muted">{describe(hits)}</p>
          </div>
          {!hits.rows.length && (hits.format !== "any" || hits.task) && (
            <div className="row">
              <Button onClick={() => refine({ format: "any", task: "" })}>
                Search every format and task
              </Button>
            </div>
          )}
          <ul className="add-hits">
            {hits.rows.map((hit) => {
              const guess = guessFamily(hit);
              const tags = hit.tags ?? [];
              return (
                <li key={hit.repo}>
                  <button
                    type="button"
                    className="add-hit"
                    onClick={() =>
                      choose({ repo: hit.repo, revision: "main", hit })
                    }
                  >
                    <span className="add-hit-repo">
                      <span className="muted">{hit.repo.split("/")[0]}/</span>
                      {hit.repo.split("/").slice(1).join("/")}
                    </span>
                    <span className="add-hit-meta muted">
                      {[
                        words(hit.task) || "No task listed",
                        compact(hit.downloads) + " downloads",
                        hit.likes ? compact(hit.likes) + " likes" : "",
                        hit.created ? "created " + relative(hit.created) : "",
                      ]
                        .filter(Boolean)
                        .join(", ")}
                    </span>
                    <span className="add-hit-tags">
                      <span className="tag">{FAMILY_SHORT[guess.family]}</span>
                      {tags.includes("gguf") &&
                        (tags.includes("safetensors") ? (
                          <span className="tag">Also GGUF</span>
                        ) : (
                          <span className="tag tag-warn">GGUF only</span>
                        ))}
                      {used.has(hit.repo) && (
                        <span className="tag tag-signal">In your library</span>
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {!hits && !searching && starters.length > 0 && (
        <section className="library-section" aria-labelledby="tested-heading">
          <div className="library-section-head">
            <h2 className="title" id="tested-heading">
              Tested cards
            </h2>
            <p className="muted">
              Pinned to commits that are known to deploy on this runtime.
            </p>
          </div>
          <ul className="add-hits">
            {starters.map((s) => (
              <li key={s.repo}>
                <button
                  type="button"
                  className="add-hit"
                  onClick={() =>
                    choose({ repo: s.repo, revision: s.revision, starter: s })
                  }
                >
                  <span className="add-hit-repo add-hit-name">{s.name}</span>
                  <span className="add-hit-meta code muted">{s.repo}</span>
                  <span className="add-hit-tags">
                    <span className="tag">{FAMILY_SHORT[s.family]}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!searching && (
        <p className="muted">
          Know exactly what you need?{" "}
          <button
            type="button"
            className="link"
            onClick={() => choose({ repo: "", revision: "main" })}
          >
            Start from a blank card
          </button>
          .
        </p>
      )}
    </div>
  );
}

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
function identifier(name: string, taken: Set<string>) {
  const base =
    name
      .replace(/[^A-Za-z0-9_.-]+/g, "-")
      .replace(/^[^A-Za-z0-9]+/, "")
      .slice(0, 92) || "model";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = base + "-" + n;
  return id;
}

function Review({
  choice,
  catalog: listed,
  engine,
  back,
  backLabel,
  created,
}: {
  choice: Choice;
  catalog: Catalog;
  engine: string;
  back: () => void;
  backLabel: string;
  created: (card: ModelCard) => void;
}) {
  const taken = new Set(listed.cards.map((c) => c.id));
  const [repo, setRepo] = useState(choice.repo);
  const [typed, typeRepo] = useState(choice.repo);
  const [info, setInfo] = useState<HubInfo>();
  const [looking, setLooking] = useState(!!choice.repo);
  const [lookError, setLookError] = useState("");
  const [formError, setFormError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saving, setSaving] = useState(false);
  // In the library, though its download couldn't start.
  const [added, setAdded] = useState<ModelCard>();
  const [pin, setPin] = useState(true);
  const [part, pick] = useState("main");
  // Fields the person changed are kept when the repository's details arrive.
  const touched = useRef(new Set<string>()).current;
  const starter = choice.starter;
  const initialName = starter?.name ?? choice.repo.split("/").pop() ?? "";
  const [card, set] = useState<ModelCard>(() => ({
    id: identifier(initialName, taken),
    name: initialName,
    repo: choice.repo,
    revision: choice.revision,
    family:
      starter?.family ?? (choice.hit ? guessFamily(choice.hit).family : "llm"),
    quantization: "auto",
    implementation: "auto",
    ...(starter?.algorithm ? { algorithm: starter.algorithm } : {}),
    ...(starter?.media_kind ? { media_kind: starter.media_kind } : {}),
  }));
  const patch = (changes: Partial<ModelCard>) => {
    for (const key of Object.keys(changes)) touched.add(key);
    set((c) => ({ ...c, ...changes }));
  };
  const guess = guessFamily({
    repo,
    task: info?.task ?? choice.hit?.task,
    tags: info?.tags ?? choice.hit?.tags,
    library: info?.library ?? choice.hit?.library,
  });

  useEffect(() => {
    if (!repo) return;
    let stale = false;
    setLooking(true);
    setLookError("");
    inspectRepo(repo, choice.revision || "main")
      .then((found) => {
        if (stale) return;
        setInfo(found);
        const g = guessFamily({ repo, ...found });
        set((c) => {
          const next = { ...c, repo };
          const name = repo.split("/").pop() ?? "";
          if (!starter && !touched.has("name")) next.name = name;
          if (!starter && !touched.has("id")) next.id = identifier(name, taken);
          if (!starter && !touched.has("family")) next.family = g.family;
          // A repository of GGUF files alone needs one of them chosen.
          if (
            !touched.has("quantization") &&
            !found.bytes &&
            found.gguf.length &&
            !auxiliary(next.family) &&
            !SPECIAL.includes(next.family)
          ) {
            next.quantization = "gguf";
            next.gguf = defaultGguf(found.gguf);
            const base = baseModels(found.tags)[0];
            next.tokenizer = { repo: base ?? "", revision: "main" };
          }
          if (!touched.has("folder"))
            next.folder = defaultFolder(next.family, found);
          if (next.family === "draft" && !touched.has("algorithm"))
            next.algorithm = /dflash/i.test(repo)
              ? "DFLASH"
              : /dspark/i.test(repo)
                ? "DSPARK"
                : /eagle3|speculator/i.test(repo)
                  ? "EAGLE3"
                  : /eagle/i.test(repo)
                    ? "EAGLE"
                    : "EAGLE3";
          if (next.family === "diffusion-media" && !touched.has("media_kind"))
            next.media_kind = /video/.test(found.task ?? "")
              ? "video"
              : "image";
          return next;
        });
      })
      .catch((e) => {
        if (!stale) setLookError(reason(e));
      })
      .finally(() => {
        if (!stale) setLooking(false);
      });
    return () => {
      stale = true;
    };
  }, [repo]);

  const idProblem = !IDENTIFIER.test(card.id)
    ? "Use letters, numbers, dots, dashes or underscores, starting with a letter or number."
    : taken.has(card.id)
      ? "Another card has this ID."
      : "";
  const incomplete = !card.name.trim()
    ? "Enter a name."
    : card.quantization === "gguf" && !card.gguf
      ? "Choose the GGUF file."
      : card.quantization === "gguf" && !card.tokenizer?.repo
        ? "Enter the tokenizer repository."
        : "";
  const branch = !isPinned(card.revision);
  const aux = auxiliary(card.family);
  const { jobs } = useJobs();
  // The card as it would be saved.
  const next: ModelCard = {
    ...card,
    name: card.name.trim(),
    revision: pin && branch && info ? info.revision : card.revision,
  };
  if (next.family === "draft") next.algorithm ??= "EAGLE3";
  const problem = unloadable(next, info);
  const catalog = useLayout(info && !incomplete ? next : undefined, listed)!;
  const layout = catalog.layouts?.[next.id];
  // What it downloads: its own files, not the drafts and adapters of other cards.
  const bytes =
    (layout?.parts.reduce((n, p) => n + (p.bytes ?? 0), 0) ||
      (next.gguf ? info?.gguf_bytes?.[next.gguf] : info?.bytes)) ??
    0;
  const life = lifeOf(next, catalog, []);
  const shape = pictureOf(next, catalog, life, {
    bytes,
    edit: true,
    state: life.downloaded ? "have" : "get",
  });
  const blocks = [
    shape.main,
    ...shape.enc,
    ...shape.dec,
    ...shape.strips,
    ...shape.pair,
  ];
  const block: Block =
    blocks.find((b) => b.id === part) ??
    (part === "host" && aux
      ? { id: "host", label: "Attach to a model", from: [] }
      : shape.main);

  const attached = [...(next.adapters ?? []), next.draft].filter(Boolean);
  const {
    plan,
    pending,
    error: planError,
  } = usePlan(
    info && !aux && !incomplete && !problem
      ? {
          card: {
            ...next,
            parts: Object.fromEntries(
              listed.cards
                .filter((c) => attached.includes(c.id))
                .map((c) => [c.id, c]),
            ),
          },
          alias: next.id,
          preset: "latency",
          runtime: "native",
          install: "auto",
          sglang_version: omniFamily(card.family) ? "0.3.0" : engine,
        }
      : undefined,
  );
  const spots = (plan?.candidates ?? []).filter((c) => !c.errors.length);
  const roomiest = [...spots].sort((a, b) => b.available - a.available)[0];
  // The largest quantized file that leaves room for everything else it needs. The
  // estimate grows with the file by a little more than its size.
  const limit =
    roomiest && roomiest.loaded + (roomiest.available - needs(roomiest)) / 1.15;
  const size = (file: string) => info?.gguf_bytes?.[file] ?? 0;
  const best = (info?.gguf ?? [])
    .filter((f) => /^I?Q/.test(ggufQuality(f)) && size(f) > 0)
    .filter((f) => limit !== undefined && size(f) <= limit)
    .sort((a, b) => size(b) - size(a))[0];

  const free = jobs?.free ?? 0;
  const cramped = !!jobs && bytes > free;
  const elsewhere = !!jobs?.active;
  const fetchable = isPinned(next.revision) && !life.downloaded;
  const verdict = (): { tone: string; title: string; text: string } => {
    const disk = !jobs
      ? ""
      : life.downloaded
        ? "Its files are already on this machine."
        : cramped
          ? `This machine has ${gigabytes(free)} of disk space free, which is too little for ${gigabytes(bytes)}.`
          : elsewhere
            ? "Another download is running. You can start this one from its page afterwards."
            : `Downloads to this machine, which has ${gigabytes(free)} free.`;
    if (incomplete)
      return { tone: "maybe", title: incomplete, text: "Then you can add it." };
    if (problem)
      return { tone: "bad", title: "SGLang can’t load it", text: problem };
    if (aux)
      return {
        tone: "ok",
        title: "Attach it to a text model after adding it",
        text: disk,
      };
    if (planError)
      return {
        tone: "maybe",
        title: "Couldn’t estimate its memory",
        text: planError,
      };
    if (!plan || pending)
      return {
        tone: "wait",
        title: "Checking where it fits",
        text: "Reading the model’s files and each machine’s free memory.",
      };
    const to = plan.recommendation;
    if (to)
      return {
        tone: to.fits === "yes" ? "ok" : "maybe",
        title: `${to.fits === "yes" ? "Fits" : "May fit"} on ${spotName(to)} with ${memory(needs(to))}, ${to.measured ? "measured" : "an estimate"}`,
        text: disk,
      };
    if (roomiest)
      return {
        tone: "bad",
        title: "Too big for the memory that’s free now",
        text: `It needs about ${memory(needs(roomiest))}, and ${memory(roomiest.available)} is free on ${spotName(roomiest)}. ${disk}`,
      };
    const busy = plan.candidates[0];
    return {
      tone: "maybe",
      title: busy ? "No GPU is free for it now" : "No machine has a GPU for it",
      text: `${busy ? `It needs about ${memory(needs(busy))}. ` : ""}${disk}`,
    };
  };
  const now = verdict();

  async function add(download: boolean) {
    setSaving(true);
    setSaveError("");
    try {
      let saved = next;
      if (
        pin &&
        saved.quantization === "gguf" &&
        saved.tokenizer?.repo &&
        !isPinned(saved.tokenizer.revision)
      ) {
        const t = await inspectRepo(
          saved.tokenizer.repo,
          saved.tokenizer.revision,
        );
        saved = {
          ...saved,
          tokenizer: { ...saved.tokenizer, revision: t.revision },
        };
      }
      await call("cards", { action: "save", id: saved.id, card: saved });
      if (download) {
        setAdded(saved);
        await call("cards", {
          action: "start-download",
          id: saved.id,
          card: saved,
        });
      }
      created(saved);
    } catch (e) {
      setSaveError(reason(e));
    } finally {
      setSaving(false);
    }
  }

  const facts: [string, string][] = info
    ? [
        ["Task", words(info.task) || "Not listed"],
        [
          "Architecture",
          info.architectures?.join(", ") || info.model_type || "Not listed",
        ],
        [
          "Context",
          info.context
            ? info.context.toLocaleString() + " tokens"
            : "Not listed",
        ],
        ...(card.family === "llm" && info.architectures?.length
          ? [["Input", inputs(info, card)] as [string, string]]
          : []),
        [
          "Weights",
          [
            info.bytes ? gigabytes(info.bytes) + " of safetensors" : "",
            info.gguf.length ? plural(info.gguf.length, "GGUF file") : "",
          ]
            .filter(Boolean)
            .join(", ") || "No safetensors or GGUF files",
        ],
        [
          "Access",
          info.gated ? "Gated: accept its terms on Hugging Face" : "Public",
        ],
        [
          "On the Hub",
          [
            info.downloads != null && compact(info.downloads) + " downloads",
            info.likes ? compact(info.likes) + " likes" : "",
            info.modified && "updated " + relative(info.modified),
          ]
            .filter(Boolean)
            .join(", "),
        ],
      ]
    : [];
  const bases = baseModels(info?.tags).filter((b) => b !== repo);

  const blocked = !!idProblem || !!incomplete || !!problem || saving || !!added;
  const Icon =
    now.tone === "ok"
      ? CircleCheck
      : now.tone === "wait"
        ? LoaderCircle
        : TriangleAlert;
  return (
    <div
      className={"page mc add" + (repo && !looking ? " deploy" : "")}
      data-type={kindOf(card.family)}
    >
      <header className="stack">
        <Button variant="ghost" className="mc-back" onClick={back}>
          <ArrowLeft size={15} />
          {backLabel}
        </Button>
        <h1 className="display wrap">
          {card.name.trim() || repo || "New card"}
        </h1>
        {repo && (
          <p className="muted wrap mc-sub">
            <span className="code">{repo}</span>
            {starter
              ? `, a tested card pinned to commit ${shortRevision(starter.revision)}`
              : info?.gated
                ? ", gated: accept its terms on Hugging Face"
                : ""}
          </p>
        )}
      </header>

      {!choice.repo && (
        <form
          className="add-search"
          onSubmit={(e) => {
            e.preventDefault();
            const found = repoOf(typed);
            setFormError(
              found ? "" : "Use a Hugging Face repository in owner/model form.",
            );
            if (found) setRepo(found);
          }}
        >
          <label className="mc-search add-search-field">
            <input
              aria-label="Hugging Face repository"
              placeholder="owner/model"
              className="code"
              value={typed}
              autoFocus
              onChange={(e) => typeRepo(e.target.value)}
            />
          </label>
          <Button type="submit" disabled={!typed.trim() || looking}>
            Look up
          </Button>
        </form>
      )}

      {formError && (
        <p className="bad" role="alert">
          {formError}
        </p>
      )}
      {looking && <Working>Reading {repo} on Hugging Face</Working>}
      {lookError && (
        <div className="add-problem" role="alert">
          <p className="bad wrap">
            Couldn’t read {repo || "it"} from Hugging Face:{" "}
            {lookError.replace(/\.$/, "")}.
          </p>
          <p className="muted">
            Check the repository name. A gated or private repository needs a
            Hugging Face token in Settings. You can still add the card and pin
            it later.
          </p>
        </div>
      )}

      {repo && !looking && (
        <>
          <fieldset className="flow-set" disabled={saving || !!added}>
            <Flow shape={shape} picked={block.id} pick={pick} />
            <div className="flow-panel stack wide">
              <PartPanel
                block={block}
                shape={shape}
                card={card}
                life={life}
                info={info}
                catalog={catalog}
                patch={patch}
                commit={() => {}}
                savedKey=""
                source={(p) =>
                  p.key === "tokenizer" && (
                    <div key={p.key} style={{ maxWidth: 360 }}>
                      <Field label="Tokenizer repository">
                        <input
                          className="in code"
                          placeholder="owner/model"
                          value={card.tokenizer?.repo ?? ""}
                          onChange={(e) =>
                            patch({
                              tokenizer: {
                                revision: card.tokenizer?.revision ?? "main",
                                repo: e.target.value.trim(),
                              },
                            })
                          }
                        />
                      </Field>
                    </div>
                  )
                }
                best={best}
              />
              {block.id === "main" && (
                <Revision
                  revision={card.revision}
                  info={info}
                  pin={pin}
                  set={setPin}
                />
              )}
            </div>
          </fieldset>

          <fieldset className="two" disabled={saving || !!added}>
            <Field label="Name in your library">
              <input
                className="in"
                value={card.name}
                onChange={(e) => patch({ name: e.target.value })}
              />
            </Field>
            <div className="stack tight">
              <Field label="Type">
                <select
                  className="in"
                  value={card.family}
                  onChange={(e) =>
                    patch({
                      family: e.target.value,
                      quantization: "auto",
                      implementation: "auto",
                      folder: defaultFolder(e.target.value, info),
                      builtin_draft: undefined,
                      draft: undefined,
                      adapters: undefined,
                      default_adapter: undefined,
                    })
                  }
                >
                  {Object.entries(catalog.families).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>
              <span className="how-note muted">
                {card.family === guess.family
                  ? guess.reason
                  : `Changed from ${catalog.families[guess.family]}.`}
              </span>
            </div>
          </fieldset>

          <section className="folds" aria-label="More about this model">
            <details open={idProblem ? true : undefined}>
              <summary>Card ID</summary>
              <div className="stack tight fold-body" style={{ maxWidth: 360 }}>
                <Field label="Card ID">
                  <input
                    className="in code"
                    value={card.id}
                    disabled={saving || !!added}
                    aria-invalid={!!idProblem}
                    onChange={(e) => patch({ id: e.target.value.trim() })}
                  />
                </Field>
                <p className={idProblem ? "bad" : "how-note muted"}>
                  {idProblem ||
                    "It can’t change later. Deployments name the model separately."}
                </p>
              </div>
            </details>
            {info && (
              <details>
                <summary>About the repository</summary>
                <dl className="card-facts fold-body">
                  {facts.map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd className="wrap">{value}</dd>
                    </div>
                  ))}
                  {bases.length > 0 && (
                    <div>
                      <dt>Based on</dt>
                      <dd className="code wrap">{bases.join(", ")}</dd>
                    </div>
                  )}
                </dl>
              </details>
            )}
          </section>

          <div className="deploy-bar">
            <div className={"verdict " + now.tone} role="status">
              <Icon
                className={now.tone === "wait" ? "lt-spin" : undefined}
                aria-hidden="true"
              />
              <div className="stack tight">
                <span className="heading">{now.title}</span>
                <span className="muted wrap">{now.text}</span>
              </div>
            </div>
            {saveError && (
              <p className="bad wrap" role="alert">
                {added &&
                  "It’s in your library, but the download didn’t start. "}
                {saveError}
              </p>
            )}
            <div className="row deploy-acts">
              {added && saveError ? (
                <Button variant="primary" onClick={() => created(added)}>
                  Open the model
                </Button>
              ) : fetchable ? (
                <>
                  <Button
                    variant="ghost"
                    disabled={blocked}
                    onClick={() => add(false)}
                  >
                    Add without downloading
                  </Button>
                  <Button
                    variant="primary"
                    disabled={blocked || cramped || elsewhere}
                    onClick={() => add(true)}
                  >
                    {saving
                      ? "Adding…"
                      : "Add and get " + (gigabytes(bytes) || "its files")}
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  disabled={blocked}
                  onClick={() => add(false)}
                >
                  {saving ? "Adding…" : "Add to library"}
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** Whether the card keeps the commit its branch points to now. */
function Revision({
  revision,
  info,
  pin,
  set,
}: {
  revision: string;
  info?: HubInfo;
  pin: boolean;
  set: (pin: boolean) => void;
}) {
  if (isPinned(revision))
    return (
      <p className="muted">
        Pinned to commit <span className="code">{shortRevision(revision)}</span>
        , so every machine gets the same weights.
      </p>
    );
  if (!info)
    return (
      <p className="muted">
        Follows <span className="code">{revision}</span>. Pin it from the
        model’s page once Hugging Face can be reached.
      </p>
    );
  return (
    <label className="check">
      <input
        type="checkbox"
        checked={pin}
        onChange={(e) => set(e.target.checked)}
      />
      <span>
        Pin to commit{" "}
        <span className="code">{shortRevision(info.revision)}</span>, what{" "}
        {revision} points to now.{" "}
        <span className="muted">
          Every machine gets the same weights, and you can download in advance.
        </span>
      </span>
    </label>
  );
}
