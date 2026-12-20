import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Activity,
  ArrowLeft,
  Cpu,
  Gauge,
  GitBranch,
  Layers,
} from "lucide-react";
import {
  call,
  gib,
  poll,
  reason,
  short,
  type App,
  type Data,
  type Peer,
  type Worker,
} from "./data";
import { Button, Field, State, Working } from "./ui";
import "./intelligence.css";

const query = (action: string, fields = {}) =>
  call("intelligence", { action, ...fields });
const sections = [
  ["Topology", Cpu],
  ["Replica scaling", Layers],
  ["History", Activity],
  ["Placement", GitBranch],
] as const;
type Tab = (typeof sections)[number][0];
type PolicyEvent = {
  at: number;
  action: string;
  node: string;
  reason: string;
  status: string;
  error?: string;
};
type Policy = {
  id: string;
  owner: string;
  peers: string[];
  replica_key: string;
  enabled: boolean;
  min_replicas: number;
  max_replicas: number;
  target_percent: number;
  idle_seconds: number;
  minimum_free_mib: number;
  events: PolicyEvent[];
};
const scalingReasons: Record<string, string> = {
  minimum: "Minimum warm replicas",
  incoming_request: "Incoming request",
  capacity_pressure: "Capacity pressure",
  demand_forecast: "Forecast demand",
  idle: "Idle timeout",
  spare_capacity: "Spare capacity",
  loading: "Loading a replica",
  cooldown: "Waiting between adjustments",
  no_eligible_replica: "Waiting for an eligible replica",
  within_target: "Within target",
};
const layouts: Record<string, string> = {
  single: "One GPU",
  replicas: "Independent replicas",
  tensor: "Tensor parallelism",
  pipeline: "Pipeline parallelism",
};
const placementReasons: Record<string, string> = {
  gpu_in_use: "GPU already reserved",
  unknown_memory: "Memory budget unavailable",
  insufficient_memory: "Insufficient memory",
};
const peerName = (peer: Peer) => (peer.local ? "This daemon" : short(peer.id));
const number = (value: number, digits = 1) =>
  value.toLocaleString(undefined, { maximumFractionDigits: digits });

export function Intelligence(app: App) {
  const [tab, pick] = useState<Tab>("Topology");
  return (
    <div className="page intelligence-page">
      <header className="stack wide">
        <div>
          <Button variant="ghost" size="sm" onClick={() => app.go("Cluster")}>
            <ArrowLeft size={15} /> Cluster
          </Button>
        </div>
        <h1 className="title row">
          <Gauge size={24} /> Cluster intelligence
        </h1>
      </header>
      <nav
        className="row intelligence-tabs"
        aria-label="Cluster intelligence views"
      >
        {sections.map(([name, Icon]) => (
          <button
            key={name}
            className="item"
            aria-current={name === tab ? "page" : undefined}
            onClick={() => pick(name)}
          >
            <Icon size={16} />
            {name}
          </button>
        ))}
      </nav>
      {tab === "Topology" && <Topology peers={app.peers} />}
      {tab === "Replica scaling" && <Scaling {...app} />}
      {tab === "History" && <History peers={app.peers} local={app.status.id} />}
      {tab === "Placement" && (
        <Placement workers={app.workers} peers={app.peers} />
      )}
    </div>
  );
}

