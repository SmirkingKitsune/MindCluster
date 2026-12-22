import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Plus, Search } from "lucide-react";
import { call, plural, reason, type App, type ModelCard } from "./data";
import { Button, Confirm, Working } from "./ui";
import { AddModel } from "./card-add";
import { studioFilter } from "./studios";
import {
  ACTIVE,
  FAMILY_SHORT,
  JOB_WORDS,
  PARTIAL,
  Track,
  auxiliary,
  gigabytes,
  lifeOf,
  shortRevision,
  summary,
  type Catalog,
  type Job,
  type Starter,
  useJobs,
} from "./lifecycle";

// Home opens the library on a studio branch, such as "audio/speak", to show
// the families that can drive it.
const inFamily = (filter: string, family: string) =>
  !filter ||
  family === filter ||
  !!studioFilter(filter)?.families.includes(family);

export function Library(
  app: App & { family?: string; openDownloads?: boolean; add?: boolean },
) {
  const { go, peers, family = "", openDownloads, add } = app;
  const [catalog, setCatalog] = useState<Catalog>();
  // Add a model, opened on a tested card when one was picked here.
  const [adding, setAdding] = useState<{ starter?: Starter } | false>(
    add ? {} : false,
  );
  const [query, filter] = useState("");
  const [selected, select] = useState(family);
  const [error, warn] = useState("");
  const [busy, wait] = useState(false);
  const [removing, confirmRemove] = useState<string>();
  const [cancelling, confirmCancel] = useState<Job>();
  const load = () =>
    call("cards")
      .then(setCatalog)
      .catch((e) => warn(reason(e)));
  const { jobs, error: jobError, refresh, setJobs } = useJobs(load);
  const downloadsRef = useRef<HTMLElement>(null);
  useEffect(() => {
    load();
  }, []);
  useEffect(() => {
    if (openDownloads && jobs?.jobs.length)
      downloadsRef.current?.scrollIntoView({ block: "start" });
  }, [openDownloads, !!jobs?.jobs.length]);

  const workers = useMemo(() => peers.flatMap((p) => p.workers), [peers]);
  const lives = useMemo(
    () =>
      new Map(
        (catalog?.cards ?? []).map((c) => [
          c.id,
          lifeOf(c, catalog!, workers, jobs?.jobs),
        ]),
      ),
    [catalog, workers, jobs],
  );

  async function act(action: string, data: object) {
    wait(true);
    warn("");
    try {
      const result = await call("cards", { action, ...data });
      if (action === "resolve") go("Deploy", { card: result });
      else if (action === "remove-download") setCatalog(result);
      else {
        setJobs(result);
        refresh();
      }
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }

  if (adding)
    return (
      <AddModel
        catalog={catalog}
        family={studioFilter(selected)?.families[0] ?? selected}
        starter={adding.starter}
        back={() => {
          setAdding(false);
          load();
        }}
        created={(card) => go("Card", { cardId: card.id })}
      />
    );

  const cards = catalog?.cards ?? [];
  const families = [...new Set(cards.map((c) => c.family))];
  const text = query.trim().toLowerCase();
  const shown = cards
    .filter(
      (c) =>
        inFamily(selected, c.family) &&
        [c.name, c.repo, c.id, c.family, FAMILY_SHORT[c.family]]
          .join(" ")
          .toLowerCase()
          .includes(text),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  const models = shown.filter((c) => !auxiliary(c.family));
  const parts = shown.filter((c) => auxiliary(c.family));
  const serving = cards.filter((c) => lives.get(c.id)?.serving.length).length;
  const openJobs = (jobs?.jobs ?? []).filter(
    (j) => ACTIVE.includes(j.state) || PARTIAL.includes(j.state),
  );
  const starters = (catalog?.examples ?? []).filter((s) =>
    inFamily(selected, s.family),
  );

  return (
    <div className="page library">
      <header className="library-head">
        <div className="stack tight grow">
          <Button
            variant="ghost"
            className="library-back"
            onClick={() => go("Models")}
          >
            <ArrowLeft size={15} />
            Models
          </Button>
          <h1 className="display">Model library</h1>
          {catalog && (
            <p className="muted">
              {cards.length
                ? `${plural(cards.length, "card")}, ${serving ? serving + " serving" : "none serving"}.`
                : "No cards yet."}{" "}
              {jobs &&
                `${gigabytes(jobs.cached) || "Nothing"} downloaded to this peer, ${gigabytes(jobs.free)} free.`}
            </p>
          )}
        </div>
        <div className="library-tools">
          {cards.length > 0 && (
            <label className="library-search">
              <Search size={15} aria-hidden="true" />
              <input
                aria-label="Filter cards"
                placeholder="Filter cards"
                value={query}
                onChange={(e) => filter(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && filter("")}
              />
            </label>
          )}
          <Button
            variant="primary"
            disabled={!catalog}
            onClick={() => setAdding({})}
          >
            <Plus size={15} />
            Add a model
          </Button>
        </div>
      </header>

      {(error || jobError) && (
        <div className="bad wrap" role="alert">
          {error || jobError}
        </div>
      )}
      {!catalog && !error && <Working>Opening the library</Working>}

      {catalog && (cards.length > 0 || selected) && (
        <div
          className="library-filters"
          role="radiogroup"
          aria-label="Model family"
        >
          {[
            "",
            ...families,
            ...(selected && !families.includes(selected) ? [selected] : []),
          ]
            .filter((f, i, all) => all.indexOf(f) === i)
            .map((f) => {
              const n = cards.filter((c) => inFamily(f, c.family)).length;
              return (
                <button
                  key={f || "all"}
                  type="button"
                  role="radio"
                  aria-checked={selected === f}
                  className="library-filter"
                  onClick={() => select(f)}
                >
                  {f
                    ? (FAMILY_SHORT[f] ??
                      studioFilter(f)?.label ??
                      catalog.families[f])
                    : "All"}
                  <span>{n}</span>
                </button>
              );
            })}
        </div>
      )}

      {openJobs.length > 0 && (
        <section
          className="library-section"
          ref={downloadsRef}
          aria-labelledby="downloads-heading"
        >
          <h2 className="title" id="downloads-heading">
            Downloads
          </h2>
          <div className="library-jobs">
            {openJobs.map((job) => (
              <JobRow
                key={job.key}
                job={job}
                busy={busy}
                blocked={!!jobs?.active && jobs.active !== job.key}
                open={() => go("Card", { cardId: job.card_id })}
                pause={() => act("pause-download", { id: job.key })}
                resume={() => act("resume-download", { id: job.key })}
                cancel={() => confirmCancel(job)}
              />
            ))}
          </div>
        </section>
      )}

      {catalog && !cards.length && (
        <Empty
          starters={starters}
          add={() => setAdding({})}
          pick={(starter) => setAdding({ starter })}
        />
      )}
      {catalog && cards.length > 0 && !shown.length && (
        <div className="library-empty">
          <p>
            {text
              ? `No cards match “${query.trim()}”.`
              : studioFilter(selected)
                ? `No cards for ${studioFilter(selected)!.label} yet.`
                : `No ${(FAMILY_SHORT[selected] ?? "").toLowerCase()} cards yet.`}
          </p>
          <div className="row">
            <Button onClick={() => setAdding({})}>
              <Search size={15} />
              Find one on Hugging Face
            </Button>
            {text && (
              <Button variant="ghost" onClick={() => filter("")}>
                Clear filter
              </Button>
            )}
          </div>
        </div>
      )}

      {models.length > 0 && (
        <CardList
          title={parts.length ? "Models" : undefined}
          cards={models}
          app={app}
          catalog={catalog!}
          lives={lives}
          busy={busy}
          deploy={(c) => act("resolve", { id: c.id, card: c })}
        />
      )}
      {parts.length > 0 && (
        <CardList
          title="Adapters and drafts"
          note="Attach these to a language model card. They load with it."
          cards={parts}
          app={app}
          catalog={catalog!}
          lives={lives}
          busy={busy}
        />
      )}

      {catalog && catalog.downloads.length > 0 && (
        <Stored
          catalog={catalog}
          busy={busy}
          remove={(key) => confirmRemove(key)}
        />
      )}

      {removing && catalog && (
        <Confirm
          title="Remove downloaded weights?"
          keep="Keep weights"
          action="Remove weights"
          onClose={() => confirmRemove(undefined)}
          onConfirm={() => {
            act("remove-download", { id: removing });
            confirmRemove(undefined);
          }}
        >
          Cards that use this checkpoint download it again before they deploy on
          this peer. Workers already running keep their copy.
        </Confirm>
      )}
      {cancelling && (
        <Confirm
          title={`Cancel the download of ${cancelling.name}?`}
          keep="Keep downloading"
          action="Cancel download"
          onClose={() => confirmCancel(undefined)}
          onConfirm={() => {
            act("cancel-download", { id: cancelling.key });
            confirmCancel(undefined);
          }}
        >
          The partial files are deleted. Downloading again starts from the
          beginning.
        </Confirm>
      )}
    </div>
  );
}

function CardList({
  title,
  note,
  cards,
  app,
  catalog,
  lives,
  busy,
  deploy,
}: {
  title?: string;
  note?: string;
  cards: ModelCard[];
  app: App;
  catalog: Catalog;
  lives: Map<string, ReturnType<typeof lifeOf>>;
  busy: boolean;
  deploy?: (card: ModelCard) => void;
}) {
  const { go } = app;
  return (
    <section className="library-section">
      {title && (
        <div className="library-section-head">
          <h2 className="title">{title}</h2>
          {note && <p className="muted">{note}</p>}
        </div>
      )}
      <ul className="library-rows">
        {cards.map((c) => {
          const life = lives.get(c.id)!;
          const ready = life.serving.find(
            (w) => w.chat_capable !== false && !life.aux,
          );
          return (
            <li key={c.id} className="library-row">
              <div className="library-name">
                <button
                  type="button"
                  className="library-open"
                  onClick={() => go("Card", { cardId: c.id })}
                >
                  {c.name}
                </button>
                <span className="code muted wrap">
                  {c.repo}
                  <span className="library-rev">
                    {" "}
                    @ {shortRevision(c.revision)}
                  </span>
                </span>
              </div>
              <div className="library-detail">
                <span>
                  {FAMILY_SHORT[c.family] ?? catalog.families[c.family]}
                </span>
                <span className="muted">{detail(c, catalog)}</span>
              </div>
              <div className="library-life">
                <Track life={life} />
                <span
                  className={
                    life.broken.length || life.failed.length ? "bad" : "muted"
                  }
                >
                  {summary(life, c)}
                </span>
              </div>
              <div className="library-action">
                {ready ? (
                  <Button
                    size="sm"
                    onClick={() => go("Conversations", { worker: ready })}
                  >
                    Try it
                  </Button>
                ) : (
                  deploy &&
                  !life.broken.length && (
                    <Button
                      size="sm"
                      disabled={busy}
                      aria-label={"Deploy " + c.name}
                      onClick={() => deploy(c)}
                    >
                      Deploy
                    </Button>
                  )
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A card's settings in a phrase: its weights, draft and adapters. */
function detail(c: ModelCard, catalog: Catalog) {
  const draftOf = (id: string) => catalog.cards.find((x) => x.id === id);
  if (c.family === "draft")
    return [c.algorithm, c.specforge && "trained with SpecForge"]
      .filter(Boolean)
      .join(", ");
  if (c.family === "lora") return "LoRA adapter";
  const parts = [
    c.quantization === "auto"
      ? "Checkpoint weights"
      : c.quantization === "gguf"
        ? (c.gguf?.split("/").pop() ?? "GGUF")
        : c.quantization.toUpperCase() + " weights",
    c.implementation !== "auto" && c.implementation,
    c.media_kind && c.media_kind !== "auto" && c.media_kind + " generation",
    c.draft && (draftOf(c.draft)?.algorithm ?? "speculative") + " draft",
    c.adapters?.length && plural(c.adapters.length, "adapter"),
  ];
  return parts.filter(Boolean).join(", ");
}

function JobRow({
  job,
  busy,
  blocked,
  open,
  pause,
  resume,
  cancel,
}: {
  job: Job;
  busy: boolean;
  blocked: boolean;
  open: () => void;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
}) {
  const moving = ACTIVE.includes(job.state);
  return (
    <div className="library-job">
      <div className="library-name">
        <button type="button" className="library-open" onClick={open}>
          {job.name}
        </button>
        <span className="code muted wrap">{job.repo}</span>
      </div>
      <div className="library-job-progress">
        <div
          className={"meter" + (moving ? "" : " meter-still")}
          role="progressbar"
          aria-label={job.name + " download"}
          aria-valuemin={0}
          aria-valuemax={job.total || 1}
          aria-valuenow={job.bytes}
        >
          <i
            style={{
              width: job.total ? (100 * job.bytes) / job.total + "%" : "0%",
            }}
          />
        </div>
        <span className="numeric muted">
          {JOB_WORDS[job.state] ?? job.state}
          {job.total > 0 &&
            `, ${gigabytes(job.bytes) || "0 KB"} of ${gigabytes(job.total)}`}
        </span>
        {job.error && <span className="bad wrap">{job.error}</span>}
      </div>
      <div className="row library-action">
        {["starting", "downloading"].includes(job.state) && (
          <Button size="sm" disabled={busy} onClick={pause}>
            Pause
          </Button>
        )}
        {PARTIAL.includes(job.state) && (
          <Button
            size="sm"
            disabled={busy || blocked}
            title={blocked ? "Another download is running" : undefined}
            onClick={resume}
          >
            Resume
          </Button>
        )}
        {(moving || PARTIAL.includes(job.state)) &&
          job.state !== "cancelling" && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>
              Cancel
            </Button>
          )}
      </div>
    </div>
  );
}

/** Checkpoints on this peer's disk, with the cards that use each. */
function Stored({
  catalog,
  busy,
  remove,
}: {
  catalog: Catalog;
  busy: boolean;
  remove: (key: string) => void;
}) {
  const users = (key: string) =>
    catalog.cards.filter(
      (c) =>
        !auxiliary(c.family) &&
        lifeOf(c, catalog, []).parts.some((p) => p.stored?.key === key),
    );
  const total = catalog.downloads.reduce((n, d) => n + d.bytes, 0);
  return (
    <details className="library-section library-stored">
      <summary>
        <h2 className="title">Stored on this peer</h2>
        <span className="muted">
          {plural(catalog.downloads.length, "checkpoint")}, {gigabytes(total)}.
          Cards that share a checkpoint share its files.
        </span>
      </summary>
      <ul className="library-rows">
        {catalog.downloads
          .slice()
          .sort((a, b) => b.bytes - a.bytes)
          .map((d) => {
            const used = users(d.key);
            return (
              <li key={d.key} className="library-row library-row-stored">
                <div className="library-name">
                  <span className="code wrap">{d.repo}</span>
                  <span className="code muted">
                    {shortRevision(d.revision)}
                    {d.selection?.gguf && " " + d.selection.gguf}
                    {d.selection?.tokenizer && ", tokenizer only"}
                  </span>
                </div>
                <span className="numeric">{gigabytes(d.bytes)}</span>
                <span className="muted wrap">
                  {used.length
                    ? "Used by " + used.map((c) => c.name).join(", ")
                    : "No card uses it"}
                </span>
                <div className="library-action">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => remove(d.key)}
                  >
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
      </ul>
    </details>
  );
}

function Empty({
  starters,
  add,
  pick,
}: {
  starters: Starter[];
  add: () => void;
  pick: (starter: Starter) => void;
}) {
  return (
    <div className="library-empty library-empty-first">
      <div className="stack">
        <h2 className="title">Start with a model</h2>
        <p className="muted">
          A card names a Hugging Face checkpoint and how to run it. Find one on
          Hugging Face, or start from a card that’s been tested on this runtime.
        </p>
        <div className="row">
          <Button onClick={add}>
            <Search size={15} />
            Search Hugging Face
          </Button>
        </div>
      </div>
      {starters.length > 0 && (
        <section className="library-section" aria-labelledby="tested-heading">
          <h3 className="heading" id="tested-heading">
            Tested cards
          </h3>
          <ul className="add-hits">
            {starters.map((s) => (
              <li key={s.repo}>
                <button
                  type="button"
                  className="add-hit"
                  onClick={() => pick(s)}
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
    </div>
  );
}
