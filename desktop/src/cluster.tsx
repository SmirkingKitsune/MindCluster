// The cluster at a glance: its machines and what holds each GPU's memory, how busy it
// is, and the first deployment when there is nothing yet.
import { useEffect, useMemo, useState } from "react";
import { Check } from "lucide-react";
import {
  PROFILES,
  call,
  capital,
  count,
  gib,
  list,
  plural,
  called,
  engineOf,
  shown,
  sum,
  word,
  type App,
  type Card,
  type Peer,
  type Worker,
} from "./data";
import { Spark, useHistory, type Sample } from "./charts";
import { KINDS, kindOf } from "./flow-model";
import type { Catalog } from "./lifecycle";
import { Engines } from "./engine";
import { Meter, holding } from "./memory-bar";
import { NodeMap, barWidth, chip } from "./nodemap";
import { Button, Setup, State } from "./ui";

const BECOMING: Record<string, string> = {
  provisioning: "is being set up",
  waiting: "is waiting for another machine",
  updating: "is being updated",
  loading: "is loading",
  starting: "is starting",
};

function headline({ peers, online, workers }: App) {
  const ready = new Set(
    workers.filter((w) => w.state === "ready").map((w) => w.id),
  ).size;
  const coming = workers.find((w) => BECOMING[shown(w)]);
  const where =
    peers.length === 1
      ? "This machine is online"
      : online.length === peers.length
        ? `${peers.length === 2 ? "Both" : "All " + word(peers.length)} peers are online`
        : `${capital(word(online.length))} of ${word(peers.length)} peers ${online.length === 1 ? "is" : "are"} online`;
  return (
    where +
    (ready
      ? `, and ${word(ready)} model${ready === 1 ? " is" : "s are"} taking requests.`
      : coming
        ? `, and ${coming.id} ${BECOMING[shown(coming)]}.`
        : ", but no model is taking requests.")
  );
}

const typeOf = (w: Worker) => kindOf(w.card?.family ?? w.family);

/** A GPU on the map, what holds it, and how much of its memory is in use. */
function Gpu({
  card,
  peer,
  peers,
  catalog,
  go,
}: {
  card: Card;
  peer: Peer;
  peers: Peer[];
  catalog?: Catalog;
  go: App["go"];
}) {
  const { worker, total, free, index } = card;
  const name = (
    <span className="muted">
      GPU {index}
      <span className="chip">, {chip(card.name)}</span>
    </span>
  );
  const open = (w: Worker) =>
    catalog?.cards.some((c) => c.id === w.card?.id)
      ? go("Card", { cardId: w.card!.id })
      : !w.card && w.profile in PROFILES
        ? go("Card", { profile: w.profile })
        : go("Card", { worker: w });
  return (
    <div className="node-gpu">
      <div className="node-row">
        {worker ? (
          <>
            <span className="strong cut">{worker.id}</span>
            {peer.online ? (
              <State value={shown(worker)} />
            ) : (
              <span className="muted">Unreachable</span>
            )}
          </>
        ) : (
          <span className="strong">
            {!peer.online
              ? "Unreachable"
              : total && (total - free) / total >= 0.1
                ? "No model"
                : "Free"}
          </span>
        )}
        {name}
        {peer.online &&
          (worker ? (
            <Button
              size="sm"
              variant="ghost"
              className="push"
              aria-label={"Open " + worker.id}
              onClick={() => open(worker)}
            >
              Open
            </Button>
          ) : (
            <Button
              size="sm"
              className="push"
              aria-label={`Deploy a model to GPU ${index} on ${called(peer.id)}`}
              onClick={() => go("Models", { node: peer.id, gpus: [index] })}
            >
              Deploy here
            </Button>
          ))}
      </div>
      {worker?.state === "provisioning" && peer.online && (
        <Setup w={worker} local={peer.local} />
      )}
      {total > 0 && (
        <span className="node-meter">
          <Meter
            segments={peer.online ? holding(card, peer, catalog) : []}
            total={total * 1024 ** 2}
            kind={worker && typeOf(worker)}
            tall
            width={barWidth(peers, total)}
          />
          <span className="numeric muted">
            {peer.online
              ? `${Math.round((total - free) / 1024)} of ${Math.round(total / 1024)} GiB`
              : `${Math.round(total / 1024)} GiB`}
          </span>
        </span>
      )}
    </div>
  );
}

