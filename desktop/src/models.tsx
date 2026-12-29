// Every model in one place: what's running, the library as pictures of its files by
// type, downloads, and what fills the disk.
import { useEffect, useMemo, useState } from "react";
import {
  CircleCheck,
  Download,
  HardDrive,
  Link,
  LoaderCircle,
  Plus,
  Search,
  TriangleAlert,
  Unlink,
  type LucideIcon,
} from "lucide-react";
import {
  PROFILES,
  STATES,
  call,
  gpuList,
  holds,
  list,
  modelName,
  plural,
  reason,
  called,
  engineOf,
  shown,
  sum,
  type App,
  type ModelCard,
  type Peer,
  type Preset,
  type Worker,
} from "./data";
import { AddModel } from "./card-add";
import { Spark, useHistory, type Sample } from "./charts";
import { KIND_ICONS, Mini, filesOf, pictureOf } from "./flow";
import {
  KINDS,
  ggufQuality,
  kindOf,
  shapeOf,
  type Kind,
  type Shape,
} from "./flow-model";
import {
  ACTIVE,
  FAMILY_SHORT,
  JOB_WORDS,
  PARTIAL,
  auxiliary,
  gigabytes,
  lifeOf,
  relative,
  shortRevision,
  useJobs,
  type Catalog,
  type Job,
  type Life,
  type Starter,
  type Stored,
} from "./lifecycle";
import { Meter, memory, usage } from "./memory-bar";
import { pace } from "./performance";
import { machines, spotName } from "./placement";
import { studioFilter } from "./studios";
import { Button, Confirm, Copy, Setup, Working } from "./ui";

type Group = "running" | "idle" | "failed";
type Status = {
  group: Group;
  text: string;
  tone?: "muted" | "bad";
  // A dot for a model that's running, else an icon.
  icon?: LucideIcon;
  spin?: boolean;
};
type Entry = {
  id: string;
  name: string;
  kind: Kind;
  shape: Shape;
  status: Status;
  // What the search box looks through.
  words: string;
  family: string;
  open: () => void;
  deploy?: () => void;
};

const on = (workers: Worker[]) => {
  const nodes = [...new Set(workers.flatMap(machines).map(called))];
  return nodes.length > 1 ? plural(nodes.length, "peer") : nodes[0];
};
/** What a model's workers are doing, or undefined when none holds anything. */
function deployed(workers: Worker[]): Status | undefined {
  const is = (states: string[]) =>
    workers.filter((w) => w.online && states.includes(w.state));
  const ready = is(["ready", "draining"]);
  if (ready.length)
    return { group: "running", text: "Running on " + on(ready) };
  const starting = is([
    "provisioning",
    "waiting",
    "starting",
    "updating",
    "member",
  ]);
  if (starting.length)
    return {
      group: "running",
      text: "Starting on " + on(starting),
      icon: LoaderCircle,
      spin: true,
    };
  const failed = is(["failed"]);
  if (failed.length)
    return {
      group: "failed",
      text: failed.every((w) => w.ran)
        ? "Stopped unexpectedly"
        : "Failed to start",
      tone: "bad",
      icon: TriangleAlert,
    };
  if (is(["unhealthy"]).length)
    return {
      group: "failed",
      text: "Not responding",
      tone: "bad",
      icon: TriangleAlert,
    };
}
/** What to say about a saved card in a few words. */
export function statusOf(card: ModelCard, life: Life): Status {
  const { job } = life;
  if (life.broken.length)
    return {
      group: "failed",
      text: `Missing ${life.broken[0].role === "Draft" ? "its draft" : "an adapter"}`,
      tone: "bad",
      icon: TriangleAlert,
    };
  if (!life.aux) {
    const now = deployed(life.deployments);
    if (now) return now;
  }
  if (job && [...ACTIVE, ...PARTIAL].includes(job.state) && !life.downloaded)
    return {
      group: "idle",
      text:
        (PARTIAL.includes(job.state) ? "Download " : "") +
        (PARTIAL.includes(job.state)
          ? JOB_WORDS[job.state].toLowerCase()
          : JOB_WORDS[job.state]) +
        (job.total ? `, ${Math.floor((100 * job.bytes) / job.total)}%` : ""),
      tone: job.state === "failed" ? "bad" : undefined,
      icon: job.state === "failed" ? TriangleAlert : Download,
    };
  if (life.aux) {
    const hosts = life.attachedTo.map((c) => c.name);
    return {
      group: life.serving.length ? "running" : "idle",
      text: hosts.length ? "For " + list(hosts) : "Not attached to a model",
      tone: "muted",
      icon: hosts.length ? Link : Unlink,
    };
  }
  return life.downloaded
    ? {
        group: "idle",
        text: "Downloaded",
        tone: "muted",
        icon: CircleCheck,
      }
    : {
        group: "idle",
        text: "Not downloaded",
        tone: "muted",
        icon: Download,
      };
}

