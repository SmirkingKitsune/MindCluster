// One model: a diagram of its files, where each part can be read about and changed,
// how it performs, where it runs, and its logs and API. Settings save as they change.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Copy,
  Download,
  Ellipsis,
  Link,
  Pin,
  Trash2,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import {
  PROFILES,
  call,
  familyOf,
  gpuList,
  holds,
  list,
  reason,
  called,
  blames,
  fellOn,
  type App,
  type ModelCard,
  type Preset,
  type Worker,
} from "./data";
import { incomplete, type Patch } from "./card-editor";
import { PartPanel } from "./part-panel";
import { CardAPI } from "./card-api";
import { Flow, pictureOf, useLayout } from "./flow";
import { kindOf, shapeOf, type Block, type Shape } from "./flow-model";
import {
  Benchmark,
  Fact,
  Logs,
  Performance,
  keyOf,
  number,
  useDetail,
} from "./performance";
import { Button, Confirm, Field, Menu, Working } from "./ui";
import {
  ACTIVE,
  JOB_WORDS,
  PARTIAL,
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
import { WorkerRow } from "./worker";

const words = (task = "") =>
  task ? task[0].toUpperCase() + task.slice(1).replace(/-/g, " ") : "";

/** The page of a card, of a built-in model, or of a worker that has no card here. */
export function ModelPage(app: App & { preset: Preset }) {
  const { cardId, part, deployments } = app.preset;
  return cardId ? (
    <CardPage app={app} {...{ cardId, part, deployments }} />
  ) : (
    <LoosePage {...app} />
  );
}

function CardPage({
  app,
  cardId,
  part,
  deployments: atDeployments,
}: {
  app: App;
  cardId: string;
  part?: string;
  deployments?: boolean;
}) {
  const { go, peers, status } = app;
  const [listed, setCatalog] = useState<Catalog>();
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
  const [removing, confirmRemove] = useState<Checkpoint>();
  const [menu, setMenu] = useState(false);
  const [picked, pick] = useState(part ?? "");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const catalogRef = useRef<Catalog | undefined>(undefined);
  catalogRef.current = listed;
  const load = () =>
    call("cards")
      .then(setCatalog)
      .catch((e) => warn(reason(e)));
  const { jobs, setJobs, refresh } = useJobs(load);
  useEffect(() => {
    load();
  }, [cardId]);

  const saved = listed?.cards.find((c) => c.id === cardId);
  const catalog = useLayout(saved, listed);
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

  const weights = useDetail(worker, cardId, "weights", !!worker);
  const speculation = useDetail(
    worker,
    cardId,
    "speculation",
    ["draft", "mtp"].includes(picked) &&
      !!(worker?.card?.draft || worker?.card?.builtin_draft),
    4000,
  );
  const arrived = useRef(false);
  useEffect(() => {
    if (!atDeployments || !life || arrived.current) return;
    arrived.current = true;
    document.getElementById("deployments")?.scrollIntoView();
  }, [!!life]);
  function show(fold: string) {
    setOpen(new Set(open).add(fold));
    requestAnimationFrame(() =>
      document.getElementById("fold-" + fold)?.scrollIntoView(),
    );
  }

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
      if (action === "delete") go("Models");
      else if (
        ["pause-download", "cancel-download", "resume-download"].includes(
          action,
        )
      ) {
        if (value.jobs) setJobs(value);
        refresh();
      } else if (action === "start-download") refresh();
      else if (action === "remove-download") {
        setCatalog(value);
        refresh();
      }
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
  const deploy = (existing?: Worker) =>
    go("Deploy", { worker: existing, cardId });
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
    <select
      className="in mc-type"
      aria-label="Deployment"
      value={keyOf(worker)}
      onChange={(e) => setSelection(e.target.value)}
    >
      {deployments.map((w) => (
        <option key={keyOf(w)} value={keyOf(w)}>
          {w.id} on {called(w.node)}, {w.online ? w.state : "offline"}
        </option>
      ))}
    </select>
  );

  const back = (
    <Button variant="ghost" className="mc-back" onClick={() => go("Models")}>
      <ArrowLeft size={15} />
      Models
    </Button>
  );
  if (!catalog)
    return (
      <div className="page mc">
        {back}
        {error ? (
          <p className="bad wrap" role="alert">
            {error}
          </p>
        ) : (
          <Working>Opening the model</Working>
        )}
      </div>
    );
  if (!saved || !life)
    return (
      <div className="page mc">
        {back}
        <p>This model isn’t in the library any more.</p>
      </div>
    );

  const draft = edited && edited.id === saved.id ? edited : saved;
  const shape = pictureOf(saved, catalog, life, {
    jobs: jobs?.jobs,
    bytes: (saved.gguf && info?.gguf_bytes?.[saved.gguf]) || info?.bytes,
    edit: saved.family === "llm",
  });
  // Whether the deployed model takes images, from its checkpoint.
  const vision =
    saved.family === "llm" && !!info?.vision && saved.quantization !== "gguf";
  const facts = [
    info?.architectures?.join(", ") || info?.model_type,
    info?.context && `${info.context.toLocaleString()}-token context`,
    vision && "reads images",
    shape.bytes > 0 && gigabytes(shape.bytes),
    info?.gated && "gated on Hugging Face",
  ].filter(Boolean) as string[];
  const { job } = life;
  const moving = !!job && ACTIVE.includes(job.state);
  const stopped = !!job && PARTIAL.includes(job.state) && !life.downloaded;
  const canDownload =
    life.pinned && !life.downloaded && !moving && !stopped && !problemOf();
  function problemOf() {
    return saved && life?.aux ? unloadable(saved, info) : "";
  }
  const ready = life.serving.find((w) => w.chat_capable !== false);
  const chosen = [
    ...shape.enc,
    shape.main,
    ...shape.dec,
    ...shape.strips,
    ...shape.pair,
    { id: "host", label: "Models that use it", from: [] } as Block,
  ].find((b) => b.id === picked);

  return (
    <div className="page mc" data-type={shape.kind}>
      <header className="stack">
        {back}
        <h1 className="hide">{saved.name}</h1>
        <div className="row mc-head">
          <div className="grow stack tight">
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
                  "code" +
                  (isPinned(saved.revision) ? " muted" : " card-branch")
                }
              >
                {isPinned(saved.revision)
                  ? shortRevision(saved.revision)
                  : "follows " + saved.revision}
              </span>
              {facts.length > 0 && (
                <span className="muted">{facts.join(", ")}</span>
              )}
            </div>
          </div>
          {life.aux ? (
            <Button variant="primary" onClick={() => pick("host")}>
              {life.attachedTo.length ? "Show its models" : "Attach to a model"}
            </Button>
          ) : ready ? (
            <Button
              variant="primary"
              onClick={() => go("Chat", { worker: ready })}
            >
              Try it
            </Button>
          ) : life.serving.length ? (
            <Button variant="primary" onClick={() => show("api")}>
              Show API
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={busy || life.broken.length > 0}
              onClick={() => deploy()}
            >
              Deploy
            </Button>
          )}
          {canDownload && (
            <Button
              disabled={busy || !!jobs?.active}
              title={jobs?.active ? "Another download is running" : undefined}
              onClick={() => act("start-download")}
            >
              Download
            </Button>
          )}
          <Menu
            open={menu}
            set={setMenu}
            className="below end mc-menu"
            label="More actions"
            button={
              <Button
                className="lt-btn-icon"
                aria-label="More actions"
                aria-expanded={menu}
                onClick={() => setMenu(!menu)}
              >
                <Ellipsis size={16} />
              </Button>
            }
          >
            <button
              type="button"
              className="chat-choice"
              onClick={() => {
                setMenu(false);
                navigator.clipboard
                  .writeText(`https://huggingface.co/${saved.repo}`)
                  .then(() => notify("Link copied"));
              }}
            >
              <Link size={15} />
              Copy Hugging Face link
            </button>
            {!life.aux && life.serving.length > 0 && (
              <button
                type="button"
                className="chat-choice"
                disabled={busy}
                onClick={() => deploy()}
              >
                <Copy size={15} />
                Run another copy
              </button>
            )}
            <button
              type="button"
              className="chat-choice"
              disabled={busy || life.attachedTo.length > 0}
              onClick={() => {
                setMenu(false);
                confirmDelete(true);
              }}
            >
              <Trash2 size={15} />
              <span className="chat-choice-text">
                Delete from the library
                {life.attachedTo.length > 0 && (
                  <span className="muted">
                    Detach it from {list(life.attachedTo.map((c) => c.name))}{" "}
                    first.
                  </span>
                )}
              </span>
            </button>
          </Menu>
        </div>
        {hub?.error && hub.source === source && (
          <p className="muted">
            Couldn’t read it from Hugging Face: {hub.error.replace(/\.$/, "")}.
          </p>
        )}
        <p className="card-saved" role="status" aria-live="polite">
          {unsaved ? (
            <span className="warn">Not saved. {unsaved}</span>
          ) : (
            notice
          )}
        </p>
      </header>
      {error && (
        <div className="bad wrap" role="alert">
          {error}
        </div>
      )}
      <Notices
        card={saved}
        life={life}
        info={info}
        problem={problemOf()}
        busy={busy}
        blocked={!!jobs?.active && jobs.active !== job?.key}
        pick={pick}
        pin={() => pin(life.unpinned)}
        logs={(w) => {
          setSelection(keyOf(w));
          show("logs");
        }}
        change={deploy}
        jobAct={jobAct}
        cancel={() => confirmCancel(true)}
      />

      <section className="stack wide" aria-label="Files">
        <div className="group-head">
          <h2 className="title">Files</h2>
          {!chosen && (
            <span className="muted">
              Pick a part to see what it does or change its file.
            </span>
          )}
        </div>
        <div className="flow-set">
          <Flow
            shape={shape}
            picked={picked}
            pick={(id) => pick(id === picked ? "" : id)}
          />
          {chosen && (
            <div className="flow-panel" key={chosen.id}>
              <PartPanel
                block={chosen}
                shape={shape}
                card={draft}
                life={life}
                info={info}
                catalog={catalog}
                patch={patch}
                commit={commit}
                savedKey={savedKey}
                source={(p) => (
                  <SourceRow
                    key={p.key}
                    part={p}
                    busy={busy}
                    blocked={!!jobs?.active}
                    job={
                      p.own
                        ? undefined
                        : jobs?.jobs.find(
                            (j) =>
                              j.card_id === p.card?.id &&
                              !["cancelled", "completed"].includes(j.state),
                          )
                    }
                    pin={() => pin([p])}
                    download={
                      p.card && !p.own ? () => downloadPart(p.card!) : undefined
                    }
                    open={(c) => go("Card", { cardId: c.id })}
                    change={(repo, revision) =>
                      p.key === "tokenizer"
                        ? patch({ tokenizer: { repo, revision } })
                        : patch({ repo, revision })
                    }
                    erase={() => confirmRemove(p)}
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
                )}
                find={(family) => go("Models", { add: true, family })}
                attach={attach}
                open={(c) => go("Card", { cardId: c.id })}
                busy={busy}
              />
              {["draft", "mtp"].includes(chosen.id) &&
                (worker?.card?.draft || worker?.card?.builtin_draft) &&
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
            </div>
          )}
        </div>
        {weights?.data?.revision &&
          worker &&
          weights.data.revision !== saved.revision &&
          isPinned(saved.revision) && (
            <p className="warn">
              {worker.id} runs commit {shortRevision(weights.data.revision)}.
              Deploy again to use the card’s commit.
            </p>
          )}
        {worker?.online &&
          !life.aux &&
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
      </section>

      {!life.aux &&
        (worker ? (
          <Performance
            key={keyOf(worker)}
            worker={worker}
            peer={peers.find((p) => p.id === worker.node)}
            kind={shape.kind}
            picker={picker}
          />
        ) : (
          <section className="stack" aria-label="Performance">
            <h2 className="title">Performance</h2>
            <p className="muted">
              Nothing measured yet. After its first run, its speed and memory
              show here, and Deploy uses the memory it really took in place of
              an estimate.
            </p>
          </section>
        ))}
      {!life.aux && (
        <Deployments
          app={app}
          workers={deployments}
          busy={busy || life.broken.length > 0}
          deploy={deploy}
        />
      )}
      <section className="folds" aria-label="More about this model">
        {!life.aux && worker && worker.managed && (
          <Fold id="benchmark" title="Benchmark" open={open} set={setOpen}>
            <Benchmark worker={worker} cardId={cardId} warn={warn} />
          </Fold>
        )}
        {!life.aux && worker && (
          <Fold id="logs" title="Logs" open={open} set={setOpen}>
            {picker}
            <Logs worker={worker} cardId={cardId} />
          </Fold>
        )}
        {!life.aux && (
          <Fold id="api" title="API" open={open} set={setOpen}>
            <CardAPI
              card={saved}
              worker={worker}
              port={status.options.port}
              vision={vision}
            />
          </Fold>
        )}
        <Fold id="card" title="Card" open={open} set={setOpen}>
          <div className="two">
            <Field label="Model family">
              <select
                className="in"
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
            </Field>
            <dl className="card-facts">
              <Fact label="Card ID">
                <span className="code">{saved.id}</span>
              </Fact>
              {info?.task && (
                <Fact label="Task on Hugging Face">{words(info.task)}</Fact>
              )}
            </dl>
          </div>
        </Fold>
      </section>

      {deleting && (
        <Confirm
          title={`Delete ${saved.name}?`}
          keep="Keep model"
          action="Delete model"
          onClose={() => confirmDelete(false)}
          onConfirm={() => {
            confirmDelete(false);
            act("delete");
          }}
        >
          {deployments.length
            ? "Running workers keep serving, but you can’t change their settings from here again. "
            : "You can add it again from Hugging Face later. "}
          Downloaded files stay on this machine until you remove them under
          Disk.
        </Confirm>
      )}
      {removing?.stored && (
        <Confirm
          title="Remove downloaded weights?"
          keep="Keep weights"
          action="Remove weights"
          onClose={() => confirmRemove(undefined)}
          onConfirm={() => {
            act("remove-download", {
              id: removing.stored!.key,
              card: undefined,
              previous: undefined,
            });
            confirmRemove(undefined);
          }}
        >
          Models that use these files download them again before they deploy on
          this peer. Workers already running keep their copy.
        </Confirm>
      )}
      {cancelling && job && (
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

function Fold({
  id,
  title,
  open,
  set,
  children,
}: {
  id: string;
  title: string;
  open: ReadonlySet<string>;
  set: (open: ReadonlySet<string>) => void;
  children: ReactNode;
}) {
  const shown = open.has(id);
  return (
    <details
      id={"fold-" + id}
      open={shown}
      onToggle={(e) => {
        if (e.currentTarget.open === shown) return;
        const next = new Set(open);
        if (shown) next.delete(id);
        else next.add(id);
        set(next);
      }}
    >
      <summary>{title}</summary>
      {shown && <div className="stack wide fold-body">{children}</div>}
    </details>
  );
}

/** What needs doing before this model can be used as it's set up. */
function Notices({
  card,
  life,
  info,
  problem,
  busy,
  blocked,
  pick,
  pin,
  logs,
  change,
  jobAct,
  cancel,
}: {
  card: ModelCard;
  life: Life;
  info?: HubInfo;
  problem: string;
  busy: boolean;
  blocked: boolean;
  pick: (part: string) => void;
  pin: () => void;
  logs: (w: Worker) => void;
  change: (w: Worker) => void;
  jobAct: (action: string) => void;
  cancel: () => void;
}) {
  const { job } = life;
  const rows: ReactNode[] = [];
  const add = (
    key: string,
    title: string,
    text: ReactNode,
    actions?: ReactNode,
    Icon: LucideIcon = TriangleAlert,
    bad = Icon === TriangleAlert,
  ) =>
    rows.push(
      <div
        key={key}
        className={bad ? "fail" : "fail quiet"}
        role={bad ? "status" : undefined}
      >
        <Icon size={18} aria-hidden="true" />
        <div className="stack tight grow">
          <p className="heading">{title}</p>
          <div className="wrap muted">{text}</div>
        </div>
        {actions && <div className="row">{actions}</div>}
      </div>,
    );
  for (const p of life.broken)
    add(
      p.key,
      "Missing a part",
      <>
        It names the {p.role.toLowerCase()}{" "}
        <span className="code">{p.missing}</span>, which isn’t in the library.
        Remove it, or add it again.
      </>,
      <Button onClick={() => pick(p.role === "Draft" ? "draft" : "adapter")}>
        Show it
      </Button>,
    );
  // When one part of a split model fails, the others stop and say which one it was.
  const failed = life.failed.filter(
    (w) =>
      !blames(w) ||
      !life.failed.some((o) => o.group_id === w.group_id && !blames(o)),
  );
  if (!life.aux)
    for (const w of failed)
      add(
        "failed-" + keyOf(w),
        w.state === "failed"
          ? fellOn(w)
          : "It isn’t answering on " + called(w.node),
        w.error || `${w.id} stopped unexpectedly.`,
        <>
          <Button onClick={() => logs(w)}>Show logs</Button>
          {w.managed && (!w.members || !holds(w)) && (
            <Button onClick={() => change(w)}>Change settings</Button>
          )}
        </>,
      );
  if (problem) add("problem", "SGLang can’t load it", problem);
  if (life.unpinned.length) {
    const one = life.unpinned.length === 1 ? life.unpinned[0] : undefined;
    const commit =
      one?.key === "target" && info ? shortRevision(info.revision) : "";
    add(
      "pin",
      "Not pinned",
      one ? (
        <>
          <span className="code">{one.repo}</span> follows{" "}
          <span className="code">{one.revision}</span>, so two downloads can get
          different weights.
          {commit && ` Its newest commit is ${commit}.`}
        </>
      ) : (
        `${life.unpinned.length} of its files follow a branch or tag, so two downloads can get different weights.`
      ),
      <Button disabled={busy} onClick={pin}>
        {commit
          ? "Pin to " + commit
          : life.unpinned.length > 1
            ? "Pin every file"
            : "Pin"}
      </Button>,
      Pin,
    );
  }
  if (job && ACTIVE.includes(job.state))
    add(
      "job",
      JOB_WORDS[job.state],
      job.total
        ? `${gigabytes(job.bytes) || "0 GB"} of ${gigabytes(job.total)} on this machine${job.from ? `, copied from ${called(job.from)}` : ""}.`
        : "Reading the file list from Hugging Face.",
      <>
        {["starting", "downloading"].includes(job.state) && (
          <Button disabled={busy} onClick={() => jobAct("pause-download")}>
            Pause
          </Button>
        )}
        {job.state !== "cancelling" && (
          <Button variant="ghost" disabled={busy} onClick={cancel}>
            Cancel
          </Button>
        )}
      </>,
      Download,
    );
  else if (job && PARTIAL.includes(job.state) && !life.downloaded)
    add(
      "job",
      "Download " + JOB_WORDS[job.state].toLowerCase(),
      job.error ||
        `${gigabytes(job.bytes) || "Nothing"} of ${gigabytes(job.total) || "its weights"} is on this machine. Resume to fetch the rest.`,
      <>
        <Button
          disabled={busy || blocked}
          onClick={() => jobAct("resume-download")}
        >
          Resume
        </Button>
        <Button variant="ghost" disabled={busy} onClick={cancel}>
          Cancel
        </Button>
      </>,
      Download,
      job.state === "failed",
    );
  else if (life.downloaded && life.waiting.length && !life.aux) {
    const names = life.waiting.map((p) => p.card?.name ?? p.repo);
    add(
      "waiting",
      `${list(names)} ${names.length === 1 ? "isn’t" : "aren’t"} on this machine`,
      `${card.name} is, so deploying here downloads only ${names.length === 1 ? "that" : "those"} first.`,
      undefined,
      Download,
    );
  }
  return rows.length ? <div className="stack">{rows}</div> : null;
}

/** Where a part's file comes from, and whether it's here. */
function SourceRow({
  part,
  busy,
  job,
  download,
  blocked,
  pin,
  open,
  change,
  erase,
  remove,
}: {
  part: Checkpoint;
  busy: boolean;
  // A download of this adapter or draft, from its own card.
  job?: Job;
  download?: () => void;
  blocked?: boolean;
  pin: () => void;
  open: (c: ModelCard) => void;
  change: (repo: string, revision: string) => void;
  // Deletes the downloaded files, or takes a missing part off the card.
  erase: () => void;
  remove: () => void;
}) {
  const [editing, edit] = useState(false);
  const pinned = isPinned(part.revision);
  if (part.missing)
    return (
      <div className="source">
        <span className="bad grow">
          <span className="code">{part.missing}</span> isn’t in the library.
        </span>
        <Button size="sm" disabled={busy} onClick={remove}>
          Remove
        </Button>
      </div>
    );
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
          ? "Not downloaded"
          : `Follows ${part.revision}`;
  return (
    <div className="source">
      <div className="stack tight grow">
        {part.card && <span className="strong">{part.card.name}</span>}
        <span className="code wrap">
          {part.repo}{" "}
          {pinned && (
            <span className="muted" title={part.revision}>
              {shortRevision(part.revision)}
            </span>
          )}
        </span>
        <span
          className={
            job?.state === "failed" ? "bad" : pinned ? "muted" : "warn"
          }
        >
          {status}
          {part.selection.gguf && (
            <span className="code">, {ggufName(part.selection.gguf)}</span>
          )}
        </span>
      </div>
      <div className="row">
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
        {part.stored && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={erase}>
            Remove from disk
          </Button>
        )}
        {part.card ? (
          <Button size="sm" variant="ghost" onClick={() => open(part.card!)}>
            Open
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={editing}
            onClick={() => edit(!editing)}
          >
            Change source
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
    </div>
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
      className="source-edit"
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

function Deployments({
  app,
  workers,
  busy,
  deploy,
}: {
  app: App;
  workers: Worker[];
  busy: boolean;
  // Without it, this model can't be deployed from here.
  deploy?: (existing?: Worker) => void;
}) {
  // A split model is one deployment, shown by the machine that leads it.
  const shown = workers.filter(
    (w) =>
      !w.members ||
      w.rank === 0 ||
      !workers.some((o) => o.group_id === w.group_id && o.rank === 0),
  );
  return (
    <section
      className="stack wide"
      id="deployments"
      aria-labelledby="deployments-h"
    >
      <div className="group-head">
        <h2 className="title" id="deployments-h">
          Deployments
        </h2>
        {deploy && (
          <Button
            size="sm"
            className="push"
            disabled={busy}
            onClick={() => deploy()}
          >
            {workers.length ? "Run another copy" : "Deploy"}
          </Button>
        )}
      </div>
      {!workers.length && <p className="muted">Not running anywhere.</p>}
      {shown.map((w) => (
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
            <Fact label="GPUs">{w.gpus.length ? gpuList(w.gpus) : "None"}</Fact>
            <Fact label="Context">
              {number(w.tuning?.context_length, " tokens")}
            </Fact>
            <Fact label="Requests at once">{number(w.capacity)}</Fact>
          </dl>
          {deploy && w.managed && !w.members && w.online && (
            <div>
              <Button size="sm" disabled={busy} onClick={() => deploy(w)}>
                Change settings
              </Button>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

/** A built-in model, or a worker whose card isn't in the library. */
function LoosePage(app: App & { preset: Preset }) {
  const { go, peers, status, preset } = app;
  const { profile } = preset;
  const built = profile ? PROFILES[profile] : undefined;
  const workers = peers
    .flatMap((p) => p.workers)
    .filter((w) =>
      profile ? w.profile === profile : w.id === preset.worker?.id,
    );
  const [selection, setSelection] = useState("");
  const [picked, pick] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [error, warn] = useState("");
  const worker =
    workers.find((w) => keyOf(w) === selection) ??
    workers.find((w) => w.online && w.state === "ready") ??
    workers.find((w) => w.online) ??
    workers[0];
  const card: ModelCard = worker?.card ?? {
    id: worker?.id ?? profile ?? "",
    name: built?.name ?? preset.worker?.id ?? "",
    family: worker?.family ?? "llm",
    repo: "",
    revision: "",
    quantization: "auto",
    implementation: "auto",
  };
  const shape = shapeOf(card, {
    bytes: (built?.gib ?? 0) * 1024 ** 3,
    state: workers.length ? "have" : "get",
  });
  const ready = workers.find(
    (w) => w.online && w.state === "ready" && w.chat_capable !== false,
  );
  const deploy = built
    ? (existing?: Worker) => go("Deploy", { profile, worker: existing })
    : undefined;
  const picker = workers.length > 1 && worker && (
    <select
      className="in mc-type"
      aria-label="Deployment"
      value={keyOf(worker)}
      onChange={(e) => setSelection(e.target.value)}
    >
      {workers.map((w) => (
        <option key={keyOf(w)} value={keyOf(w)}>
          {w.id} on {called(w.node)}, {w.online ? w.state : "offline"}
        </option>
      ))}
    </select>
  );
  return (
    <div className="page mc" data-type={kindOf(card.family)}>
      <header className="stack">
        <Button
          variant="ghost"
          className="mc-back"
          onClick={() => go("Models")}
        >
          <ArrowLeft size={15} />
          Models
        </Button>
        <div className="row mc-head">
          <div className="grow stack tight">
            <h1 className="display">{card.name}</h1>
            <p className="muted wrap mc-sub">
              {built
                ? `${built.about}. Built in, about ${built.gib} GiB.`
                : worker?.external
                  ? `An external server at ${worker.url}.`
                  : worker?.fake
                    ? "A simulated model, for trying the app without a GPU."
                    : worker
                      ? `${card.repo || worker.id}. Its card isn’t in the library, so its settings can’t be changed here.`
                      : "It isn’t running any more."}
            </p>
          </div>
          {ready && (
            <Button
              variant="primary"
              onClick={() => go("Chat", { worker: ready })}
            >
              Try it
            </Button>
          )}
          {deploy && !ready && (
            <Button variant="primary" onClick={() => deploy()}>
              Deploy
            </Button>
          )}
        </div>
      </header>
      {error && (
        <div className="bad wrap" role="alert">
          {error}
        </div>
      )}
      <section className="stack wide" aria-label="Files">
        <h2 className="title">Files</h2>
        <div className="flow-set">
          <Flow
            shape={shape}
            picked={picked}
            pick={(id) => pick(id === picked ? "" : id)}
          />
          {picked && (
            <div className="flow-panel">
              <h3 className="heading">{shape.main.label}</h3>
              <p className="muted flow-about">
                {built
                  ? "MindCluster chooses this model’s files, so there’s nothing to pick. Add it from Hugging Face to choose its weights, draft or adapters."
                  : "MindCluster doesn’t manage this model’s files."}
              </p>
            </div>
          )}
        </div>
      </section>
      {worker && (
        <Performance
          key={keyOf(worker)}
          worker={worker}
          peer={peers.find((p) => p.id === worker.node)}
          kind={shape.kind}
          picker={picker}
        />
      )}
      <Deployments app={app} workers={workers} busy={false} deploy={deploy} />
      {worker && (
        <section className="folds" aria-label="More about this model">
          {worker.managed && worker.card && (
            <Fold id="benchmark" title="Benchmark" open={open} set={setOpen}>
              <Benchmark worker={worker} cardId={card.id} warn={warn} />
            </Fold>
          )}
          {worker.managed && (
            <Fold id="logs" title="Logs" open={open} set={setOpen}>
              {picker}
              <Logs worker={worker} cardId={worker.card?.id ?? ""} />
            </Fold>
          )}
          <Fold id="api" title="API" open={open} set={setOpen}>
            <CardAPI card={card} worker={worker} port={status.options.port} />
          </Fold>
        </section>
      )}
    </div>
  );
}