/** What the map says under a machine's GPUs: servers tied to none of them, and where
 * its requests go while it's away. */
function Rest({ peer, online }: { peer: Peer; online: Peer[] }) {
  // Simulated and external workers are not tied to a GPU this daemon manages.
  const loose = peer.workers.filter((w) => !w.gpus.length);
  const moved = peer.online
    ? []
    : peer.workers.flatMap((w) => {
        const there = online.filter((p) =>
          p.workers.some((o) => o.id === w.id && o.state === "ready"),
        );
        return there.length
          ? [
              `Requests for ${w.id} go to ${list(there.map((p) => called(p.id)))} for now.`,
            ]
          : [];
      });
  return (
    <>
      {loose.map((w) => (
        <div key={w.id} className="node-row node-loose">
          <span className="strong cut">{w.id}</span>
          {peer.online ? (
            <State value={shown(w)} />
          ) : (
            <span className="muted">Unreachable</span>
          )}
          <span className="muted push">
            {w.external ? "External server" : "Simulated"},{" "}
            <span className="numeric">{w.active} active</span>
          </span>
        </div>
      ))}
      {!peer.online && (
        <p className="muted">
          {[...moved, "Saved changes sync when this peer returns."].join(" ")}
        </p>
      )}
    </>
  );
}

function Details({ peer }: { peer: Peer }) {
  const { metrics, hardware = {} } = peer;
  const waiting = (peer.pending || 0) + (peer.behind || 0);
  if (!metrics) return null;
  return (
    <details>
      <summary>
        <span className="code">{called(peer.id)}</span> details
      </summary>
      <dl className="facts">
        <dt>Requests handled</dt>
        <dd className="numeric">{count(metrics.requests)}</dd>
        <dt>Reused from cache</dt>
        <dd className="numeric">{count(metrics.cached_tokens)} tok</dd>
        <dt>Mean first token</dt>
        <dd className="numeric">
          {metrics.ttft_ms ? count(metrics.ttft_ms) + " ms" : "No data"}
        </dd>
        {peer.online && peer.extraction_backlog != null && (
          <>
            <dt>Memory extraction</dt>
            <dd className="numeric">
              {count(peer.extraction_backlog)} pending
              {peer.extraction_active != null &&
                `, ${count(peer.extraction_active)} active`}
            </dd>
          </>
        )}
        <dt>CUDA toolkit</dt>
        <dd className="numeric">{hardware.native?.cuda || "Not ready"}</dd>
        {peer.online && waiting > 0 && (
          <>
            <dt>Waiting to sync</dt>
            <dd className="numeric">{plural(waiting, "change")}</dd>
          </>
        )}
      </dl>
    </details>
  );
}

const MINUTE = 60000;
/** The last hour of all machines together, minute by minute. */
function together(history: Record<string, Sample[]>) {
  const minutes = new Map<number, Sample[][]>();
  for (const points of Object.values(history)) {
    const mine = new Map<number, Sample[]>();
    for (const p of points) {
      const at = Math.floor(p.at / MINUTE);
      mine.set(at, [...(mine.get(at) ?? []), p]);
    }
    for (const [at, found] of mine)
      minutes.set(at, [...(minutes.get(at) ?? []), found]);
  }
  const times = [...minutes.keys()].sort((a, b) => a - b);
  if (!times.length) return { active: [], output: [], first: [], handled: [] };
  // What each machine averaged in the minute, added up.
  const total = (at: number, value: (p: Sample) => number | undefined) =>
    sum(minutes.get(at) ?? [], (points) => {
      const known = points.map(value).filter((v) => v !== undefined);
      return known.length ? sum(known, (v) => v) / known.length : 0;
    });
  const range = Array.from(
    { length: times[times.length - 1] - times[0] + 1 },
    (_, i) => times[0] + i,
  );
  const lines = (value: (p: Sample) => number | undefined) =>
    range.map((at) => (minutes.has(at) ? total(at, value) : null));
  let handled = 0;
  return {
    active: lines((p) => p.active),
    output: lines((p) => p.tokens_per_second),
    first: range.map((at) => {
      const timed = (minutes.get(at) ?? []).flat().filter((p) => p.ttft_ms);
      return timed.length ? sum(timed, (p) => p.ttft_ms!) / timed.length : null;
    }),
    handled: range.map(
      (at) =>
        (handled += minutes.has(at)
          ? total(at, (p) => p.requests_per_second) * 60
          : 0),
    ),
  };
}