function Topology({ peers }: { peers: Peer[] }) {
  return (
    <div className="intelligence-grid">
      {peers.map((peer) => {
        const hardware = peer.hardware ?? {};
        const cards = hardware.gpus ?? [];
        const ports = (hardware.rdma_ports ?? []).map(
          (port: Data) => `${port.device}/${port.port}`,
        );
        return (
          <section
            key={peer.id}
            className="intelligence-panel stack wide"
            aria-label={`Topology for ${peerName(peer)}`}
          >
            <header className="row between">
              <h2>{peerName(peer)}</h2>
              <span className={peer.online ? "muted" : "warn"}>
                {peer.online ? "Online" : "Offline · last reading"}
              </span>
            </header>
            {hardware.ram_mib ? (
              <div className="stack tight">
                <strong>
                  {hardware.unified
                    ? "Unified CPU and GPU memory"
                    : "Host memory"}
                </strong>
                <meter
                  aria-label="Host memory used"
                  min={0}
                  max={hardware.ram_mib}
                  value={Math.max(0, hardware.ram_mib - hardware.available_mib)}
                />
                <span className="muted numeric">
                  {gib(hardware.available_mib)} GiB free of{" "}
                  {gib(hardware.ram_mib)} GiB
                </span>
              </div>
            ) : (
              <p className="muted">Waiting for a memory reading.</p>
            )}
            {ports.length > 0 && (
              <p className="muted wrap">
                Active RDMA ports · {ports.join(", ")}
              </p>
            )}
            {cards.length === 0 && (
              <p className="muted">No NVIDIA GPUs reported.</p>
            )}
            {cards.map((gpu: Data) => {
              const worker = peer.cards.find(
                (card) => card.index === gpu.index,
              )?.worker;
              return (
                <article
                  key={gpu.uuid ?? gpu.index}
                  className="intelligence-card stack"
                >
                  <div className="row between">
                    <strong>
                      GPU {gpu.index} · {gpu.name}
                    </strong>
                    {worker && <State value={worker.state} />}
                  </div>
                  <div className="row muted numeric">
                    {gpu.util != null && <span>{gpu.util}% utilization</span>}
                    {gpu.total_mib > 0 && !hardware.unified && (
                      <span>
                        {gib(gpu.free_mib)} GiB VRAM free of{" "}
                        {gib(gpu.total_mib)} GiB
                      </span>
                    )}
                    {gpu.numa_node != null && (
                      <span>NUMA node {gpu.numa_node}</span>
                    )}
                  </div>
                  {gpu.util != null && (
                    <meter
                      aria-label={`GPU ${gpu.index} utilization`}
                      min={0}
                      max={100}
                      value={gpu.util}
                    />
                  )}
                  {worker && <div className="code">{worker.id}</div>}
                  {(gpu.pci_bus || gpu.cpu_affinity || gpu.links?.length) && (
                    <details>
                      <summary>Connections and affinity</summary>
                      <dl className="facts">
                        {gpu.pci_bus && (
                          <>
                            <dt>PCI bus</dt>
                            <dd>{gpu.pci_bus}</dd>
                          </>
                        )}
                        {gpu.cpu_affinity && (
                          <>
                            <dt>CPU affinity</dt>
                            <dd>{gpu.cpu_affinity}</dd>
                          </>
                        )}
                        {(gpu.links ?? []).map(({ device, link }: Data) => (
                          <div className="intelligence-fact" key={device}>
                            <dt>{device}</dt>
                            <dd>
                              {link.startsWith("NV")
                                ? `${link.slice(2)} × NVLink`
                                : link}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </details>
                  )}
                </article>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

function Scaling({ peers, workers, status }: App) {
  const [policies, update] = useState<Policy[]>([]);
  const [selected, select] = useState("");
  const [error, warn] = useState("");
  const names = [
    ...new Set([
      ...workers.filter((w) => w.replica_key).map((w) => w.id),
      ...policies.map(({ id }) => id),
    ]),
  ].sort();
  const model = names.includes(selected) ? selected : (names[0] ?? "");
  const current = policies.find(({ id }) => id === model);
  const refresh = () =>
    query("list")
      .then(update)
      .catch((e) => warn(reason(e)));
  useEffect(() => {
    let mounted = true;
    const list = () =>
      query("list")
        .then((rows) => {
          if (mounted) update(rows);
        })
        .catch((e) => {
          if (mounted) warn(reason(e));
        });
    const stop = poll(list, 3000);
    return () => {
      mounted = false;
      stop();
    };
  }, []);
  const candidates = workers.filter((w) => w.id === model && w.replica_key);
  const key = current?.replica_key ?? candidates[0]?.replica_key;
  const replicas = candidates.filter((w) => w.replica_key === key);
  const decision = current
    ? peers.find((peer) => peer.id === current.owner)?.intelligence
        ?.decisions?.[model]
    : undefined;
  return (
    <section className="intelligence-panel stack wide">
      <div className="stack tight">
        <h2>Replica scaling</h2>
        <p className="muted">
          Enroll matching provisioned replicas to load on demand and unload when
          idle.
        </p>
      </div>
      {error && (
        <p role="alert" className="bad">
          {error}
        </p>
      )}
      {names.length ? (
        <Field label="Model deployment">
          <select
            className="in"
            value={model}
            onChange={(e) => select(e.target.value)}
          >
            {names.map((id) => (
              <option key={id}>{id}</option>
            ))}
          </select>
        </Field>
      ) : (
        <p className="muted">
          Provision a single-peer deployment with a pinned model revision to
          attach a policy.
        </p>
      )}
      {model && (
        <PolicyForm
          key={
            model +
            (current
              ? `/${current.enabled}/${current.peers.join(",")}/${current.min_replicas}/${current.max_replicas}/${current.target_percent}/${current.idle_seconds}/${current.minimum_free_mib}`
              : "")
          }
          model={model}
          rule={current}
          replicas={replicas}
          local={status.id}
          peers={peers}
          refresh={refresh}
        />
      )}
      {decision && (
        <section
          className="intelligence-card stack wide"
          aria-label="Current scaling decision"
        >
          <header className="row between">
            <h3>Current decision</h3>
            <span className="muted">
              {scalingReasons[decision.reason] ?? decision.reason}
            </span>
          </header>
          <dl className="intelligence-metrics">
            <div>
              <dt>Ready replicas</dt>
              <dd>
                {decision.ready}
                {decision.warming ? ` + ${decision.warming} loading` : ""}
              </dd>
            </div>
            <div>
              <dt>Active requests</dt>
              <dd>
                {decision.active} / {decision.capacity}
              </dd>
            </div>
            <div>
              <dt>Demand</dt>
              <dd>{number(decision.requests_per_second, 2)} req/s</dd>
            </div>
            <div>
              <dt>Forecast in {Math.round(decision.lead_seconds)}s</dt>
              <dd>{number(decision.forecast_concurrency)} active</dd>
            </div>
          </dl>
          {(decision.placements ?? []).map((item: Data) => (
            <div className="row between numeric muted" key={item.node}>
              <span>
                {short(item.node)} · {item.state}
              </span>
              <span>
                {item.free_mib >= 0
                  ? `${gib(item.free_mib)} GiB free`
                  : "Memory reading unavailable"}
                {item.required_mib
                  ? ` · ${gib(item.required_mib)} GiB required`
                  : " · Memory budget unavailable"}
              </span>
            </div>
          ))}
        </section>
      )}
      {!!current?.events.length && (
        <section className="stack" aria-label="Scaling activity">
          <h3>Scaling activity</h3>
          {[...current.events].reverse().map((event) => (
            <article
              className="intelligence-card stack tight"
              key={`${event.at}-${event.node}`}
            >
              <strong>
                {event.action === "start" ? "Load replica" : "Unload replica"} ·{" "}
                {short(event.node)}
              </strong>
              <span className="muted">
                {new Date(event.at).toLocaleString()} ·{" "}
                {scalingReasons[event.reason] ?? event.reason} · {event.status}
              </span>
              {event.error && <span className="bad wrap">{event.error}</span>}
            </article>
          ))}
        </section>
      )}
    </section>
  );
}

function PolicyForm({
  model,
  rule,
  local,
  peers,
  replicas,
  refresh,
}: {
  model: string;
  rule?: Policy;
  local: string;
  peers: Peer[];
  replicas: Worker[];
  refresh: () => Promise<unknown>;
}) {
  const [chosen, choose] = useState(
    rule?.peers ?? replicas.map((worker) => worker.node),
  );
  const [owner, setOwner] = useState(rule?.owner ?? local);
  const [min, setMin] = useState(rule?.min_replicas ?? 0);
  const [max, setMax] = useState(
    rule?.max_replicas ?? Math.max(1, chosen.length),
  );
  const [idle, setIdle] = useState(rule?.idle_seconds ?? 300);
  const [target, setTarget] = useState(rule?.target_percent ?? 75);
  const [memory, setMemory] = useState(
    Math.round(((rule?.minimum_free_mib ?? 0) / 1024) * 100) / 100,
  );
  const [error, warn] = useState("");
  const [busy, wait] = useState(false);
  const [notice, message] = useState("");
  const apply = async (enabled: boolean) => {
    wait(true);
    warn("");
    message("");
    try {
      await query("save", {
        model,
        owner,
        enabled,
        peers: chosen,
        min_replicas: min,
        max_replicas: max,
        idle_seconds: idle,
        target_percent: target,
        minimum_free_mib: Math.round(memory * 1024),
      });
      await refresh();
      message(enabled ? "Policy enabled." : "Policy paused.");
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    apply(true);
  };
  return (
    <form className="intelligence-card stack wide" onSubmit={submit}>
      <div className="row between">
        <h3>Scaling policy</h3>
        <span className="muted">
          {rule?.enabled ? "Enabled" : rule ? "Paused" : "Manual"}
        </span>
      </div>
      <Field label="Policy controller">
        <select
          className="in"
          value={owner}
          onChange={(e) => setOwner(e.target.value)}
          disabled={!!rule}
        >
          {peers
            .filter((peer) => peer.intelligence?.supported || peer.id === owner)
            .map((peer) => (
              <option key={peer.id} value={peer.id}>
                {peerName(peer)}
              </option>
            ))}
        </select>
      </Field>
      <fieldset className="intelligence-fieldset stack">
        <legend>Enrolled peers</legend>
        {!replicas.length && (
          <p className="muted">Waiting for matching replicas to come online.</p>
        )}
        {replicas.map((worker) => (
          <label className="row" key={worker.node}>
            <input
              type="checkbox"
              checked={chosen.includes(worker.node)}
              disabled={!["ready", "stopped"].includes(worker.state)}
              onChange={(e) => {
                const next = e.target.checked
                  ? [...chosen, worker.node]
                  : chosen.filter((id) => id !== worker.node);
                choose(next);
                setMax(Math.max(1, Math.min(max, next.length)));
                setMin(Math.min(min, next.length));
              }}
            />
            <span>
              {short(worker.node)} · GPU {worker.gpus.join(", ")} ·{" "}
              {worker.state}
              {worker.pinned ? " · Pinned" : ""}
            </span>
          </label>
        ))}
      </fieldset>
      <div className="intelligence-grid">
        <Field label="Minimum warm replicas">
          <input
            className="in"
            type="number"
            min={0}
            max={max}
            value={min}
            onChange={(e) => setMin(Number(e.target.value))}
            required
          />
        </Field>
        <Field label="Maximum replicas">
          <input
            className="in"
            type="number"
            min={Math.max(1, min)}
            max={chosen.length}
            value={max}
            onChange={(e) => setMax(Number(e.target.value))}
            required
          />
        </Field>
        <Field label="Target capacity (%)">
          <input
            className="in"
            type="number"
            min={25}
            max={95}
            value={target}
            onChange={(e) => setTarget(Number(e.target.value))}
            required
          />
        </Field>
        <Field label="Idle before unloading (seconds)">
          <input
            className="in"
            type="number"
            min={10}
            max={86400}
            value={idle}
            onChange={(e) => setIdle(Number(e.target.value))}
            required
          />
        </Field>
        <Field label="Minimum free memory (GiB, 0 uses measurements)">
          <input
            className="in"
            type="number"
            min={0}
            step={0.01}
            max={16384}
            value={memory}
            onChange={(e) => setMemory(Number(e.target.value))}
            required
          />
        </Field>
      </div>
      {error && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <Button
          type="submit"
          variant="primary"
          disabled={busy || !chosen.length}
        >
          {rule?.enabled ? "Save policy" : "Enable policy"}
        </Button>
        {rule?.enabled && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => apply(false)}
          >
            Pause policy
          </Button>
        )}
        <span role="status">{notice}</span>
      </div>
    </form>
  );
}

type Point = {
  at: number;
  gpus: {
    index: number;
    util?: number;
    free_mib?: number;
    total_mib?: number;
  }[];
  ram_mib?: number;
  available_mib?: number;
  unified?: boolean;
  requests_per_second?: number;
  tokens_per_second?: number;
  ttft_ms?: number;
  active: number;
};
const metrics = {
  load: { name: "GPU utilization", unit: "%", scale: 100 },
  vram: { name: "GPU memory used", unit: "GiB", scale: 0 },
  ram: { name: "Host memory used", unit: "GiB", scale: 0 },
  requests: { name: "Requests", unit: "req/s", scale: 0 },
  tokens: { name: "Output throughput", unit: "tok/s", scale: 0 },
  latency: { name: "First-token latency", unit: "ms", scale: 0 },
  active: { name: "Active requests", unit: "", scale: 0 },
};
type Metric = keyof typeof metrics;
const reading = (point: Point, metric: Metric, index: number) => {
  const gpu = point.gpus.find((gpu) => gpu.index === index);
  switch (metric) {
    case "load":
      return gpu?.util;
    case "vram":
      return point.unified
        ? point.ram_mib != null && point.available_mib != null
          ? (point.ram_mib - point.available_mib) / 1024
          : undefined
        : gpu?.total_mib && gpu?.free_mib != null
          ? (gpu.total_mib - gpu.free_mib) / 1024
          : undefined;
    case "ram":
      return point.ram_mib != null && point.available_mib != null
        ? (point.ram_mib - point.available_mib) / 1024
        : undefined;
    case "requests":
      return point.requests_per_second;
    case "tokens":
      return point.tokens_per_second;
    case "latency":
      return point.ttft_ms;
    case "active":
      return point.active;
  }
};

function History({ peers, local }: { peers: Peer[]; local: string }) {
  const [node, pick] = useState(local);
  const [period, setPeriod] = useState(60);
  const [metric, setMetric] = useState<Metric>("load");
  const [gpu, selectGPU] = useState(0);
  const [points, setPoints] = useState<Point[]>([]);
  const [busy, wait] = useState(true);
  const [error, warn] = useState("");
  const hardware = peers.find((peer) => peer.id === node)?.hardware ?? {};
  const gpuIndices = Array.from(
    new Set<number>([
      ...(hardware.gpus ?? []).map((item: Data) => item.index),
      ...points.flatMap((point) => point.gpus.map(({ index }) => index)),
    ]),
  ).sort((a, b) => a - b);
  const index = gpuIndices.includes(gpu) ? gpu : (gpuIndices[0] ?? 0);
  useEffect(() => {
    let mounted = true;
    wait(true);
    warn("");
    setPoints([]);
    const history = () =>
      query("history", { node, minutes: period })
        .then(({ points }) => {
          if (mounted) {
            setPoints(points);
            warn("");
          }
        })
        .catch((e) => {
          if (mounted) warn(reason(e));
        })
        .finally(() => {
          if (mounted) wait(false);
        });
    const stop = poll(history, 15000);
    return () => {
      mounted = false;
      stop();
    };
  }, [node, period]);
  const data = points.map((point) => ({
    at: point.at,
    value: reading(point, metric, index),
  }));
  const values = data.filter(
    (point): point is { at: number; value: number } =>
      point.value != null && Number.isFinite(point.value),
  );
  const metricInfo = metrics[metric];
  const title =
    metric === "vram" && hardware.unified
      ? "Unified memory used"
      : metricInfo.name;
  return (
    <section className="intelligence-panel stack wide">
      <h2>Performance and utilization</h2>
      <div className="intelligence-grid">
        <Field label="History peer">
          <select
            className="in"
            value={node}
            onChange={(e) => pick(e.target.value)}
          >
            {peers.map((peer) => (
              <option key={peer.id} value={peer.id} disabled={!peer.online}>
                {peerName(peer)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Time range">
          <select
            className="in"
            value={period}
            onChange={(e) => setPeriod(Number(e.target.value))}
          >
            <option value={15}>Last 15 minutes</option>
            <option value={60}>Last hour</option>
            <option value={360}>Last 6 hours</option>
            <option value={1440}>Last 24 hours</option>
          </select>
        </Field>
        <Field label="Metric">
          <select
            className="in"
            value={metric}
            onChange={(e) => setMetric(e.target.value as Metric)}
          >
            {Object.entries(metrics).map(([key, value]) => (
              <option key={key} value={key}>
                {value.name}
              </option>
            ))}
          </select>
        </Field>
        {["load", "vram"].includes(metric) && gpuIndices.length > 0 && (
          <Field label="GPU">
            <select
              className="in"
              value={index}
              onChange={(e) => selectGPU(Number(e.target.value))}
            >
              {gpuIndices.map((idx) => (
                <option key={idx} value={idx}>
                  GPU {idx}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
      {error && (
        <p role="alert" className="bad">
          {error}
        </p>
      )}
      {busy ? (
        <Working>Reading telemetry</Working>
      ) : values.length > 0 ? (
        <>
          <div className="intelligence-card stack wide">
            <strong>
              {title} · {number(values.at(-1)!.value, 2)} {metricInfo.unit}
            </strong>
            <TimeChart
              data={data}
              title={`${title} over the selected time range`}
              unit={metricInfo.unit}
              upper={metricInfo.scale}
            />
          </div>
          <details>
            <summary>Recent readings</summary>
            <table className="intelligence-table">
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">{title}</th>
                </tr>
              </thead>
              <tbody>
                {values
                  .slice(-12)
                  .reverse()
                  .map(({ at, value }) => (
                    <tr key={at}>
                      <td>{new Date(at).toLocaleString()}</td>
                      <td>
                        {number(value, 2)} {metricInfo.unit}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </details>
        </>
      ) : (
        <p className="muted">
          No readings for this metric in the selected time range.
        </p>
      )}
    </section>
  );
}

function TimeChart({
  data,
  title,
  unit,
  upper,
}: {
  data: { at: number; value?: number }[];
  title: string;
  unit: string;
  upper: number;
}) {
  const element = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = element.current;
    if (!canvas || !data.length) return;
    const draw = () => {
      const context = canvas.getContext("2d");
      if (!context) return;
      const width = canvas.clientWidth,
        height = canvas.clientHeight;
      const scale = window.devicePixelRatio;
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      context.scale(scale, scale);
      const theme = getComputedStyle(canvas);
      const x0 = 68,
        right = 18,
        top = 15,
        bottom = 33;
      const w = width - x0 - right,
        h = height - top - bottom;
      const start = data[0].at,
        end = data.at(-1)!.at;
      const max =
        upper || Math.max(1, ...data.map((point) => point.value ?? 0));
      context.font = "11px system-ui";
      context.lineWidth = 1;
      for (let i = 0; i <= 4; i++) {
        const y = top + (i / 4) * h;
        context.strokeStyle = theme.getPropertyValue("--line").trim();
        context.beginPath();
        context.moveTo(x0, y);
        context.lineTo(x0 + w, y);
        context.stroke();
        context.fillStyle = theme.getPropertyValue("--ink-muted").trim();
        context.textAlign = "right";
        context.fillText(`${number(max * (1 - i / 4))} ${unit}`, x0 - 7, y + 4);
      }
      context.textAlign = "left";
      context.fillText(
        new Date(start).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
        x0,
        height - 10,
      );
      if (start !== end) {
        context.textAlign = "right";
        context.fillText(
          new Date(end).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          }),
          x0 + w,
          height - 10,
        );
      }
      context.strokeStyle = theme.getPropertyValue("--signal-ink").trim();
      context.fillStyle = context.strokeStyle;
      context.lineWidth = 2;
      context.beginPath();
      let pen = false,
        dot: [number, number] | undefined;
      for (const point of data) {
        if (point.value == null || !Number.isFinite(point.value)) {
          pen = false;
          continue;
        }
        const x =
          x0 +
          (end === start ? w / 2 : ((point.at - start) / (end - start)) * w);
        const y = top + (1 - Math.max(0, Math.min(1, point.value / max))) * h;
        if (pen) context.lineTo(x, y);
        else context.moveTo(x, y);
        dot = [x, y];
        pen = true;
      }
      context.stroke();
      if (dot) {
        context.beginPath();
        context.arc(...dot, 3.5, 0, 2 * Math.PI);
        context.fill();
      }
    };
    const resize = new ResizeObserver(draw);
    resize.observe(canvas);
    draw();
    return () => resize.disconnect();
  }, [data, unit, upper]);
  return (
    <canvas
      ref={element}
      className="intelligence-chart"
      role="img"
      aria-label={title}
    />
  );
}

function Placement({ workers, peers }: { workers: Worker[]; peers: Peer[] }) {
  const options = [
    ...new Map(
      workers
        .filter((w) => w.managed && /^[a-f0-9]{40}$/.test(w.revision ?? ""))
        .map((worker) => [`${worker.node}/${worker.id}`, worker]),
    ).entries(),
  ];
  const [picked, pick] = useState("");
  const [clients, setClients] = useState("");
  const [goal, setGoal] = useState("throughput");
  const [shared, setShared] = useState(false);
  const [large, setLarge] = useState(false);
  const [busy, wait] = useState(false);
  const [error, warn] = useState("");
  const [result, show] = useState<Data>();
  const entry = options.find(([id]) => id === picked) ?? options[0];
  const card = entry?.[1].profile === "card";
  async function compare(event: FormEvent) {
    event.preventDefault();
    if (!entry) return;
    const [, worker] = entry;
    warn("");
    show(undefined);
    wait(true);
    try {
      show(
        await query("placement", {
          model: worker.id,
          node: worker.node,
          goal,
          shared_prefix: shared,
          long_prompt: large,
          ...(clients ? { clients: Number(clients) } : {}),
        }),
      );
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }
  return (
    <section className="intelligence-panel stack wide">
      <h2>Placement recommendations</h2>
      {entry ? (
        <form className="stack wide" onSubmit={compare}>
          <Field label="Pinned deployment">
            <select
              className="in"
              value={entry[0]}
              onChange={(e) => {
                pick(e.target.value);
                show(undefined);
              }}
            >
              {options.map(([id, w]) => (
                <option key={id} value={id}>
                  {w.id} · {peerName(peers.find((peer) => peer.id === w.node)!)}
                </option>
              ))}
            </select>
          </Field>
          {!card && (
            <>
              <div className="intelligence-grid">
                <Field label="Expected concurrent requests">
                  <input
                    className="in"
                    type="number"
                    min={1}
                    max={1024}
                    value={clients}
                    placeholder="Use measured demand"
                    onChange={(e) => {
                      setClients(e.target.value);
                      show(undefined);
                    }}
                  />
                </Field>
                <Field label="Optimize for">
                  <select
                    className="in"
                    value={goal}
                    onChange={(e) => {
                      setGoal(e.target.value);
                      show(undefined);
                    }}
                  >
                    <option value="throughput">Throughput</option>
                    <option value="latency">First-token latency</option>
                  </select>
                </Field>
              </div>
              <div className="row">
                <label>
                  <input
                    type="checkbox"
                    checked={shared}
                    onChange={(e) => {
                      setShared(e.target.checked);
                      show(undefined);
                    }}
                  />{" "}
                  Shared prompt prefix
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={large}
                    onChange={(e) => {
                      setLarge(e.target.checked);
                      show(undefined);
                    }}
                  />{" "}
                  Long prompts
                </label>
              </div>
            </>
          )}
          <div>
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? "Comparing…" : "Compare placements"}
            </Button>
          </div>
        </form>
      ) : (
        <p className="muted">
          Provision a pinned model revision to compare placements against the
          live cluster.
        </p>
      )}
      {error && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
      {result?.kind === "card" &&
        (result.recommendation ? (
          <article className="intelligence-card stack">
            <strong>
              Recommended peer · {short(result.recommendation.node)}
            </strong>
            <span>
              GPU {result.recommendation.gpus.join(", ")} ·{" "}
              {gib(result.recommendation.required)} GiB required
            </span>
          </article>
        ) : (
          <p className="muted">
            No compatible card placement fits the available GPUs.
          </p>
        ))}
      {result?.kind === "distributed" && (
        <div className="stack wide">
          <h3>
            {result.recommendation
              ? `Recommended · ${layouts[result.recommendation.layout]}`
              : "No eligible placement"}
          </h3>
          <p className="muted">
            Compared for {result.clients} concurrent{" "}
            {result.clients === 1 ? "request" : "requests"}.
          </p>
          {(result.options ?? [])
            .slice(0, 12)
            .map((option: Data, index: number) => (
              <article key={index} className="intelligence-card stack">
                <div className="row between">
                  <strong>{layouts[option.layout] ?? option.layout}</strong>
                  <span className="muted">
                    {option.eligible
                      ? option.source
                      : (placementReasons[option.reason] ?? option.reason)}
                  </span>
                </div>
                {option.fabric && (
                  <span className="muted">
                    {option.fabric === "rdma_capable"
                      ? "Both hosts report active RDMA ports"
                      : "TCP-capable hosts"}
                  </span>
                )}
                {(option.placements ?? []).map((item: Data) => (
                  <div
                    className="row between muted numeric"
                    key={`${item.node}/${item.gpu}`}
                  >
                    <span>
                      {short(item.node)} · GPU {item.gpu}
                      {item.action === "reuse"
                        ? ` · Reuse ${item.id}`
                        : item.action === "evict_first"
                          ? ` · Would need to stop ${item.id}`
                          : ""}
                    </span>
                    <span>
                      {item.required_mib
                        ? `${gib(item.required_mib)} GiB budget`
                        : "Memory budget unavailable"}
                    </span>
                  </div>
                ))}
                {option.benchmark && (
                  <span className="muted">
                    Benchmark · {Math.round(option.benchmark.ttft_ms)} ms to
                    first token
                  </span>
                )}
                {option.samples > 0 && (
                  <span className="muted">
                    {option.samples} or more observations per serving worker
                  </span>
                )}
              </article>
            ))}
        </div>
      )}
    </section>
  );
}