/** The library, with the parts of each downloaded card once they've been read. */
export function useCatalog(warn: (text: string) => void) {
  const [catalog, setCatalog] = useState<Catalog>();
  // Read from the files themselves, so asked for once each time the page opens.
  const [read, setRead] = useState<Catalog["layouts"]>();
  const load = () =>
    call("cards")
      .then(setCatalog)
      .catch((e) => warn(reason(e)));
  const missing = catalog?.cards.some(
    (c) => catalog.cache[c.id] && !catalog.layouts?.[c.id],
  );
  useEffect(() => {
    if (!missing || read) return;
    let stale = false;
    call("cards", { action: "layouts" })
      .then(({ layouts }) => !stale && setRead(layouts ?? {}))
      // Without them, a picture shows the model as one part.
      .catch(() => !stale && setRead({}));
    return () => {
      stale = true;
    };
  }, [missing, !read]);
  const full = useMemo(
    () =>
      catalog && {
        ...catalog,
        layouts: { ...read, ...catalog.layouts },
      },
    [catalog, read],
  );
  return { catalog: full, setCatalog, load };
}

// Home opens Models on a studio branch, such as "audio/speak", to show the families
// that can drive it. A family works too.
const matches = (filter: string, entry: Entry) =>
  !filter ||
  entry.kind === filter ||
  entry.family === filter ||
  !!studioFilter(filter)?.families.includes(entry.family);
const GROUPS: [Group | "", string][] = [
  ["", "All"],
  ["running", "Running"],
  ["idle", "Not running"],
  ["failed", "Failed"],
];