export function Cluster(app: App) {
  const { peers, online, workers, go, status } = app;
  const [catalog, setCatalog] = useState<Catalog>();
  useEffect(() => {
    // It only helps to open a model's page, so the map does without it.
    call("cards")
      .then(setCatalog)
      .catch(() => {});
  }, []);
  const history = useHistory(
    online.map((p) => p.id),
    60,
  );
  const hour = useMemo(() => together(history ?? {}), [history]);
  if (peers.length === 1 && !peers[0].workers.length)
    return <FirstRun {...app} />;
  const ready = workers.filter((w) => w.state === "ready");
  const total = (key: string) => sum(online, (p) => p.metrics?.[key]);
  const timed = online.filter((p) => p.metrics?.ttft_ms > 0);
  const first =
    sum(timed, (p) => p.metrics.ttft_ms * p.metrics.requests) /
    sum(timed, (p) => p.metrics.requests);
  const figures: [string, string, string, (number | null)[]][] = [
    [
      "Active requests",
      count(sum(ready, (w) => w.active)),
      "of " + count(sum(ready, (w) => w.capacity)),
      hour.active,
    ],
    [
      "Average output",
      total("tokens_per_second").toFixed(1),
      "tok/s",
      hour.output,
    ],
    [
      "Mean first token",
      first ? count(first) : "–",
      first ? "ms" : "",
      hour.first,
    ],
    ["Requests handled", count(total("requests")), "", hour.handled],
  ];
  const kinds = new Set(
    peers.flatMap((p) =>
      p.cards.flatMap((c) => (c.worker ? typeOf(c.worker) : [])),
    ),
  );
  return (
    <div className="page mc">
      <header className="row mc-head">
        <div className="stack tight grow">
          <h1 className="display">Cluster</h1>
          <p className="muted">{headline(app)}</p>
        </div>
        <Button onClick={() => go("Intelligence")}>Cluster intelligence</Button>
        <Button onClick={() => go("Settings")}>Pair peer</Button>
        <Button variant="primary" onClick={() => go("Models")}>
          Deploy a model
        </Button>
      </header>
      <section className="stack wide" aria-label="Machines">
        <NodeMap
          peers={peers}
          coordinator={status.coordinator}
          gpu={(card, peer) => (
            <Gpu
              card={card}
              peer={peer}
              peers={peers}
              catalog={catalog}
              go={go}
            />
          )}
          more={(peer) => <Rest peer={peer} online={online} />}
        />
        {online.some((p) => p.cards.length > 0) && (
          <div className="legend">
            {KINDS.filter((k) => kinds.has(k.id)).map((k) => (
              <span key={k.id}>
                <i className="seg solid" data-type={k.id} />
                {k.label}
              </span>
            ))}
            <span>
              <i className="seg other" />
              Other programs
            </span>
            <span>
              <i className="seg none" />
              Free
            </span>
            {peers.flatMap((p) => p.cards).length > 1 && (
              <span className="muted">
                A longer bar is a GPU with more memory.
              </span>
            )}
          </div>
        )}
      </section>
      <dl className="figures">
        {figures.map(([label, value, unit, values]) => (
          <div key={label}>
            <dt className="muted">{label}</dt>
            <dd>
              <span className="figure">{value}</span>
              {unit && <span className="muted">{unit}</span>}
            </dd>
            <Spark values={values} />
          </div>
        ))}
      </dl>
      <Engines {...app} />
      {peers.some((p) => p.metrics) && (
        <section className="folds" aria-label="Machine details">
          {peers.map((p) => (
            <Details key={p.id} peer={p} />
          ))}
        </section>
      )}
    </div>
  );
}

// The daemon reports toolkit problems as fixed sentences; say what to do next.
export function toolkitFix(error = "") {
  if (error.startsWith("CUDA Toolkit missing"))
    return "CUDA toolkit not found. Install CUDA 13, or set CUDA_HOME to the folder that holds nvcc and cuda.h and restart the daemon.";
  if (error.startsWith("CUDA Toolkit incomplete"))
    return "Part of the CUDA toolkit is missing. Install the full CUDA 13 toolkit, not only its compiler.";
  if (error.includes("CUDA 13"))
    return "This machine has a different CUDA version. Install the CUDA 13 toolkit.";
  if (error.includes("C++ compiler"))
    return "No C++ compiler found. Install one, such as g++.";
  return error;
}

