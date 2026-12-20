import { useState } from "react";
import { Check } from "lucide-react";
import {
  PROFILES,
  capital,
  count,
  gib,
  lastSeen,
  list,
  plural,
  short,
  sum,
  word,
  type App,
  type Card,
  type Peer,
  type Worker,
} from "./data";
import { Button, Setup, State } from "./ui";

const COLUMN = 424;
const TILE = 85;

const BECOMING: Record<string, string> = {
  provisioning: "is being set up",
  updating: "is being updated",
  starting: "is starting",
};

function headline({ peers, online, workers }: App) {
  const ready = new Set(
    workers.filter((w) => w.state === "ready").map((w) => w.id),
  ).size;
  const coming = workers.find((w) => BECOMING[w.state]);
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
        ? `, and ${coming.id} ${BECOMING[coming.state]}.`
        : ", but no model is taking requests.")
  );
}

function Activity({ w }: { w: Worker }) {
  return (
    <div className="between">
      <span className="heading cut">{w.id}</span>
      {w.online ? (
        <State value={w.state} />
      ) : (
        <span className="muted">Unreachable</span>
      )}
    </div>
  );
}

function Tile({
  card,
  peer,
  height,
  go,
}: {
  card: Card;
  peer: Peer;
  height: number;
  go: App["go"];
}) {
  const { worker, total, free, index } = card;
  const used = total ? (total - free) / total : 0;
  const fill = <span className="fill" style={{ height: used * 100 + "%" }} />;
  if (!peer.online)
    return (
      <div className="gpu gone" style={{ height: TILE }}>
        <div className="ingpu">
          {worker ? <Activity w={worker} /> : <span>Unreachable</span>}
          <div className="between numeric">
            <span>GPU {index}</span>
            {total > 0 && <span>{gib(total)} GiB</span>}
          </div>
        </div>
      </div>
    );
  if (!worker)
    return (
      <button
        className="gpu free"
        style={{ height }}
        aria-label={`Deploy a model to GPU ${index} on ${short(peer.id)}`}
        onClick={() => go("Deploy", { node: peer.id, gpus: [index] })}
      >
        {fill}
        <span className="ingpu">
          <span className="between">
            <span>{used < 0.1 ? "Free" : "No model"}</span>
            <span style={{ textDecoration: "underline" }}>Deploy here</span>
          </span>
          <span className="between numeric muted">
            <span>GPU {index}</span>
            {total > 0 && <span>{gib(free)} GiB free</span>}
          </span>
        </span>
      </button>
    );
  return (
    <div className="gpu" style={{ height }}>
      {fill}
      <div className="ingpu">
        <div className="stack tight">
          <Activity w={worker} />
          {worker.state === "provisioning" && (
            <Setup w={worker} local={peer.local} />
          )}
        </div>
        <div className="between numeric muted">
          <span>
            GPU {index}
            {worker.state === "ready" && `, ${worker.active} active`}
          </span>
          {total > 0 && (
            <span>
              {gib(total - free)} of {gib(total)} GiB
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function cardNames(cards: Card[]) {
  const names = new Map<string, number>();
  for (const c of cards) names.set(c.name, (names.get(c.name) || 0) + 1);
  return [...names].map(([name, n]) => (n > 1 ? `${n} × ${name}` : name));
}

function Column({ peer, scale, app }: { peer: Peer; scale: number; app: App }) {
  const { status, online, go } = app;
  const { metrics = {}, hardware = {} } = peer;
  const waiting = (peer.pending || 0) + (peer.behind || 0);
  // Simulated and external workers are not tied to a GPU this daemon manages.
  const loose = peer.workers.filter((w) => !w.gpus.length);
  const role = [
    peer.local && "This machine",
    peer.id === status.coordinator && peer.online && "coordinator",
  ].filter(Boolean);
  const moved = peer.workers
    .filter((w) =>
      online.some((p) =>
        p.workers.some((o) => o.id === w.id && o.state === "ready"),
      ),
    )
    .map((w) => {
      const there = online.filter((p) =>
        p.workers.some((o) => o.id === w.id && o.state === "ready"),
      );
      return `Requests for ${w.id} go to ${list(there.map((p) => short(p.id)))} for now.`;
    });
  return (
    <section
      aria-label={"Peer " + short(peer.id)}
      className="stack"
      style={{ gap: "var(--space-3)" }}
    >
      <div>
        <h2 className="code strong">{short(peer.id)}</h2>
        {peer.online ? (
          <div className="muted">
            {[
              ...(role.length ? [capital(role.join(", "))] : []),
              ...cardNames(peer.cards),
            ].join(". ") || "No GPU"}
          </div>
        ) : (
          <div className="warn">Offline, {lastSeen(peer.last_seen)}</div>
        )}
      </div>
      {peer.cards.map((card) => (
        <Tile
          key={card.index}
          card={card}
          peer={peer}
          height={Math.max(TILE, card.total * scale)}
          go={go}
        />
      ))}
      {loose.map((w) => (
        <div
          key={w.id}
          className={peer.online ? "gpu" : "gpu gone"}
          style={{ height: TILE }}
        >
          <div className="ingpu">
            <Activity w={w} />
            <div className="between numeric muted">
              <span>{w.external ? "External server" : "Simulated"}</span>
              <span>{w.active} active</span>
            </div>
          </div>
        </div>
      ))}
      {peer.online && !peer.cards.length && (
        <p className="muted">
          No NVIDIA GPU found. This peer can still take requests and pass them
          on.
        </p>
      )}
      {!peer.online && (
        <p className="muted">
          {[...moved, "Saved changes sync when this peer returns."].join(" ")}
        </p>
      )}
      {peer.metrics && (
        <details>
          <summary className="muted">Peer details</summary>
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
                    ` · ${count(peer.extraction_active)} active`}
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
      )}
    </section>
  );
}

export function Cluster(app: App) {
  const { peers, online, workers, go } = app;
  if (peers.length === 1 && !peers[0].workers.length)
    return <FirstRun {...app} />;
  // Scale so that the largest peer fills a column, without letting one small
  // GPU stretch to the full height.
  const largest = Math.max(
    96 * 1024,
    ...peers.map((p) => sum(p.cards, (c) => c.total)),
  );
  const ready = workers.filter((w) => w.state === "ready");
  const total = (key: string) => sum(online, (p) => p.metrics?.[key]);
  const timed = online.filter((p) => p.metrics?.ttft_ms > 0);
  const first =
    sum(timed, (p) => p.metrics.ttft_ms * p.metrics.requests) /
    sum(timed, (p) => p.metrics.requests);
  const stats: [string, string, string][] = [
    [
      "Active requests",
      count(sum(ready, (w) => w.active)),
      "of " + count(sum(ready, (w) => w.capacity)),
    ],
    ["Average output", total("tokens_per_second").toFixed(1), "tok/s"],
    ["Mean first token", first ? count(first) : "–", first ? "ms" : ""],
    ["Requests handled", count(total("requests")), ""],
  ];
  return (
    <div className="page">
      <div className="row">
        <div className="stack tight grow">
          <h1 className="title">Cluster</h1>
          <p className="prose muted">{headline(app)}</p>
        </div>
        <Button onClick={() => go("Intelligence")}>Cluster intelligence</Button>
        <Button onClick={() => go("Settings")}>Pair peer</Button>
        <Button variant="primary" onClick={() => go("Deploy")}>
          Deploy model
        </Button>
      </div>
      <div className="stack wide">
        <div className={peers.length === 1 ? "peers one" : "peers"}>
          {peers.map((peer) => (
            <Column
              key={peer.id}
              peer={peer}
              scale={COLUMN / largest}
              app={app}
            />
          ))}
        </div>
        {peers.some((p) => p.online && p.cards.length > 0) && (
          <p className="muted">
            A taller block has more memory. Shading shows how much is in use.
          </p>
        )}
      </div>
      <dl className="stats">
        {stats.map(([label, value, unit]) => (
          <div key={label}>
            <dt className="label muted">{label}</dt>
            <dd>
              {value} {unit && <span className="numeric muted">{unit}</span>}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

// The daemon reports toolkit problems as fixed sentences; say what to do next.
export function toolkitFix(error = "") {
  if (error.startsWith("CUDA Toolkit missing"))
    return "CUDA toolkit not found. Install CUDA 13, or set CUDA_HOME to the folder that holds nvcc and cuda.h and restart the daemon.";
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
      sglang_version: "1.0.0",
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
          <Button variant="ghost" size="lg" onClick={() => go("Deploy")}>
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