export function Models(app: App & { preset: Preset }) {
  const { go, run, peers, status, preset } = app;
  // Add a model, opened on a tested card when one was picked here.
  const [adding, setAdding] = useState<{ starter?: Starter } | false>(
    preset.add ? {} : false,
  );
  const [query, search] = useState("");
  const [type, setType] = useState(preset.family ?? "");
  const [group, setGroup] = useState<Group | "">("");
  const [spot, aim] = useState(
    preset.node ? { node: preset.node, gpus: preset.gpus ?? [] } : undefined,
  );
  const [error, warn] = useState("");
  const [busy, wait] = useState(false);
  const [removing, confirmRemove] = useState<Stored>();
  const [cancelling, confirmCancel] = useState<Job>();
  const { catalog, setCatalog, load } = useCatalog(warn);
  const { jobs, error: jobError, refresh, setJobs } = useJobs(load);
  useEffect(() => {
    load();
  }, []);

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

  async function act(action: string, id: string) {
    wait(true);
    warn("");
    try {
      const result = await call("cards", { action, id });
      if (action === "remove-download") {
        setCatalog(result);
        refresh();
      } else {
        setJobs(result);
        refresh();
      }
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }

  const cards = catalog?.cards ?? [];
  const entries: Entry[] = cards.map((c) => {
    const life = lives.get(c.id)!;
    return {
      id: c.id,
      name: c.name,
      kind: kindOf(c.family),
      family: c.family === "vlm" ? "llm" : c.family,
      shape: pictureOf(c, catalog!, life, { jobs: jobs?.jobs }),
      status: statusOf(c, life),
      words: [c.name, c.repo, c.id, FAMILY_SHORT[c.family]].join(" "),
      open: () => go("Card", { cardId: c.id }),
      deploy:
        life.aux || life.broken.length || life.serving.length
          ? undefined
          : () => go("Deploy", { cardId: c.id, ...spot }),
    };
  });
  if (catalog) {
    // The built-in models have no card.
    for (const [profile, p] of Object.entries(PROFILES)) {
      const mine = workers.filter((w) => w.profile === profile);
      const now = deployed(mine);
      entries.push({
        id: "profile/" + profile,
        name: p.name,
        kind: "text",
        family: "llm",
        shape: shapeOf(
          { family: "llm", repo: "" },
          { bytes: p.gib * 1024 ** 3, state: mine.length ? "have" : "get" },
        ),
        status: now ?? {
          group: "idle",
          text: mine.length ? "Installed" : "Not downloaded",
          tone: "muted",
          icon: mine.length ? CircleCheck : Download,
        },
        words: p.name + " built in",
        open: () => go("Card", { profile }),
        deploy:
          now?.group === "running"
            ? undefined
            : () => go("Deploy", { profile, ...spot }),
      });
    }
    // So do external and simulated servers, and a worker whose card was deleted.
    const loose = workers.filter(
      (w) =>
        !(w.profile in PROFILES) && !cards.some((c) => c.id === w.card?.id),
    );
    for (const id of new Set(loose.map((w) => w.id))) {
      const mine = loose.filter((w) => w.id === id);
      const { card } = mine[0];
      const family = card?.family ?? mine[0].family ?? "llm";
      entries.push({
        id: "worker/" + id,
        name: card?.name ?? id,
        kind: kindOf(family),
        family,
        shape: shapeOf(card ?? { family, repo: "" }, { state: "have" }),
        status: deployed(mine) ?? {
          group: "idle",
          text: "Not running",
          tone: "muted",
          icon: CircleCheck,
        },
        words: [id, modelName(mine[0])].join(" "),
        open: () => go("Card", { worker: mine[0] }),
      });
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  if (adding)
    return (
      <AddModel
        catalog={catalog}
        family={
          studioFilter(type)?.families[0] ?? (type in KIND_ICONS ? "" : type)
        }
        engine={engineOf(peers)}
        starter={adding.starter}
        back={() => {
          setAdding(false);
          load();
        }}
        created={(card) => go("Card", { cardId: card.id })}
      />
    );

  const text = query.trim().toLowerCase();
  const found = entries.filter(
    (e) => matches(type, e) && e.words.toLowerCase().includes(text),
  );
  const shown = found.filter((e) => !group || e.status.group === group);
  const special =
    type && !(type in KIND_ICONS)
      ? (studioFilter(type)?.label ?? FAMILY_SHORT[type] ?? type)
      : "";
  const openJobs = (jobs?.jobs ?? []).filter(
    (j) => ACTIVE.includes(j.state) || PARTIAL.includes(j.state),
  );
  const live = workers.filter((w) => holds(w) && !(w.members && w.rank !== 0));
  const files = catalog ? stored(catalog) : [];

  return (
    <div className="page mc">
      <header className="row mc-head">
        <h1 className="display grow">Models</h1>
        <label className="mc-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search models"
            placeholder="Search models"
            value={query}
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && search("")}
          />
        </label>
        <Button
          variant="primary"
          disabled={!catalog}
          onClick={() => setAdding({})}
        >
          <Plus size={16} />
          Add a model
        </Button>
      </header>
      {(error || jobError) && (
        <div className="bad wrap" role="alert">
          {error || jobError}
        </div>
      )}
      {spot && (
        <div className="mc-aim" role="status">
          <span>
            Pick a model to deploy on {called(spot.node)}
            {spot.gpus.length > 0 && `, ${gpuList(spot.gpus)}`}.
          </span>
          <Button variant="ghost" size="sm" onClick={() => aim(undefined)}>
            Any GPU
          </Button>
        </div>
      )}
      <Running
        app={app}
        workers={live}
        catalog={catalog}
        jobs={openJobs}
        active={jobs?.active ?? ""}
        busy={busy}
        act={act}
        cancel={confirmCancel}
      />

      {!catalog && !error && <Working>Opening the library</Working>}
      {catalog && (
        <div className="row mc-filters">
          <div className="seg-pick" role="group" aria-label="Show">
            {GROUPS.map(([id, label]) => (
              <button
                key={label}
                type="button"
                aria-pressed={group === id}
                onClick={() => setGroup(id)}
              >
                {label}
                <span className="numeric">
                  {found.filter((e) => !id || e.status.group === id).length}
                </span>
              </button>
            ))}
          </div>
          <select
            className="in mc-type push"
            aria-label="Type"
            value={type}
            onChange={(e) => setType(e.target.value)}
          >
            <option value="">All types</option>
            {special && <option value={type}>{special}</option>}
            {KINDS.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label}
              </option>
            ))}
          </select>
        </div>
      )}
      {catalog && !cards.length && !text && !group && (
        <Start
          starters={catalog.examples.filter(
            (s) =>
              !type ||
              kindOf(s.family) === type ||
              s.family === type ||
              studioFilter(type)?.families.includes(s.family),
          )}
          add={() => setAdding({})}
          pick={(starter) => setAdding({ starter })}
        />
      )}
      {catalog && !shown.length && (cards.length > 0 || text || group) && (
        <div className="mc-none">
          <p className="heading">
            {special && !text && !group
              ? `No model for ${special} yet`
              : "No model matches"}
          </p>
          <p className="muted">
            Clear the search and filters, or look on Hugging Face.
          </p>
          <div className="row">
            <Button
              onClick={() => {
                search("");
                setType("");
                setGroup("");
              }}
            >
              Clear filters
            </Button>
            <Button variant="ghost" onClick={() => setAdding({})}>
              Add a model
            </Button>
          </div>
        </div>
      )}
      {KINDS.map(({ id, label }) => {
        const mine = shown.filter((e) => e.kind === id);
        const size = sum(
          files.filter((f) => f.kind === id),
          (f) => f.file.bytes,
        );
        const Icon = KIND_ICONS[id];
        if (!mine.length) return null;
        return (
          <section key={id} className="group" data-type={id} aria-label={label}>
            <div className="group-head">
              <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
              <h2 className="title">{label}</h2>
              <span className="numeric muted">{mine.length}</span>
              {size > 0 && (
                <span className="muted push">{gigabytes(size)} on disk</span>
              )}
            </div>
            <div className="tiles">
              {mine.map((e) => (
                <Tile key={e.id} entry={e} />
              ))}
            </div>
          </section>
        );
      })}
      {catalog && jobs && (
        <Disk
          files={files}
          total={jobs.total}
          free={jobs.free}
          busy={busy}
          remove={confirmRemove}
        />
      )}
      {catalog && (
        <section className="group" aria-label="Use from an app">
          <div className="group-head">
            <h2 className="title">Use from an app</h2>
            <span className="muted">Works with any OpenAI client</span>
          </div>
          <div className="copybox">
            <span className="code wrap">
              http://127.0.0.1:{status.options.port}/v1
            </span>
            <Copy
              ghost
              label="Copy URL"
              text={`http://127.0.0.1:${status.options.port}/v1`}
            />
            <Button variant="ghost" size="sm" onClick={() => go("Settings")}>
              Get a key
            </Button>
          </div>
        </section>
      )}

      {removing && (
        <Confirm
          title="Remove downloaded weights?"
          keep="Keep weights"
          action="Remove weights"
          onClose={() => confirmRemove(undefined)}
          onConfirm={() => {
            act("remove-download", removing.key);
            confirmRemove(undefined);
          }}
        >
          Models that use these files download them again before they deploy on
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
            act("cancel-download", cancelling.key);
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

function Tile({ entry }: { entry: Entry }) {
  const { name, shape, status, open, deploy } = entry;
  const Icon = status.icon;
  return (
    <article className="tile">
      <Mini
        shape={shape}
        running={status.group === "running" && shape.kind !== "part"}
      />
      <div className="tile-text">
        <h3>
          <button type="button" className="tile-open cut" onClick={open}>
            {name}
          </button>
        </h3>
        <div className={"state tile-line " + (status.tone ?? "")}>
          {Icon ? (
            <Icon
              size={14}
              className={status.spin ? "lt-spin" : undefined}
              aria-hidden="true"
            />
          ) : (
            <span className="lt-dot lt-dot-ready" />
          )}
          <span className="cut">{status.text}</span>
        </div>
      </div>
      {deploy && (
        <Button
          size="sm"
          className="tile-deploy"
          aria-label={"Deploy " + name}
          onClick={deploy}
        >
          Deploy
        </Button>
      )}
    </article>
  );
}

function Running({
  app,
  workers,
  catalog,
  jobs,
  active,
  busy,
  act,
  cancel,
}: {
  app: App;
  workers: Worker[];
  catalog?: Catalog;
  jobs: Job[];
  active: string;
  busy: boolean;
  act: (action: string, id: string) => void;
  cancel: (job: Job) => void;
}) {
  const { go, peers } = app;
  const nodes = [
    ...new Set(workers.filter((w) => w.online).map((w) => w.node)),
  ];
  const history = useHistory(nodes, 60);
  const cards = catalog?.cards ?? [];
  return (
    <section className="lives" aria-label="Running now">
      {workers.map((w) => (
        <Live
          key={w.node + "/" + w.id}
          w={w}
          app={app}
          peer={peers.find((p) => p.id === w.node)!}
          catalog={catalog}
          points={history?.[w.node] ?? []}
        />
      ))}
      {!workers.length && (
        <p className="muted live-none">
          No model is running. Pick one below and choose Deploy.
        </p>
      )}
      {jobs.map((job) => {
        const moving = ACTIVE.includes(job.state);
        const card = cards.find((c) => c.id === job.card_id);
        return (
          <div className="live" key={job.key}>
            <div className="live-name">
              {card ? (
                <button
                  type="button"
                  className="link heading cut"
                  onClick={() => go("Card", { cardId: job.card_id })}
                >
                  {job.name}
                </button>
              ) : (
                <span className="heading cut">{job.name}</span>
              )}
              <span
                className={
                  "state " + (job.state === "failed" ? "bad" : "muted")
                }
              >
                <Download size={14} aria-hidden="true" />
                {moving
                  ? JOB_WORDS[job.state]
                  : "Download " + JOB_WORDS[job.state].toLowerCase()}
              </span>
            </div>
            <div className="live-memory">
              <span
                className="membar"
                role="progressbar"
                aria-label={job.name + " download"}
                aria-valuemin={0}
                aria-valuemax={job.total || 1}
                aria-valuenow={job.bytes}
              >
                <i
                  className={"seg " + (moving ? "got" : "other")}
                  style={{
                    width: job.total
                      ? (100 * job.bytes) / job.total + "%"
                      : "0%",
                  }}
                />
              </span>
              <span className="numeric muted">
                {job.total > 0
                  ? `${gigabytes(job.bytes) || "0 GB"} of ${gigabytes(job.total)}` +
                    (job.from ? ` from ${called(job.from)}` : "")
                  : "Reading the file list"}
              </span>
              {job.error && <span className="bad wrap">{job.error}</span>}
            </div>
            <div className="live-speed" />
            <div className="row live-acts">
              {["starting", "downloading"].includes(job.state) && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => act("pause-download", job.key)}
                >
                  Pause
                </Button>
              )}
              {!moving && (
                <Button
                  size="sm"
                  disabled={busy || (!!active && active !== job.key)}
                  title={active ? "Another download is running" : undefined}
                  onClick={() => act("resume-download", job.key)}
                >
                  Resume
                </Button>
              )}
              {job.state !== "cancelling" && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => cancel(job)}
                >
                  Cancel
                </Button>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function Live({
  w,
  app,
  peer,
  catalog,
  points,
}: {
  w: Worker;
  app: App;
  peer: Peer;
  catalog?: Catalog;
  points: Sample[];
}) {
  const { go, run } = app;
  const card = catalog?.cards.find((c) => c.id === w.card?.id);
  const kind = kindOf(w.card?.family ?? w.family);
  const use = usage(w, peer, catalog);
  const { values, words } = pace(kind, w.id, points);
  const [label, dot] = STATES[shown(w)] ?? [w.state, "idle"];
  const serving = ["ready", "draining"].includes(w.state);
  const open = () =>
    card
      ? go("Card", { cardId: card.id })
      : w.profile in PROFILES
        ? go("Card", { profile: w.profile })
        : go("Card", { worker: w });
  const where = spotName(w);
  const group = w.members && w.rank === 0;
  return (
    <div className="live" data-type={kind}>
      <div className="live-name">
        <button type="button" className="link heading cut" onClick={open}>
          {modelName(w)}
        </button>
        <span className="state muted">
          <span className={"lt-dot lt-dot-" + (w.online ? dot : "idle")} />
          <span className="cut">
            {!w.online
              ? "Peer offline"
              : w.state === "ready"
                ? where
                : `${label} on ${where}`}
          </span>
        </span>
      </div>
      <div className="live-memory">
        {w.online && w.state === "provisioning" ? (
          <Setup w={w} local={peer.local} />
        ) : w.online && w.gpus.length > 0 && use.total > 0 ? (
          <>
            <Meter segments={use.segments} total={use.total} kind={kind} />
            <span className="numeric muted">
              {use.own ? `Uses ${memory(use.own)}, ` : ""}
              {memory(use.free)} free
            </span>
          </>
        ) : (
          <span className="muted">
            {w.fake
              ? "Simulated"
              : w.external
                ? "External server"
                : "Memory isn’t reported"}
          </span>
        )}
      </div>
      <div className="live-speed">
        {w.online && serving && (
          <>
            <Spark values={values.slice(-40)} />
            <span className="live-rate">
              <span className="strong">{words || w.id}</span>
              <span className="muted">
                {w.active} of {w.capacity} busy
              </span>
            </span>
          </>
        )}
      </div>
      <div className="row live-acts">
        {w.online && w.state === "ready" && w.chat_capable !== false && (
          <Button size="sm" onClick={() => go("Chat", { worker: w })}>
            Try it
          </Button>
        )}
        {w.online && w.managed && (!w.members || group) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={
              // A split model can be stopped while its machines get ready.
              (!group && ["provisioning", "updating"].includes(w.state)) ||
              (w.state === "draining" && w.active > 0)
            }
            title={
              w.active > 0
                ? `Lets ${plural(w.active, "request")} finish and takes no new ones`
                : undefined
            }
            onClick={() =>
              group
                ? run("group", {
                    action: "stop",
                    id: w.id,
                    members: w.members,
                  })
                : run("worker", {
                    id: w.id,
                    node: w.node,
                    action: w.active > 0 ? "drain" : "stop",
                  })
            }
          >
            {w.active > 0 && !group ? "Drain" : "Stop"}
          </Button>
        )}
      </div>
    </div>
  );
}

type OnDisk = { file: Stored; users: ModelCard[]; kind: Kind | "none" };
/** Each downloaded checkpoint, with the models that use it. Largest first. */
function stored(catalog: Catalog): OnDisk[] {
  const users = new Map<string, ModelCard[]>();
  const kinds = new Map<string, Kind>();
  for (const card of catalog.cards) {
    for (const part of lifeOf(card, catalog, []).parts) {
      const key = part.stored?.key;
      if (!key) continue;
      if (part.own) kinds.set(key, kindOf(card.family));
      if (!auxiliary(card.family))
        users.set(key, [...(users.get(key) ?? []), card]);
    }
  }
  return catalog.downloads
    .map((file) => {
      const mine = users.get(file.key) ?? [];
      return {
        file,
        users: mine,
        kind: mine.length
          ? (kinds.get(file.key) ?? kindOf(mine[0].family))
          : ("none" as const),
      };
    })
    .sort((a, b) => b.file.bytes - a.file.bytes);
}
const contents = ({ selection, revision }: Stored) =>
  [
    selection?.tokenizer
      ? "tokenizer"
      : selection?.gguf
        ? ggufQuality(selection.gguf) + " GGUF"
        : (selection?.folder ?? "checkpoint"),
    shortRevision(revision),
  ].join(" ");

/** What fills this machine's disk, and which files no model needs. */
function Disk({
  files,
  total,
  free,
  busy,
  remove,
}: {
  files: OnDisk[];
  total: number;
  free: number;
  busy: boolean;
  remove: (file: Stored) => void;
}) {
  const [unused, only] = useState(false);
  const models = sum(files, (f) => f.file.bytes);
  const parts = [...KINDS, { id: "none" as const, label: "No model uses" }].map(
    ({ id, label }) => ({
      id: id as string,
      label,
      bytes: sum(
        files.filter((f) => f.kind === id),
        (f) => f.file.bytes,
      ),
    }),
  );
  parts.push({
    id: "",
    label: "Other files",
    bytes: Math.max(0, total - free - models),
  });
  const segments = parts.filter((p) => p.bytes > 0);
  const tone = (id: string) => "seg " + (id ? "solid" : "other");
  const shown = files.filter((f) => !unused || !f.users.length);
  return (
    <section className="group" aria-label="Disk">
      <div className="group-head">
        <HardDrive size={18} strokeWidth={1.75} aria-hidden="true" />
        <h2 className="title">Disk on this machine</h2>
        <span className="muted push">
          {gigabytes(models) || "Nothing"} of models, {gigabytes(free)} free
        </span>
      </div>
      <div className="diskbar" aria-hidden="true">
        {segments.map(({ id, bytes }) => (
          <i
            key={id}
            className={tone(id)}
            data-type={id}
            style={{ width: (100 * bytes) / total + "%" }}
          >
            {bytes / total > 0.08 ? gigabytes(bytes) : ""}
          </i>
        ))}
      </div>
      <div className="legend">
        {segments.map(({ id, label, bytes }) => (
          <span key={id}>
            <i className={tone(id)} data-type={id} />
            {label}
            <span className="numeric muted">{gigabytes(bytes)}</span>
          </span>
        ))}
      </div>
      {files.length > 0 && (
        <details className="fold">
          <summary>
            Downloaded files{" "}
            <span className="muted">
              {plural(files.length, "checkpoint")}. Models that share one share
              its files.
            </span>
          </summary>
          <label className="check mc-gap">
            <input
              type="checkbox"
              checked={unused}
              onChange={(e) => only(e.target.checked)}
            />
            Only files no model uses
          </label>
          <div className="table-box">
            <table className="files">
              <thead>
                <tr>
                  <th scope="col" style={{ width: "36%" }}>
                    File
                  </th>
                  <th scope="col" style={{ width: "26%" }}>
                    Used by
                  </th>
                  <th scope="col" style={{ width: "14%" }}>
                    Last deployed
                  </th>
                  <th scope="col" className="end" style={{ width: "12%" }}>
                    Size
                  </th>
                  <th scope="col" style={{ width: "12%" }}>
                    <span className="hide">Action</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map(({ file, users }) => (
                  <tr key={file.key}>
                    <th scope="row" className="wrap">
                      {file.repo}{" "}
                      <span className="muted">{contents(file)}</span>
                    </th>
                    <td className={users.length ? undefined : "muted"}>
                      {users.length
                        ? list(users.map((c) => c.name))
                        : "No model"}
                    </td>
                    <td className="muted">
                      {file.used
                        ? relative(new Date(file.used).toISOString())
                        : "Not recorded"}
                    </td>
                    <td className="numeric end">{gigabytes(file.bytes)}</td>
                    <td className="end">
                      <Button
                        size="sm"
                        variant={users.length ? "ghost" : "secondary"}
                        disabled={busy}
                        aria-label={`Remove ${file.repo} ${contents(file)}`}
                        onClick={() => remove(file)}
                      >
                        Remove
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!shown.length && (
              <p className="muted mc-gap">A model uses every file.</p>
            )}
          </div>
        </details>
      )}
    </section>
  );
}

function Start({
  starters,
  add,
  pick,
}: {
  starters: Starter[];
  add: () => void;
  pick: (starter: Starter) => void;
}) {
  return (
    <section className="mc-none" aria-labelledby="start-heading">
      <h2 className="title" id="start-heading">
        Start with a model
      </h2>
      <p className="muted flow-about">
        Find one on Hugging Face, start from a card that’s been tested on this
        runtime, or deploy one of the built-in models below.
      </p>
      <div className="row">
        <Button onClick={add}>
          <Search size={16} />
          Search Hugging Face
        </Button>
      </div>
      {starters.length > 0 && (
        <>
          <h3 className="heading">Tested cards</h3>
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
        </>
      )}
    </section>
  );
}
