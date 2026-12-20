import {
  gpuList,
  holds,
  modelName,
  plural,
  short,
  type App,
  type Worker,
} from "./data";
import { Button, Copy, Section, Setup, State } from "./ui";

const order = ["failed", "unhealthy", "ready", "draining", "member"];
const weight = (w: Worker) =>
  w.online ? (order.indexOf(w.state) + order.length) % order.length : 9;

// A worker that has launched before records its environment or image digest.
const installed = (w: Worker) =>
  !!w.environment ||
  (w.runtime === "docker" &&
    /@sha256:/.test(w.image) &&
    /^[0-9a-f]{40}$/.test(w.revision));

function explain(w: Worker) {
  if (/during rollback$/.test(w.error))
    return "There’s no earlier version of this worker to roll back to.";
  if (w.state !== "failed") return `The last change didn’t work: ${w.error}`;
  const text = w.error || "The worker stopped unexpectedly.";
  return installed(w)
    ? text
    : text.replace(/\.?$/, ". ") +
        "Deploying again reuses any weights already downloaded.";
}

function redeploy(w: Worker) {
  const {
    id,
    node,
    profile,
    gpus,
    port,
    revision,
    capacity,
    runtime,
    image,
    sglang_version,
    install,
  } = w;
  return {
    action: "deploy",
    id,
    node,
    profile,
    gpus,
    port,
    revision,
    capacity,
    pinned: w.pinned,
    card: w.card,
    tuning: w.tuning,
    import: w.import,
    ...(runtime === "docker"
      ? { runtime, image }
      : { runtime, sglang_version, install }),
  };
}