function Ok({ children }: { children: React.ReactNode }) {
  return (
    <div className="state">
      <Check size={16} strokeWidth={1.75} color="var(--success)" />
      <span>{children}</span>
    </div>
  );
}

function FirstRun({ run, go, peers, status }: App) {
  const [profile, choose] = useState("qwen3");
  const [sending, wait] = useState(false);
  const { cards, hardware = {} } = peers[0];
  const native = hardware.native;
  const best = [...cards].sort((a, b) => b.free - a.free)[0];
  const fits = (key: string) =>
    !best?.total || best.free >= PROFILES[key].gib * 1024;
  const able = Object.keys(PROFILES).filter(fits);
  const ready = !!best && !native?.error;
  async function deploy() {
    wait(true);
    await run("worker", {
      action: "deploy",
      profile,
      id: profile,
      node: status.id,
      gpus: [best.index],
      port: 30000,
      revision: "main",
      runtime: "native",
      install: "auto",
      sglang_version: engineOf(peers),
    });
    wait(false);
  }
  return (
    <div className="page">
      <div className="start">
        <div className="stack">
          <h1 className="display">Deploy your first model</h1>
          <p className="prose muted">
            MindCluster is running on this machine, with no models yet. Choose
            one and it sets up SGLang, downloads the weights and starts taking
            requests.
          </p>
        </div>
        <fieldset>
          <legend className="heading" style={{ paddingBottom: 8 }}>
            Model
          </legend>
          <div className="two">
            {Object.entries(PROFILES).map(([key, p]) => (
              <label className="pick" key={key}>
                <input
                  type="radio"
                  name="first"
                  checked={profile === key}
                  onChange={() => choose(key)}
                />
                <span className="stack tight">
                  <span className="heading">{p.name}</span>
                  <span className="muted">{p.first}</span>
                  <span className="numeric muted">{p.gib} GiB of weights</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        {hardware.arch && (
          <section className="stack">
            <h2 className="heading">This machine</h2>
            {!best ? (
              <div className="note">
                No NVIDIA GPU found. Check that the NVIDIA driver is installed
                and that nvidia-smi runs in a terminal.
              </div>
            ) : (
              <>
                {able.length ? (
                  <Ok>
                    {best.name}
                    {best.total > 0 &&
                      ` with ${gib(best.free)} GiB of memory free`}
                    .{" "}
                    {able.length > 1
                      ? "Either model fits."
                      : `${PROFILES[able[0]].name} fits, but ${list(
                          Object.keys(PROFILES)
                            .filter((key) => !fits(key))
                            .map((key) => PROFILES[key].name),
                        )} doesn’t.`}
                  </Ok>
                ) : (
                  <div className="note">
                    {best.name} has {gib(best.free)} GiB of memory free, which
                    is too little for either model. Close other programs that
                    use the GPU.
                  </div>
                )}
                {native?.error ? (
                  <div className="note">
                    {toolkitFix(native.error)} You can also run the model in
                    Docker, under More options.
                  </div>
                ) : (
                  <Ok>
                    CUDA toolkit {native?.cuda} and a C++ compiler are
                    installed.
                  </Ok>
                )}
              </>
            )}
          </section>
        )}
        <div className="row">
          <Button
            variant="primary"
            size="lg"
            disabled={!ready || !fits(profile) || sending}
            onClick={deploy}
          >
            Deploy {PROFILES[profile].name}
          </Button>
          <Button
            variant="ghost"
            size="lg"
            onClick={() => go("Deploy", { profile })}
          >
            More options
          </Button>
          <Button variant="ghost" size="lg" onClick={() => go("Intelligence")}>
            Cluster intelligence
          </Button>
        </div>
        <p
          className="muted"
          style={{
            paddingTop: "var(--space-5)",
            borderTop: "1px solid var(--line)",
          }}
        >
          Is MindCluster already on another machine?{" "}
          <button className="link" onClick={() => go("Settings")}>
            Pair the two
          </button>{" "}
          to share models, chats and memory.
        </p>
      </div>
    </div>
  );
}
