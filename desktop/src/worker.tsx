// One deployment of a model: its state, what went wrong, and what can be done with it.
import {
  gpuList,
  holds,
  list,
  plural,
  called,
  shown,
  type App,
  type Worker,
} from "./data";
import { namesOf } from "./placement";
import { Button, Setup, State } from "./ui";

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
  // A split model is started and stopped as a whole, from the machine that leads it.
  const leads = w.members && w.rank === 0 && w.online;
  const stop = () =>
    run("group", { action: "stop", id: w.id, members: w.members });
  const change = () => go("Deploy", { worker: w, cardId: w.card?.id });
  const behind = ((w.members ?? []) as string[]).filter((id) =>
    peers
      .find((p) => p.id === id)
      ?.workers.some((o) => o.id === w.id && o.state === "provisioning"),
  );
  const failed = w.state === "failed";
  const others = app.workers.some(
    (o) => o.id === w.id && o.node !== w.node && o.state === "ready",
  );
  // The daemon runs one job per peer, so changes have to wait for it.
  const busy = !!peer.busy;
  return (
    <div className="stack">
      <div className="worker">
        <span className="code">{leads ? namesOf(w) : called(w.node)}</span>
        {w.gpus.length > 0 && (
          <span className="numeric muted">
            {gpuList(w.gpus)}
            {leads && " on each"}
          </span>
        )}
        {w.online ? (
          <State value={shown(w)} />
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
            <Button onClick={() => go("Chat", { worker: w })}>Try it</Button>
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
          {leads && holds(w) && <Button onClick={stop}>Stop</Button>}
          {leads && w.state === "stopped" && (
            <Button onClick={change}>Deploy again</Button>
          )}
        </div>
      </div>
      {w.card && (
        <div className="muted wrap">
          {w.card.repo}, {w.revision}, {w.card.quantization}
          {w.card.default_adapter && ", LoRA " + w.card.default_adapter}
          {w.card.draft && ", Draft " + w.card.draft}
          {w.chat_capable === false &&
            ", Worker API on " + called(w.node) + " at " + w.url}
        </div>
      )}
      {w.online && w.performance?.key && (
        <details>
          <summary>Learned performance, {w.performance.key.gpu}</summary>
          <div className="stack tight muted numeric">
            {w.required_mib > 0 && (
              <span>
                Memory budget including headroom:{" "}
                {(w.required_mib / 1024).toFixed(1)} GiB
              </span>
            )}
            {Object.entries<Record<string, number>>(w.performance.buckets).map(
              ([k, b]) =>
                b.samples > 0 && (
                  <span key={k}>
                    {k.startsWith("long") ? "Long" : "Short"},{" "}
                    {k.endsWith("_1")
                      ? "1 active"
                      : k.endsWith("_4")
                        ? "2–4 active"
                        : "5+ active"}
                    , {plural(b.samples, "sample")}
                    {b.ttft_ms != null &&
                      `, ${Math.round(b.ttft_ms)} ms to first text`}
                    {b.output_tokens_per_second != null
                      ? `, ${b.output_tokens_per_second.toFixed(1)} tokens/s`
                      : b.visible_bytes_per_second != null &&
                        `, ${Math.round(b.visible_bytes_per_second)} visible bytes/s`}
                  </span>
                ),
            )}
            {w.performance.failures > 0 && (
              <span>{plural(w.performance.failures, "failed request")}</span>
            )}
          </div>
        </details>
      )}
      {alone && w.state === "stopped" && w.wakeable && (
        <div className="row muted">
          {w.stopped_by_hand
            ? "Its scaling policy starts it when it’s needed."
            : "Loads when a request names it."}
          {!w.stopped_by_hand && (
            <Button
              variant="ghost"
              title="Requests won’t load it until someone starts it"
              onClick={act("stop")}
            >
              Keep off
            </Button>
          )}
        </div>
      )}
      {alone &&
        w.state === "stopped" &&
        w.stopped_on &&
        !w.wakeable &&
        !w.error && (
          <div className="muted">
            {w.stopped_by_hand
              ? "Stopped by hand. Requests don’t load it until someone starts it."
              : `Stopped by hand on ${called(w.stopped_on)}. Requests don’t load this copy either, until someone starts one.`}
          </div>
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
      {w.online && w.state === "waiting" && (
        <div className="muted">
          Its files are ready.{" "}
          {behind.length > 0
            ? `It loads once ${list(behind.map(called))} has them too.`
            : "It loads next."}
        </div>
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
              <Button onClick={change}>Change settings</Button>
              <Button disabled={busy} onClick={launch}>
                {installed(w) ? "Start again" : "Deploy again"}
              </Button>
            </div>
          )}
          {failed && leads && (
            <div className="row">
              <Button
                variant="ghost"
                title="Keep the record but stop counting it as a failure"
                onClick={stop}
              >
                Dismiss
              </Button>
              <Button onClick={change}>Deploy again</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