export function WorkerRow({ w, app }: { w: Worker; app: App }) {
  const { run, go, peers } = app;
  const peer = peers.find((p) => p.id === w.node)!;
  const act = (action: string) => () =>
    run("worker", { id: w.id, node: w.node, action });
  // "start" needs a deployment that finished at least once.
  const launch = installed(w) ? act("start") : () => run("worker", redeploy(w));
  const alone = w.managed && !w.members && w.online;
  const leads = w.members && w.rank === 0 && w.online;
  const failed = w.state === "failed";
  const others = app.workers.some(
    (o) => o.id === w.id && o.node !== w.node && o.state === "ready",
  );
  // The daemon runs one job per peer, so changes have to wait for it.
  const busy = !!peer.busy;
  return (
    <div className="stack">
      <div className="worker">
        <span className="code">{short(w.node)}</span>
        {w.gpus.length > 0 && (
          <span className="numeric muted">{gpuList(w.gpus)}</span>
        )}
        {w.online ? (
          <State value={w.state} />
        ) : (
          <span className="state warn">
            <span className="lt-dot" />
            Peer offline
          </span>
        )}
        {w.online && ["ready", "draining"].includes(w.state) && (
          <span className="numeric muted">
            {w.active} of {w.capacity} active
          </span>
        )}
        <div className="row push">
          {w.state === "ready" && w.online && w.chat_capable !== false && (
            <Button onClick={() => go("Conversations", { worker: w })}>
              Try it
            </Button>
          )}
          {alone &&
            installed(w) &&
            ["stopped", "draining"].includes(w.state) && (
              <Button
                variant="ghost"
                disabled={busy || w.active > 0}
                onClick={act("rollback")}
              >
                Roll back
              </Button>
            )}
          {alone && w.state === "ready" && (
            <Button onClick={act("drain")}>Drain</Button>
          )}
          {alone && ["draining", "starting", "unhealthy"].includes(w.state) && (
            <Button disabled={busy || w.active > 0} onClick={act("stop")}>
              Stop
            </Button>
          )}
          {alone && w.state === "stopped" && (
            <Button disabled={busy} onClick={launch}>
              {installed(w) ? "Start" : "Deploy again"}
            </Button>
          )}
          {leads && holds(w) && (
            <Button
              onClick={() =>
                run("group", { action: "stop", id: w.id, members: w.members })
              }
            >
              Stop group
            </Button>
          )}
        </div>
      </div>
      {w.card && (
        <div className="muted wrap">
          {w.card.repo} · {w.revision} · {w.card.quantization}
          {w.card.default_adapter && " · LoRA " + w.card.default_adapter}
          {w.card.draft && " · Draft " + w.card.draft}
          {w.chat_capable === false &&
            " · Worker API on " + short(w.node) + " at " + w.url}
        </div>
      )}
      {w.online && w.performance?.key && (
        <details>
          <summary>Learned performance · {w.performance.key.gpu}</summary>
          <div className="stack tight muted numeric">
            {w.required_mib > 0 && (
              <span>
                Memory budget including headroom ·{" "}
                {(w.required_mib / 1024).toFixed(1)} GiB
              </span>
            )}
            {Object.entries<Record<string, number>>(w.performance.buckets).map(
              ([k, b]) =>
                b.samples > 0 && (
                  <span key={k}>
                    {k.startsWith("long") ? "Long" : "Short"} ·{" "}
                    {k.endsWith("_1")
                      ? "1 active"
                      : k.endsWith("_4")
                        ? "2–4 active"
                        : "5+ active"}{" "}
                    · {plural(b.samples, "sample")}
                    {b.ttft_ms != null &&
                      ` · ${Math.round(b.ttft_ms)} ms to first text`}
                    {b.output_tokens_per_second != null
                      ? ` · ${b.output_tokens_per_second.toFixed(1)} tokens/s`
                      : b.visible_bytes_per_second != null &&
                        ` · ${Math.round(b.visible_bytes_per_second)} visible bytes/s`}
                  </span>
                ),
            )}
            {w.performance.failures > 0 && (
              <span>{plural(w.performance.failures, "failed request")}</span>
            )}
          </div>
        </details>
      )}
      {w.online && w.state === "draining" && (
        <div className="muted">
          {w.active
            ? `Finishing ${plural(w.active, "active request")} and taking no new ones. You can stop it once it’s idle.`
            : "It’s idle and taking no new requests."}
          {!others &&
            ` No other peer can serve ${w.id} right now, so new requests for it will fail.`}
        </div>
      )}
      {w.online && w.state === "provisioning" && (
        <Setup w={w} local={w.node === app.status.id} />
      )}
      {w.online && (w.error || failed) && (
        <div className="note">
          <div className="grow wrap">{explain(w)}</div>
          {failed && alone && (
            <div className="row">
              <Button
                variant="ghost"
                disabled={busy}
                title="Keep the record but stop counting it as a failure"
                onClick={act("stop")}
              >
                Dismiss
              </Button>
              <Button onClick={() => go("Deploy", { worker: w })}>
                Change settings
              </Button>
              <Button disabled={busy} onClick={launch}>
                {installed(w) ? "Start again" : "Deploy again"}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function about(workers: Worker[]) {
  const w = workers.find((x) => x.runtime) ?? workers[0];
  const schema = w.schema ? "JSON Schema output" : "no JSON Schema output";
  if (!w.runtime) return schema;
  const runtime =
    w.runtime === "docker"
      ? "SGLang in Docker"
      : (w.engine === "omni" ? "SGLang Omni " : "SGLang ") + w.sglang_version;
  if (w.chat_capable === false) return runtime;
  // The daemon only knows about schema support once a deployment succeeds.
  return w.schema === undefined ? runtime : `${runtime}, ${schema}`;
}

export function Models(app: App) {
  const { peers, go, status } = app;
  const all = peers
    .flatMap((p) => p.workers)
    .sort((a, b) => weight(a) - weight(b) || a.id.localeCompare(b.id));
  const names = [...new Set(all.map((w) => w.id))];
  return (
    <div className="page">
      <div className="row">
        <div className="stack tight grow">
          <h1 className="title">Models</h1>
          <p className="prose muted">
            {names.length
              ? "Apps ask for a model by name. Peers that share a name share its requests."
              : "No models yet. Deploy one to start taking requests."}
          </p>
        </div>
        <Button onClick={() => go("Library")}>Model library</Button>
        <Button variant="primary" onClick={() => go("Deploy")}>
          Deploy model
        </Button>
      </div>
      <div className="stack gap">
        {names.map((name) => {
          const workers = all.filter((w) => w.id === name);
          const kinds = [...new Set(workers.map(modelName))];
          return (
            <Section
              key={name}
              title={<span className="wrap">{name}</span>}
              note={
                <>
                  {kinds.join(", ")}
                  <br />
                  {about(workers)}
                </>
              }
            >
              {workers.map((w) => (
                <WorkerRow key={w.node} w={w} app={app} />
              ))}
            </Section>
          );
        })}
        <Section title="Use from an app" note="Works with any OpenAI client">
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
        </Section>
      </div>
    </div>
  );
}
