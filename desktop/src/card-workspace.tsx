// One model card: what it is, how far along it is (pinned, downloaded,
// serving) with the one thing to do next, then its checkpoints, settings and
// deployments on one page with a section rail. Settings save as they change.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Check, ChevronDown } from "lucide-react";
import {
  call,
  gpuList,
  plural,
  reason,
  short,
  size,
  type App,
  type ModelCard,
  type Worker,
} from "./data";
import {
  AdapterFields,
  DraftFields,
  FolderField,
  MediaFields,
  SpeculationFields,
  WeightFields,
  incomplete,
  type Patch,
} from "./card-editor";
import { CardAPI } from "./card-api";
import { WorkerRow } from "./models";
import { Button, Confirm, Copy, Field, State, Working } from "./ui";
import {
  ACTIVE,
  JOB_WORDS,
  PARTIAL,
  Track,
  auxiliary,
  checkpoints,
  gigabytes,
  inspectRepo,
  isPinned,
  lifeOf,
  ggufName,
  shortRevision,
  unloadable,
  useJobs,
  type Catalog,
  type Checkpoint,
  type HubInfo,
  type Job,
  type Life,
} from "./lifecycle";

export type CardTab = "Deployment";
type Key =
  | "checkpoints"
  | "settings"
  | "adapters"
  | "speculation"
  | "used"
  | "deployments"
  | "performance"
  | "logs"
  | "api"
  | "card";
const SPECIAL = ["omni", "tts", "asr", "audio"];
const keyOf = (w: Worker) => w.node + "/" + w.id;
const time = (ms: number) => new Date(ms).toLocaleString();
const number = (value?: number | null, unit = "") =>
  value == null
    ? "Not measured"
    : new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(
        value,
      ) + unit;
const words = (task = "") =>
  task ? task[0].toUpperCase() + task.slice(1).replace(/-/g, " ") : "";
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

type WorkerDetails = {
  revision?: string;
  previous?: { revision: string; bytes: number };
  bytes?: number;
  rate?: number;
  length?: number;
  startup?: string;
  failed_startup?: string;
  deployment_error?: string;
  errors?: { at: number; http_status: number }[];
  benchmark?: Sample;
};
type Sample = {
  at?: number;
  save_failed?: boolean;
  revision: string;
  elapsed_ms: number;
  first_text_ms: number | null;
  output_tokens: number;
  tokens_per_second: number | null;
  status: string;
};

/** A worker detail, read when `enabled` and again every `poll` ms if given. */
function useDetail(
  worker: Worker | undefined,
  cardId: string,
  detail: string,
  enabled: boolean,
  poll = 0,
) {
  const [state, setState] = useState<{
    key: string;
    data?: WorkerDetails;
    error?: string;
  }>();
  const key = worker
    ? [
        detail,
        keyOf(worker),
        worker.instance ?? "",
        worker.revision,
        worker.state,
      ].join("/")
    : "";
  const live = !!worker?.online && enabled;
  useEffect(() => {
    if (!worker || !live) return;
    const { node, id } = worker;
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const data = await call("worker-details", {
          node,
          id,
          card_id: cardId,
          detail,
        });
        if (!stale) setState({ key, data });
      } catch (e) {
        if (!stale) setState({ key, error: reason(e) });
      } finally {
        if (!stale && poll) timer = setTimeout(update, poll);
      }
    }
    update();
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [key, live]);
  return state?.key === key ? state : undefined;
}

export function CardWorkspace(
  app: App & { cardId: string; initialTab?: CardTab },
) {
  const { go, peers, status, cardId, initialTab } = app;
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, warn] = useState("");
  const [notice, notify] = useState("");
  const [busy, wait] = useState(false);
  const [hub, setHub] = useState<{
    source: string;
    info?: HubInfo;
    error?: string;
  }>();
  const [selection, setSelection] = useState("");
  const [deleting, confirmDelete] = useState(false);
  const [cancelling, confirmCancel] = useState(false);
  const catalogRef = useRef<Catalog | undefined>(undefined);
  catalogRef.current = catalog;
  const load = () =>
    call("cards")
      .then(setCatalog)
      .catch((e) => warn(reason(e)));
  const { jobs, setJobs, refresh } = useJobs(load);
  useEffect(() => {
    load();
  }, [cardId]);

  const saved = catalog?.cards.find((c) => c.id === cardId);
  const all = useMemo(() => peers.flatMap((p) => p.workers), [peers]);
  const life = saved && catalog && lifeOf(saved, catalog, all, jobs?.jobs);

  // The card as edited. Each change saves against the card as last saved.
  const [edited, setDraft] = useState<ModelCard>();
  const draftRef = useRef<ModelCard | undefined>(undefined);
  const savedRef = useRef<ModelCard | undefined>(undefined);
  const queue = useRef(Promise.resolve());
  const [unsaved, setUnsaved] = useState("");
  const savedKey = JSON.stringify(saved ?? null);
  useEffect(() => {
    if (!saved) return;
    savedRef.current = saved;
    draftRef.current = saved;
    setDraft(saved);
    setUnsaved("");
  }, [savedKey]);
  useEffect(() => {
    if (notice !== "Saved") return;
    const timer = setTimeout(() => notify(""), 2500);
    return () => clearTimeout(timer);
  }, [notice]);

  const patch: Patch = (changes, typing) => {
    const next = { ...draftRef.current!, ...changes };
    draftRef.current = next;
    setDraft(next);
    if (!typing) commit();
  };
  function commit() {
    const problem = incomplete(draftRef.current!);
    setUnsaved(problem);
    if (problem) return;
    queue.current = queue.current.then(async () => {
      const card = draftRef.current!;
      const previous = savedRef.current!;
      if (JSON.stringify(card) === JSON.stringify(previous)) return;
      warn("");
      try {
        const result: Catalog = await call("cards", {
          action: "save",
          id: card.id,
          card,
          previous,
        });
        savedRef.current = result.cards.find((c) => c.id === cardId);
        // Attached adapters and drafts this peer doesn't have yet.
        const absent = (c: ModelCard, from: Catalog) =>
          checkpoints(c, from)
            .filter((p) => !p.own && !p.missing && !p.stored)
            .map((p) => p.card?.name ?? p.repo);
        const before = catalogRef.current
          ? absent(previous, catalogRef.current)
          : [];
        const added = savedRef.current
          ? absent(savedRef.current, result).filter((n) => !before.includes(n))
          : [];
        // Only changes to which files a card needs leave it undownloaded.
        notify(
          catalogRef.current?.cache[cardId] && result.cache[cardId] === false
            ? "Saved. These settings need weights this peer hasn’t downloaded."
            : added.length
              ? `Saved. ${added.join(" and ")} ${added.length === 1 ? "isn’t" : "aren’t"} on this peer yet, so deploying here downloads ${added.length === 1 ? "it" : "them"} first.`
              : "Saved",
        );
        setCatalog(result);
      } catch (e) {
        warn(reason(e));
        draftRef.current = savedRef.current;
        setDraft(savedRef.current);
      }
    });
  }

  const source = saved && saved.repo + "@" + saved.revision;
  useEffect(() => {
    if (!saved || !source) return;
    let stale = false;
    inspectRepo(saved.repo, saved.revision)
      .then((info) => !stale && setHub({ source, info }))
      .catch((e) => !stale && setHub({ source, error: reason(e) }));
    return () => {
      stale = true;
    };
  }, [source]);
  const info = hub?.source === source ? hub?.info : undefined;

  const deployments = life?.deployments ?? [];
  const worker =
    deployments.find((w) => keyOf(w) === selection) ??
    deployments.find((w) => w.online && w.state === "ready") ??
    deployments.find((w) => w.online) ??
    deployments[0];

  // Sections, the rail that follows them, and which are on screen.
  const page = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState<Key>("checkpoints");
  const [visible, setVisible] = useState<Set<string>>(new Set());
  const sections = saved && life ? sectionsOf(saved, life) : [];
  // Sections exist once the card has loaded; the effects below wait for them.
  const sectionKey = sections.map((s) => s[0]).join();
  useEffect(() => {
    const scroller = page.current?.closest(".main");
    if (!scroller || !sections.length) return;
    const els = sections
      .map(([k]) => document.getElementById("card-" + k))
      .filter(Boolean) as HTMLElement[];
    const onScroll = () => {
      const top = scroller.getBoundingClientRect().top + 96;
      let now = sections[0][0];
      for (const el of els)
        if (el.getBoundingClientRect().top <= top) now = el.id.slice(5) as Key;
      if (
        scroller.scrollTop + scroller.clientHeight >=
        scroller.scrollHeight - 4
      ) {
        const shown = els.filter(
          (el) =>
            el.getBoundingClientRect().top <
            scroller.getBoundingClientRect().bottom,
        );
        if (shown.length) now = shown.at(-1)!.id.slice(5) as Key;
      }
      setCurrent(now);
    };
    const seen = new IntersectionObserver(
      (entries) =>
        setVisible((old) => {
          const next = new Set(old);
          for (const e of entries)
            if (e.isIntersecting) next.add(e.target.id.slice(5));
            else next.delete(e.target.id.slice(5));
          return next;
        }),
      { root: scroller },
    );
    els.forEach((el) => seen.observe(el));
    scroller.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => {
      seen.disconnect();
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [sectionKey, !!catalog]);
  function jump(key: Key) {
    document.getElementById("card-" + key)?.scrollIntoView({
      behavior: reduced() ? "auto" : "smooth",
      block: "start",
    });
    setCurrent(key);
  }
  const arrived = useRef(false);
  useEffect(() => {
    if (initialTab === "Deployment" && sectionKey && !arrived.current) {
      arrived.current = true;
      document
        .getElementById("card-deployments")
        ?.scrollIntoView({ block: "start" });
    }
  }, [sectionKey]);

  const weights = useDetail(worker, cardId, "weights", !!worker);
  const performance = useDetail(
    worker,
    cardId,
    "performance",
    visible.has("performance"),
  );
  const logs = useDetail(worker, cardId, "logs", visible.has("logs"), 4000);
  const speculation = useDetail(
    worker,
    cardId,
    "speculation",
    visible.has("speculation") &&
      !!(worker?.card?.draft || worker?.card?.builtin_draft),
    4000,
  );

  async function act(action: string, data: object = {}) {
    if (!saved) return;
    wait(true);
    warn("");
    try {
      const value = await call("cards", {
        action,
        id: saved.id,
        card: saved,
        previous: saved,
        ...data,
      });
      if (action === "delete") go("Library");
      else if (
        ["pause-download", "cancel-download", "resume-download"].includes(
          action,
        )
      ) {
        if (value.jobs) setJobs(value);
        refresh();
      } else if (action === "start-download") refresh();
      return value;
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }
  /** Downloads an attached adapter or draft, from its own card. */
  async function downloadPart(part: ModelCard) {
    wait(true);
    warn("");
    try {
      await call("cards", {
        action: "start-download",
        id: part.id,
        card: part,
      });
      refresh();
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }
  async function deploy(existing?: Worker) {
    const value = await act("resolve");
    if (value) go("Deploy", { card: value, worker: existing, cardId });
  }
  const jobAct = (action: string) =>
    life?.job &&
    act(action, { id: life.job.key, card: undefined, previous: undefined });

  /** Pins each checkpoint to the commit its branch or tag points to now. */
  async function pin(parts: Checkpoint[]) {
    if (!savedRef.current) return;
    wait(true);
    warn("");
    try {
      let main = { ...savedRef.current };
      let changed = false;
      for (const p of parts) {
        const found = await inspectRepo(p.repo, p.revision);
        if (p.key === "target") {
          main.revision = found.revision;
          changed = true;
        } else if (p.key === "tokenizer" && main.tokenizer) {
          main = {
            ...main,
            tokenizer: { ...main.tokenizer, revision: found.revision },
          };
          changed = true;
        } else if (p.card)
          await call("cards", {
            action: "save",
            id: p.card.id,
            card: { ...p.card, revision: found.revision },
            previous: p.card,
          });
      }
      if (changed)
        setCatalog(
          await call("cards", {
            action: "save",
            id: main.id,
            card: main,
            previous: savedRef.current,
          }),
        );
      else await load();
      notify(parts.length > 1 ? "Pinned every checkpoint" : "Pinned");
    } catch (e) {
      warn(reason(e));
      load();
    } finally {
      wait(false);
    }
  }

  /** Attaches this adapter or draft to another card, or detaches it. */
  async function attach(target: ModelCard, on: boolean) {
    if (!saved) return;
    const next = { ...target };
    if (saved.family === "draft") next.draft = on ? saved.id : "";
    else {
      const adapters = (target.adapters ?? []).filter((id) => id !== saved.id);
      next.adapters = on ? [...adapters, saved.id] : adapters;
      if (!next.adapters.includes(next.default_adapter ?? ""))
        next.default_adapter = "";
    }
    wait(true);
    warn("");
    try {
      setCatalog(
        await call("cards", {
          action: "save",
          id: target.id,
          card: next,
          previous: target,
        }),
      );
      notify(
        on ? `Attached to ${target.name}` : `Detached from ${target.name}`,
      );
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }

  const picker = deployments.length > 1 && worker && (
    <Field label="Deployment">
      <select
        className="in"
        value={keyOf(worker)}
        onChange={(e) => setSelection(e.target.value)}
      >
        {deployments.map((w) => (
          <option key={keyOf(w)} value={keyOf(w)}>
            {w.id} on peer {short(w.node)}, {w.online ? w.state : "offline"}
          </option>
        ))}
      </select>
    </Field>
  );

  if (!catalog)
    return (
      <div className="page card-page" ref={page}>
        {error ? (
          <p className="bad wrap" role="alert">
            {error}
          </p>
        ) : (
          <Working>Opening model card</Working>
        )}
      </div>
    );
  if (!saved || !life)
    return (
      <div className="page card-page" ref={page}>
        <Button
          variant="ghost"
          className="library-back"
          onClick={() => go("Library")}
        >
          <ArrowLeft size={15} />
          Model library
        </Button>
        <p>This card isn’t in the library any more.</p>
      </div>
    );

  const draft = edited && edited.id === saved.id ? edited : saved;
  // The folders of its repository an adapter or draft card can load.
  const folders =
    saved.family === "lora"
      ? (info?.adapter_folders ?? [])
      : saved.family === "draft"
        ? [
            ...(info?.architectures?.length ? [""] : []),
            ...(info?.model_folders ?? []),
          ]
        : [];
  const loras = catalog.cards.filter((c) => c.family === "lora");
  const drafts = catalog.cards.filter((c) => c.family === "draft");
  const targets = catalog.cards.filter((c) => c.family === "llm");
  // Whether the deployed model takes images, from its checkpoint.
  const vision =
    saved.family === "llm" && !!info?.vision && saved.quantization !== "gguf";
  const facts = [
    info?.architectures?.join(", ") || info?.model_type,
    info?.context && `${info.context.toLocaleString()}-token context`,
    vision && "reads images",
    catalog.cached_bytes?.[cardId]
      ? `${gigabytes(catalog.cached_bytes[cardId])} downloaded`
      : info?.bytes
        ? `${gigabytes(info.bytes)} of safetensors`
        : "",
    info?.gated && "gated on Hugging Face",
  ].filter(Boolean) as string[];

  return (
    <div className="page card-page" ref={page}>
      <Button
        variant="ghost"
        className="library-back"
        onClick={() => go("Library")}
      >
        <ArrowLeft size={15} />
        Model library
      </Button>
      {error && (
        <div className="bad wrap card-alert" role="alert">
          {error}
        </div>
      )}

      <header className="card-hero">
        <div className="card-title">
          <div className="card-kicker">
            <label className="card-family">
              <select
                aria-label="Model family"
                value={draft.family}
                onChange={(e) =>
                  patch({
                    family: e.target.value,
                    quantization: "auto",
                    implementation: "auto",
                  })
                }
              >
                {Object.entries(catalog.families).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
              <ChevronDown size={14} aria-hidden="true" />
            </label>
            {info?.task && <span className="muted">{words(info.task)}</span>}
          </div>
          <input
            className="card-name display"
            aria-label="Card name"
            value={draft.name}
            spellCheck={false}
            onChange={(e) => patch({ name: e.target.value }, true)}
            onBlur={commit}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
          <div className="card-source">
            <span className="code wrap">{saved.repo}</span>
            <span
              className={
                "code" + (isPinned(saved.revision) ? " muted" : " card-branch")
              }
            >
              {isPinned(saved.revision)
                ? shortRevision(saved.revision)
                : "follows " + saved.revision}
            </span>
            <Copy
              ghost
              text={`https://huggingface.co/${saved.repo}`}
              label="Copy link"
            />
          </div>
          {facts.length > 0 && (
            <p className="muted card-facts-line">
              {capitalize(facts.join(", "))}.
            </p>
          )}
          {hub?.error && hub.source === source && (
            <p className="muted card-facts-line">
              Couldn’t read it from Hugging Face: {hub.error.replace(/\.$/, "")}
              .
            </p>
          )}
          <p className="card-saved" role="status" aria-live="polite">
            {unsaved ? (
              <span className="warn">Not saved. {unsaved}</span>
            ) : (
              notice
            )}
          </p>
        </div>
        <Plate
          life={life}
          card={saved}
          info={info}
          busy={busy}
          deploy={() => deploy()}
          download={() => act("start-download")}
          pin={() => pin(life.unpinned)}
          tryIt={(w) => go("Conversations", { worker: w })}
          jump={jump}
          pause={() => jobAct("pause-download")}
          resume={() => jobAct("resume-download")}
          cancel={() => confirmCancel(true)}
          blocked={!!jobs?.active && jobs.active !== life.job?.key}
          open={(c) => go("Card", { cardId: c.id })}
        />
      </header>

      <div className="card-body">
        <nav className="card-rail" aria-label="Card sections">
          {sections.map(([key, label, badge]) => (
            <a
              key={key}
              href={"#card-" + key}
              aria-current={current === key ? "true" : undefined}
              onClick={(e) => {
                e.preventDefault();
                jump(key);
              }}
            >
              {label}
              {badge && <span className="card-rail-badge">{badge}</span>}
            </a>
          ))}
        </nav>

        <div className="card-sections">
          <CardSection
            id="checkpoints"
            title="Checkpoints"
            note={
              life.aux
                ? "Download it to this peer now, or let the cards it’s attached to download it when they deploy."
                : "The model downloads with this card. Attached adapters and drafts download from their own cards, or when the model deploys. Pinned commits make each peer get the same weights."
            }
          >
            <ul className="checkpoints">
              {life.parts.map((p) => (
                <CheckpointRow
                  key={p.key}
                  part={p}
                  aux={life.aux}
                  busy={busy}
                  job={
                    p.card && !p.own
                      ? jobs?.jobs.find(
                          (j) =>
                            j.card_id === p.card!.id &&
                            !["cancelled", "completed"].includes(j.state),
                        )
                      : undefined
                  }
                  download={
                    p.card && !p.own ? () => downloadPart(p.card!) : undefined
                  }
                  blocked={!!jobs?.active}
                  pin={() => pin([p])}
                  open={(c) => go("Card", { cardId: c.id })}
                  change={(repo, revision) =>
                    p.key === "tokenizer"
                      ? patch({ tokenizer: { repo, revision } })
                      : patch({ repo, revision })
                  }
                  remove={() =>
                    patch(
                      p.role === "Draft"
                        ? { draft: "" }
                        : {
                            adapters: (draft.adapters ?? []).filter(
                              (id) => id !== p.missing,
                            ),
                            default_adapter:
                              draft.default_adapter === p.missing
                                ? ""
                                : draft.default_adapter,
                          },
                    )
                  }
                />
              ))}
            </ul>
            {life.aux &&
              (folders.length > 1 ||
                (folders.length > 0 &&
                  !folders.includes(draft.folder ?? ""))) && (
                <div style={{ maxWidth: 360 }}>
                  <FolderField card={draft} patch={patch} choices={folders} />
                </div>
              )}
            {weights?.data?.revision &&
              worker &&
              weights.data.revision !== saved.revision &&
              isPinned(saved.revision) && (
                <p className="warn">
                  {worker.id} runs commit {shortRevision(weights.data.revision)}
                  . Deploy again to use the card’s commit.
                </p>
              )}
          </CardSection>

          {sections.some((s) => s[0] === "settings") && (
            <CardSection
              id="settings"
              title={
                draft.family === "draft"
                  ? "Draft settings"
                  : draft.family === "diffusion-media"
                    ? "Output"
                    : "Weights"
              }
            >
              {draft.family === "draft" ? (
                <DraftFields card={draft} patch={patch} />
              ) : draft.family === "diffusion-media" ? (
                <MediaFields card={draft} patch={patch} />
              ) : (
                <WeightFields
                  card={draft}
                  patch={patch}
                  commit={commit}
                  info={info}
                />
              )}
            </CardSection>
          )}

          {sections.some((s) => s[0] === "adapters") && (
            <CardSection
              id="adapters"
              title="Adapters"
              note="LoRA cards that load with this model. Requests pick one with model:adapter."
            >
              {loras.length ? (
                <AdapterFields
                  key={savedKey}
                  card={draft}
                  patch={patch}
                  commit={commit}
                  loras={loras}
                />
              ) : (
                <EmptyNote
                  text="There are no LoRA cards in the library yet."
                  action="Add a LoRA adapter"
                  onClick={() => go("Library", { add: true, family: "lora" })}
                />
              )}
              {worker?.online &&
                JSON.stringify(worker.card?.adapters ?? []) !==
                  JSON.stringify(saved.adapters ?? []) && (
                  <p className="warn">
                    {worker.id} loads{" "}
                    {worker.card?.adapters?.length
                      ? worker.card.adapters.join(", ")
                      : "no adapters"}
                    . Deploy again to load these.
                  </p>
                )}
            </CardSection>
          )}

          {sections.some((s) => s[0] === "speculation") && (
            <CardSection
              id="speculation"
              title="Speculation"
              note="A draft model proposes tokens for this one to verify, which can speed up generation."
            >
              {drafts.length || info?.drafts?.length || draft.builtin_draft ? (
                <SpeculationFields
                  card={draft}
                  patch={patch}
                  drafts={drafts}
                  builtins={info?.drafts ?? []}
                />
              ) : (
                <EmptyNote
                  text="There are no draft cards in the library yet."
                  action="Add a draft model"
                  onClick={() => go("Library", { add: true, family: "draft" })}
                />
              )}
              {(worker?.card?.draft || worker?.card?.builtin_draft) &&
                (speculation?.data?.rate != null ? (
                  <dl className="card-facts">
                    <Fact label="Draft tokens accepted">
                      {number(speculation.data.rate * 100, "%")}
                    </Fact>
                    <Fact label="Tokens per verification">
                      {number(speculation.data.length)}
                    </Fact>
                  </dl>
                ) : (
                  <p className="muted">
                    Acceptance appears here once {worker.id} reports speculative
                    decoding.
                  </p>
                ))}
            </CardSection>
          )}

          {life.aux ? (
            <CardSection
              id="used"
              title="Used by"
              note={
                saved.family === "draft"
                  ? "Language and vision-language cards that speculate with this draft."
                  : "Language and vision-language cards that load this adapter."
              }
            >
              {life.attachedTo.length > 0 && (
                <ul className="checkpoints">
                  {life.attachedTo.map((c) => (
                    <li key={c.id} className="checkpoint">
                      <span className="checkpoint-mark done">
                        <Check size={13} />
                      </span>
                      <div className="checkpoint-what">
                        <button
                          type="button"
                          className="link"
                          onClick={() => go("Card", { cardId: c.id })}
                        >
                          {c.name}
                        </button>
                        <span className="code muted wrap">{c.repo}</span>
                      </div>
                      <span />
                      <div className="checkpoint-act">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => attach(c, false)}
                        >
                          Detach
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <Attach
                targets={targets.filter((c) => !life.attachedTo.includes(c))}
                draft={saved.family === "draft"}
                busy={busy}
                catalog={catalog}
                attach={(c) => attach(c, true)}
              />
            </CardSection>
          ) : (
            <CardSection
              id="deployments"
              title="Deployments"
              action={
                <Button
                  disabled={busy || life.broken.length > 0}
                  onClick={() => deploy()}
                >
                  Deploy
                </Button>
              }
            >
              {!deployments.length && (
                <p className="muted">
                  Not deployed. Deploy picks a peer and GPUs, and checks that
                  the model fits.
                </p>
              )}
              {deployments.map((w) => (
                <div key={keyOf(w)} className="deployment">
                  <WorkerRow w={w} app={app} />
                  <dl className="card-facts">
                    <Fact label="Runtime">
                      {w.image ||
                        [
                          w.engine === "omni" ? "SGLang Omni" : "SGLang",
                          w.sglang_version,
                          w.runtime,
                        ]
                          .filter(Boolean)
                          .join(" ")}
                    </Fact>
                    <Fact label="GPUs">
                      {w.gpus.length ? gpuList(w.gpus) : "None"}
                    </Fact>
                    <Fact label="Context">
                      {number(w.tuning?.context_length, " tokens")}
                    </Fact>
                    <Fact label="Requests at once">{number(w.capacity)}</Fact>
                  </dl>
                  {w.managed && !w.members && w.online && (
                    <div>
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => deploy(w)}
                      >
                        Change settings
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </CardSection>
          )}

          {sections.some((s) => s[0] === "performance") && worker && (
            <CardSection id="performance" title="Performance" action={picker}>
              <dl className="card-facts">
                <Fact label="Status">
                  {worker.online ? (
                    <State value={worker.state} />
                  ) : (
                    "Peer offline"
                  )}
                </Fact>
                <Fact label="Active requests">
                  {worker.online && worker.chat_capable !== false
                    ? `${worker.active} of ${worker.capacity}`
                    : "Not measured"}
                </Fact>
                <Fact label="GPU use">
                  {(worker.online
                    ? (
                        peers.find((p) => p.id === worker.node)?.hardware
                          ?.gpus ?? []
                      )
                        .filter((g: { index: number }) =>
                          worker.gpus.includes(g.index),
                        )
                        .map(
                          (g: { index: number; util: number }) =>
                            `GPU ${g.index} at ${number(g.util, "%")}`,
                        )
                        .join(", ")
                    : "") || "Not measured"}
                </Fact>
                <Fact label="Memory peak">
                  {worker.performance?.peak_mib
                    ? size(worker.performance.peak_mib * 1024 ** 2)
                    : "Not measured"}
                </Fact>
              </dl>
              <h3 className="heading">Requests through the gateway</h3>
              <PerformanceTable worker={worker} />
              <Benchmark
                worker={worker}
                cardId={cardId}
                stored={performance?.data?.benchmark}
                warn={warn}
              />
            </CardSection>
          )}

          {sections.some((s) => s[0] === "logs") && worker && (
            <CardSection id="logs" title="Logs" action={picker}>
              {!worker.online ? (
                <p className="muted">Peer {short(worker.node)} is offline.</p>
              ) : logs?.error ? (
                <p className="bad" role="alert">
                  {logs.error}
                </p>
              ) : !logs ? (
                <Working>Reading the worker log</Working>
              ) : (
                <>
                  {logs.data?.deployment_error && (
                    <p className="bad wrap">{logs.data.deployment_error}</p>
                  )}
                  {logs.data?.failed_startup && (
                    <Log
                      title="Last failed launch"
                      text={logs.data.failed_startup}
                    />
                  )}
                  {logs.data?.startup && (
                    <Log title="Worker log" text={logs.data.startup} />
                  )}
                  {!logs.data?.startup && !logs.data?.failed_startup && (
                    <p className="muted">This deployment has no worker log.</p>
                  )}
                  <h3 className="heading">Recent failed requests</h3>
                  {logs.data?.errors?.length ? (
                    <ul className="stack">
                      {[...logs.data.errors].reverse().map((event, i) => (
                        <li key={event.at + "-" + i} className="numeric">
                          {time(event.at)}{" "}
                          {event.http_status
                            ? `HTTP ${event.http_status}`
                            : "Generation failed"}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">None since this worker started.</p>
                  )}
                </>
              )}
            </CardSection>
          )}

          {sections.some((s) => s[0] === "api") && (
            <CardSection id="api" title="API" action={picker}>
              <CardAPI
                card={saved}
                worker={worker}
                port={status.options.port}
                vision={vision}
              />
            </CardSection>
          )}

          <CardSection id="card" title="Card">
            <dl className="card-facts">
              <Fact label="Card ID">
                <span className="code">{saved.id}</span>
              </Fact>
              <Fact label="Family">{catalog.families[saved.family]}</Fact>
            </dl>
            <div className="row">
              <Button
                variant="ghost"
                disabled={busy || life.attachedTo.length > 0}
                onClick={() => confirmDelete(true)}
              >
                Delete card
              </Button>
              <span className="muted">
                {life.attachedTo.length
                  ? `Detach it from ${life.attachedTo.map((c) => c.name).join(", ")} first.`
                  : "Downloaded weights stay on this peer until you remove them in the library."}
              </span>
            </div>
          </CardSection>
        </div>
      </div>

      {deleting && (
        <Confirm
          title={`Delete ${saved.name}?`}
          keep="Keep card"
          action="Delete card"
          onClose={() => confirmDelete(false)}
          onConfirm={() => {
            confirmDelete(false);
            act("delete");
          }}
        >
          {deployments.length
            ? "Running workers keep serving, but you can’t change their settings from this card again."
            : "You can add it again from Hugging Face later."}
        </Confirm>
      )}
      {cancelling && life.job && (
        <Confirm
          title="Cancel this download?"
          keep="Keep downloading"
          action="Cancel download"
          onClose={() => confirmCancel(false)}
          onConfirm={() => {
            confirmCancel(false);
            jobAct("cancel-download");
          }}
        >
          The partial files are deleted. Downloading again starts from the
          beginning.
        </Confirm>
      )}
    </div>
  );
}

const capitalize = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

function sectionsOf(card: ModelCard, life: Life): [Key, string, string?][] {
  const list: [Key, string, string?][] = [];
  const pinned = life.parts.filter(
    (p) => !p.missing && isPinned(p.revision),
  ).length;
  list.push([
    "checkpoints",
    "Checkpoints",
    life.parts.length > 1 || !life.pinned
      ? `${pinned}/${life.parts.length}`
      : undefined,
  ]);
  if (!SPECIAL.includes(card.family) && card.family !== "lora")
    list.push([
      "settings",
      card.family === "draft"
        ? "Draft settings"
        : card.family === "diffusion-media"
          ? "Output"
          : "Weights",
    ]);
  if (card.family === "llm")
    list.push([
      "adapters",
      "Adapters",
      card.adapters?.length ? String(card.adapters.length) : undefined,
    ]);
  if (card.family === "llm") list.push(["speculation", "Speculation"]);
  if (life.aux)
    list.push([
      "used",
      "Used by",
      life.attachedTo.length ? String(life.attachedTo.length) : undefined,
    ]);
  else {
    list.push([
      "deployments",
      "Deployments",
      life.deployments.length ? String(life.deployments.length) : undefined,
    ]);
    if (life.deployments.length) {
      list.push(["performance", "Performance"]);
      list.push(["logs", "Logs"]);
    }
    list.push(["api", "API"]);
  }
  list.push(["card", "Card"]);
  return list;
}

function CardSection({
  id,
  title,
  note,
  action,
  children,
}: {
  id: Key;
  title: string;
  note?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      className="card-section"
      id={"card-" + id}
      aria-labelledby={"card-" + id + "-h"}
    >
      <div className="card-section-head">
        <div className="stack tight grow">
          <h2 className="title" id={"card-" + id + "-h"}>
            {title}
          </h2>
          {note && <p className="muted">{note}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className="wrap">{children}</dd>
    </div>
  );
}

function EmptyNote({
  text,
  action,
  onClick,
}: {
  text: string;
  action: string;
  onClick: () => void;
}) {
  return (
    <div className="row">
      <span className="muted">{text}</span>
      <Button size="sm" onClick={onClick}>
        {action}
      </Button>
    </div>
  );
}

/** The card's state in a sentence, its stages, and the next thing to do. */
function Plate({
  life,
  card,
  info,
  busy,
  blocked,
  deploy,
  download,
  pin,
  tryIt,
  jump,
  pause,
  resume,
  cancel,
  open,
}: {
  life: Life;
  card: ModelCard;
  info?: HubInfo;
  busy: boolean;
  blocked: boolean;
  deploy: () => void;
  download: () => void;
  pin: () => void;
  tryIt: (w: Worker) => void;
  jump: (key: Key) => void;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
  open: (c: ModelCard) => void;
}) {
  const job = life.job;
  const problem = life.aux ? unloadable(card, info) : "";
  const names = (ws: Worker[]) => [...new Set(ws.map((w) => w.id))].join(", ");
  const peerCount = (ws: Worker[]) =>
    plural(new Set(ws.map((w) => w.node)).size, "peer");
  const btn = (
    label: string,
    onClick: () => void,
    primary = false,
    disabled = false,
  ) => (
    <Button
      variant={primary ? "primary" : "secondary"}
      disabled={busy || disabled}
      onClick={onClick}
    >
      {label}
    </Button>
  );
  const commit =
    life.unpinned.length === 1 && life.unpinned[0].key === "target" && info
      ? shortRevision(info.revision)
      : "";
  const pinLabel = commit
    ? "Pin to " + commit
    : life.unpinned.length > 1
      ? "Pin every checkpoint"
      : "Pin";
  let head: string;
  let text: ReactNode;
  let actions: ReactNode;
  // A download in progress, or one that stopped before it finished.
  let progress: [string, ReactNode, ReactNode] | undefined;
  if (job && ACTIVE.includes(job.state))
    progress = [
      JOB_WORDS[job.state],
      job.total
        ? `${gigabytes(job.bytes) || "0 KB"} of ${gigabytes(job.total)} on this peer.`
        : "Reading the checkpoint list from Hugging Face.",
      <>
        {["starting", "downloading"].includes(job.state) &&
          btn("Pause", pause, true)}
        {job.state !== "cancelling" && (
          <Button variant="ghost" disabled={busy} onClick={cancel}>
            Cancel
          </Button>
        )}
      </>,
    ];
  else if (job && PARTIAL.includes(job.state) && !life.downloaded)
    progress = [
      "Download " + JOB_WORDS[job.state].toLowerCase(),
      job.error
        ? job.error
        : `${gigabytes(job.bytes) || "Nothing"} of ${gigabytes(job.total) || "its weights"} is on this peer. Resume to fetch the rest.`,
      <>
        {btn("Resume", resume, true, blocked)}
        <Button variant="ghost" disabled={busy} onClick={cancel}>
          Cancel
        </Button>
      </>,
    ];

  if (life.broken.length) {
    const p = life.broken[0];
    head = "Missing a part";
    text = (
      <>
        It names the {p.role.toLowerCase()} card{" "}
        <span className="code">{p.missing}</span>, which isn’t in the library.
        Remove it, or add that card again.
      </>
    );
    actions = btn("Show checkpoints", () => jump("checkpoints"), true);
  } else if (life.aux) {
    const used = life.serving;
    if (!life.pinned) {
      head = "Not pinned";
      text = (
        <>
          It follows <span className="code">{card.revision}</span>, so the
          weights can change between deployments. Pin it to the commit that
          branch points to now.
        </>
      );
      actions = btn(pinLabel, pin, true);
    } else if (problem) {
      head = "SGLang can’t load it";
      text = problem;
      actions = life.attachedTo.length
        ? btn("Detach from cards", () => jump("used"), true)
        : null;
    } else if (progress) {
      [head, text, actions] = progress;
    } else if (used.length) {
      head = "Loaded";
      text = `${names(used)} ${used.length === 1 ? "loads" : "load"} it on ${peerCount(used)}.`;
      actions = null;
    } else if (life.attachedTo.length) {
      head = "Attached";
      text = `${life.attachedTo.map((c) => c.name).join(", ")} ${life.attachedTo.length === 1 ? "loads" : "load"} it once deployed.`;
      actions = (
        <>
          {btn(
            "Open " + life.attachedTo[0].name,
            () => open(life.attachedTo[0]),
            true,
          )}
          {!life.downloaded &&
            btn("Download to this peer", download, false, blocked)}
        </>
      );
    } else {
      head = "Not attached";
      text =
        card.family === "draft"
          ? "Pick a language or vision-language card to speculate with it."
          : "Pick a language or vision-language card to load it.";
      actions = (
        <>
          {btn("Attach to a model", () => jump("used"), true)}
          {!life.downloaded &&
            btn("Download to this peer", download, false, blocked)}
        </>
      );
    }
  } else if (life.serving.length) {
    const ready = life.serving.find((w) => w.chat_capable !== false);
    head = "Serving";
    text = (
      <>
        Apps call it as <span className="code">{names(life.serving)}</span> on{" "}
        {peerCount(life.serving)}.
      </>
    );
    actions = (
      <>
        {ready
          ? btn("Try it", () => tryIt(ready), true)
          : btn("Show API", () => jump("api"), true)}
        {btn("Deploy another", deploy)}
      </>
    );
  } else if (life.starting.length) {
    head = "Starting";
    text = `${names(life.starting)} is starting on peer ${short(life.starting[0].node)}.`;
    actions = btn("Show deployment", () => jump("deployments"), true);
  } else if (life.failed.length) {
    const w = life.failed[0];
    head = "Deployment failed";
    text = w.error || `${w.id} stopped on peer ${short(w.node)}.`;
    actions = (
      <>
        {btn("Show logs", () => jump("logs"), true)}
        {btn("Deploy", deploy)}
      </>
    );
  } else if (progress) {
    [head, text, actions] = progress;
  } else if (life.downloaded) {
    head = "Downloaded";
    const waiting = life.waiting;
    text = waiting.length
      ? `The model is on this peer. ${waiting
          .map((p) => p.card?.name ?? p.repo)
          .join(
            " and ",
          )} ${waiting.length === 1 ? "isn’t" : "aren’t"}, so deploying here downloads ${waiting.length === 1 ? "it" : "them"} first, or download ${waiting.length === 1 ? "it" : "each"} under Checkpoints.`
      : "Every checkpoint is on this peer, so deploying here starts without a download.";
    actions = btn("Deploy", deploy, true);
  } else if (life.pinned) {
    head = "Pinned";
    const amount =
      card.quantization !== "gguf" &&
      info?.bytes &&
      life.parts.filter((p) => p.own).length === 1
        ? gigabytes(info.bytes)
        : "its weights";
    text = `Download ${amount} to this peer now, or deploy and let the peer you choose download them.`;
    actions = (
      <>
        {btn("Deploy", deploy, true)}
        {btn("Download to this peer", download, false, blocked)}
      </>
    );
  } else {
    head = "Not pinned";
    const p = life.unpinned[0];
    text =
      life.unpinned.length === 1 ? (
        <>
          <span className="code">{p.repo}</span> follows{" "}
          <span className="code">{p.revision}</span>, so two downloads can get
          different weights. Pin it
          {commit
            ? ` to ${commit}, the commit ${p.revision} points to now,`
            : ""}{" "}
          to download in advance.
        </>
      ) : (
        `${life.unpinned.length} checkpoints follow a branch or tag, so two downloads can get different weights. Pin them to download in advance.`
      );
    actions = (
      <>
        {btn(pinLabel, pin, true)}
        {btn("Deploy", deploy)}
      </>
    );
  }
  return (
    <section className="plate" aria-labelledby="plate-head">
      <h2 className="title" id="plate-head">
        {head}
      </h2>
      <Track life={life} size="lg" />
      <p className="plate-text">{text}</p>
      {actions && <div className="row plate-actions">{actions}</div>}
    </section>
  );
}

function CheckpointRow({
  part,
  aux,
  busy,
  job,
  download,
  blocked,
  pin,
  open,
  change,
  remove,
}: {
  part: Checkpoint;
  aux: boolean;
  busy: boolean;
  // A download of this adapter or draft, from its own card.
  job?: Job;
  download?: () => void;
  blocked?: boolean;
  pin: () => void;
  open: (c: ModelCard) => void;
  change: (repo: string, revision: string) => void;
  remove: () => void;
}) {
  const [editing, edit] = useState(false);
  const pinned = isPinned(part.revision);
  if (part.missing)
    return (
      <li className="checkpoint checkpoint-bad">
        <span className="checkpoint-mark bad">!</span>
        <div className="checkpoint-what">
          <strong>{part.role}</strong>
          <span className="bad">
            The card <span className="code">{part.missing}</span> isn’t in the
            library.
          </span>
        </div>
        <span />
        <div className="checkpoint-act">
          <Button size="sm" disabled={busy} onClick={remove}>
            Remove
          </Button>
        </div>
      </li>
    );
  const state = part.stored ? "done" : pinned ? "pinned" : "";
  const moving = !!job && ACTIVE.includes(job.state);
  const status = part.stored
    ? `Downloaded, ${gigabytes(part.stored.bytes)}`
    : job && moving
      ? JOB_WORDS[job.state] +
        (job.total ? ` ${Math.floor((100 * job.bytes) / job.total)}%` : "")
      : job && PARTIAL.includes(job.state)
        ? `Download ${JOB_WORDS[job.state].toLowerCase()}` +
          (job.error ? `: ${job.error.replace(/\.$/, "")}` : "")
        : pinned
          ? "Pinned, not downloaded"
          : `Follows ${part.revision}`;
  const failed = job?.state === "failed";
  return (
    <li className={"checkpoint" + (editing ? " checkpoint-open" : "")}>
      <span className={"checkpoint-mark " + state} aria-hidden="true">
        {part.stored ? <Check size={13} /> : pinned ? <i /> : null}
      </span>
      <div className="checkpoint-what">
        <strong>
          {part.role}
          {part.card && part.card.name !== part.repo && (
            <>
              {" "}
              <button
                type="button"
                className="link"
                onClick={() => open(part.card!)}
              >
                {part.card.name}
              </button>
            </>
          )}
        </strong>
        <span className="code wrap">{part.repo}</span>
        <span className={failed ? "bad" : pinned ? "muted" : "warn"}>
          {status}
          {part.selection.gguf && (
            <span className="code">, {ggufName(part.selection.gguf)}</span>
          )}
        </span>
      </div>
      <span className="code muted checkpoint-rev" title={part.revision}>
        {shortRevision(part.revision)}
      </span>
      <div className="checkpoint-act">
        {!pinned && (
          <Button size="sm" disabled={busy} onClick={pin}>
            Pin
          </Button>
        )}
        {download && pinned && !part.stored && !moving && (
          <Button size="sm" disabled={busy || blocked} onClick={download}>
            Download
          </Button>
        )}
        {part.card ? (
          <Button size="sm" variant="ghost" onClick={() => open(part.card!)}>
            Open card
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={editing}
            onClick={() => edit(!editing)}
          >
            Change
          </Button>
        )}
      </div>
      {editing && (
        <SourceEditor
          repo={part.repo}
          revision={part.revision}
          save={(repo, revision) => {
            change(repo, revision);
            edit(false);
          }}
          cancel={() => edit(false)}
        />
      )}
    </li>
  );
}

function SourceEditor({
  repo: initialRepo,
  revision: initialRevision,
  save,
  cancel,
}: {
  repo: string;
  revision: string;
  save: (repo: string, revision: string) => void;
  cancel: () => void;
}) {
  const [repo, setRepo] = useState(initialRepo);
  const [revision, setRevision] = useState(initialRevision);
  const [found, setFound] = useState<HubInfo>();
  const [looking, setLooking] = useState(false);
  const [error, warn] = useState("");
  async function look() {
    setLooking(true);
    warn("");
    try {
      const info = await inspectRepo(repo.trim(), revision.trim() || "main");
      setFound(info);
      setRevision(info.revision);
    } catch (e) {
      warn(reason(e));
    } finally {
      setLooking(false);
    }
  }
  return (
    <form
      className="checkpoint-edit"
      onSubmit={(e) => {
        e.preventDefault();
        save(repo.trim(), revision.trim());
      }}
    >
      <div className="two">
        <Field label="Hugging Face repository">
          <input
            className="in code"
            value={repo}
            autoFocus
            onChange={(e) => {
              setFound(undefined);
              setRepo(e.target.value);
            }}
          />
        </Field>
        <Field label="Branch, tag or commit">
          <input
            className="in code"
            value={revision}
            onChange={(e) => {
              setFound(undefined);
              setRevision(e.target.value);
            }}
          />
        </Field>
      </div>
      {found && (
        <p className="muted">
          Commit {shortRevision(found.revision)}
          {found.bytes ? `, ${gigabytes(found.bytes)} of safetensors` : ""}
          {found.gated ? ", gated" : ""}.
        </p>
      )}
      {error && (
        <p className="bad wrap" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <Button
          type="submit"
          variant="primary"
          disabled={!repo.trim() || !revision.trim()}
        >
          Save source
        </Button>
        <Button
          disabled={looking || !repo.trim() || isPinned(revision)}
          onClick={look}
        >
          {looking ? "Looking up…" : "Pin to latest commit"}
        </Button>
        <Button variant="ghost" onClick={cancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function Attach({
  targets,
  draft,
  busy,
  catalog,
  attach,
}: {
  targets: ModelCard[];
  draft: boolean;
  busy: boolean;
  catalog: Catalog;
  attach: (c: ModelCard) => void;
}) {
  const [choice, pick] = useState("");
  const target = targets.find((c) => c.id === choice);
  const name = (id?: string) =>
    catalog.cards.find((c) => c.id === id)?.name ?? id;
  if (!targets.length)
    return (
      <p className="muted">
        {draft
          ? "Every language and vision-language card already uses it, or there are none yet."
          : "Every language and vision-language card already loads it, or there are none yet."}
      </p>
    );
  return (
    <div className="row">
      <select
        className="in card-attach"
        aria-label="Card to attach to"
        value={choice}
        onChange={(e) => pick(e.target.value)}
      >
        <option value="">Choose a card</option>
        {targets.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
            {draft && c.draft ? ` (replaces ${name(c.draft)})` : ""}
          </option>
        ))}
      </select>
      <Button
        disabled={busy || !target}
        onClick={() => target && attach(target)}
      >
        Attach
      </Button>
    </div>
  );
}

function Benchmark({
  worker,
  cardId,
  stored,
  warn,
}: {
  worker: Worker;
  cardId: string;
  stored?: Sample;
  warn: (text: string) => void;
}) {
  const [run, setRun] = useState<{ key: string; sample: Sample }>();
  const [testing, setTesting] = useState(false);
  const key = keyOf(worker) + "/" + (worker.instance ?? "");
  const sample =
    run?.key === key && run.sample.revision === worker.revision
      ? run.sample
      : stored;
  const able =
    worker.online &&
    worker.state === "ready" &&
    worker.chat_capable !== false &&
    worker.managed;
  async function start() {
    setTesting(true);
    warn("");
    try {
      const result = await call("worker-benchmark", {
        node: worker.node,
        id: worker.id,
        card_id: cardId,
      });
      setRun({ key, sample: result });
    } catch (e) {
      warn(reason(e));
    } finally {
      setTesting(false);
    }
  }
  return (
    <div className="stack">
      <div className="card-section-head">
        <div className="stack tight grow">
          <h3 className="heading">Text benchmark</h3>
          <p className="muted">
            One fixed prompt with up to 128 output tokens. Run it again to
            compare commits under similar load.
          </p>
        </div>
        <Button disabled={testing || !able} onClick={start}>
          {testing ? "Running benchmark…" : "Run benchmark"}
        </Button>
      </div>
      {sample && (
        <dl className="card-facts">
          <Fact label="Recorded">
            {sample.at ? time(sample.at) : "Just now"}
          </Fact>
          <Fact label="Result">{sample.status}</Fact>
          <Fact label="Commit">
            <span className="code">{shortRevision(sample.revision)}</span>
          </Fact>
          <Fact label="Latency">{number(sample.elapsed_ms, " ms")}</Fact>
          <Fact label="Time to first text">
            {number(sample.first_text_ms, " ms")}
          </Fact>
          <Fact label="Generated tokens">{number(sample.output_tokens)}</Fact>
          <Fact label="Output rate">
            {number(sample.tokens_per_second, " tok/s")}
          </Fact>
        </dl>
      )}
      {sample?.save_failed && (
        <p className="warn">This result couldn’t be saved to disk.</p>
      )}
    </div>
  );
}

function Log({ title, text }: { title: string; text: string }) {
  return (
    <div className="stack tight">
      <div className="row">
        <h3 className="heading grow">{title}</h3>
        <Copy text={text} label="Copy log" />
      </div>
      <pre className="card-code card-log" tabIndex={0}>
        {text}
      </pre>
    </div>
  );
}

type Bucket = {
  samples: number;
  ttft_ms?: number;
  elapsed_ms?: number;
  output_tokens_per_second?: number;
};
const concurrency: Record<string, string> = {
  "1": "1 at once",
  "2_4": "2 to 4 at once",
  "5_plus": "5 or more at once",
};
function PerformanceTable({ worker }: { worker: Worker }) {
  const rows = Object.entries<Bucket>(worker.performance?.buckets ?? {}).filter(
    ([, row]) => row.samples > 0,
  );
  if (!rows.length)
    return (
      <p className="muted">No requests have finished on this deployment yet.</p>
    );
  return (
    <div className="card-table">
      <table>
        <thead>
          <tr>
            <th>Workload</th>
            <th>Samples</th>
            <th>Latency</th>
            <th>First text</th>
            <th>Output rate</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([bucket, row]) => {
            const [length, ...load] = bucket.split("_");
            return (
              <tr key={bucket}>
                <td>
                  {length === "short" ? "Short" : "Long"},{" "}
                  {concurrency[load.join("_")]}
                </td>
                <td className="numeric">{row.samples}</td>
                <td className="numeric">{number(row.elapsed_ms, " ms")}</td>
                <td className="numeric">{number(row.ttft_ms, " ms")}</td>
                <td className="numeric">
                  {number(row.output_tokens_per_second, " tok/s")}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
