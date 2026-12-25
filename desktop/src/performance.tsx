// What a deployment has measured: speed, first token and memory over time, its text
// benchmark, and its logs.
import { useEffect, useState, type ReactNode } from "react";
import {
  call,
  gpuList,
  reason,
  short,
  shown,
  size,
  sum,
  type Peer,
  type Worker,
} from "./data";
import {
  TimeChart,
  amount,
  clock,
  memoryUsed,
  useHistory,
  type Reading,
  type Sample as Point,
} from "./charts";
import type { Kind } from "./flow-model";
import { shortRevision } from "./lifecycle";
import { Button, Copy, State, Working } from "./ui";

export const keyOf = (w: Worker) => w.node + "/" + w.id;
const time = (ms: number) => new Date(ms).toLocaleString();
export const number = (value?: number | null, unit = "") =>
  value == null
    ? "Not measured"
    : new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(
        value,
      ) + unit;
const seconds = (ms: number) =>
  ms < 90000
    ? Math.round(ms / 1000) + " seconds"
    : Math.round(ms / 60000) + " minutes";

export function Fact({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className="wrap">{children}</dd>
    </div>
  );
}

/** How fast a worker answered at each reading, and in words now. Models that write
 * text count tokens. The rest count requests. */
export function pace(kind: Kind, id: string, points: Point[]) {
  const text = kind === "text" || kind === "part";
  const values = points.map((p) => {
    const rate = p.models?.[id];
    return text
      ? rate?.tokens_per_second
      : rate?.requests_per_second == null
        ? undefined
        : rate.requests_per_second * 60;
  });
  const unit = text ? "tok/s" : "requests/min";
  const now = values.at(-1);
  return {
    values,
    unit,
    words: now == null ? "" : now > 0 ? `${amount(now)} ${unit}` : "Idle",
  };
}

const RANGES: [number, string][] = [
  [60, "Last hour"],
  [1440, "Last 24 hours"],
];
/** Speed, first token and memory over time, then what the worker has learned. */
export function Performance({
  worker,
  peer,
  kind,
  picker,
}: {
  worker: Worker;
  peer?: Peer;
  kind: Kind;
  picker?: ReactNode;
}) {
  const [minutes, setMinutes] = useState(60);
  const [table, setTable] = useState(false);
  // The charts share the time being read, so one look compares all three.
  const [cursor, setCursor] = useState<number>();
  const history = useHistory(worker.online ? [worker.node] : [], minutes);
  const points = history?.[worker.node] ?? [];
  const { values, unit } = pace(kind, worker.id, points);
  const total = sum(
    (peer?.cards ?? []).filter((c) => worker.gpus.includes(c.index)),
    (c) => c.total,
  );
  const series = (value: (p: Point, i: number) => number | undefined) =>
    points.map((p, i): Reading => ({ at: p.at, value: value(p, i) }));
  const charts = [
    { title: "Speed", unit, data: series((_, i) => values[i]) },
    {
      title: "First token",
      unit: "ms",
      data: series((p) => p.models?.[worker.id]?.ttft_ms),
    },
    {
      title: worker.gpus.length
        ? `Memory in use on ${gpuList(worker.gpus)}`
        : "Memory in use",
      unit: "GiB",
      data: series((p) => {
        const used = memoryUsed(p, worker.gpus);
        return used === undefined ? undefined : used / 1024;
      }),
      limit: total
        ? { value: total / 1024, label: `${amount(total / 1024)} GiB` }
        : undefined,
    },
  ].filter((c) => c.data.some((r) => r.value != null));
  const learned = worker.performance;
  return (
    <section className="stack wide" aria-label="Performance" id="performance">
      <div className="group-head">
        <h2 className="title">Performance</h2>
        {picker || (
          <span className="muted">
            {worker.id} on {short(worker.node)}
          </span>
        )}
        {worker.online && (
          <>
            <div className="seg-pick push" role="group" aria-label="Time range">
              {RANGES.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={minutes === value}
                  onClick={() => setMinutes(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            {charts.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setTable(!table)}
              >
                {table ? "Show charts" : "Show as table"}
              </Button>
            )}
          </>
        )}
      </div>
      {worker.online && !history && <Working>Reading its history</Working>}
      {history && !charts.length && (
        <p className="muted">Nothing was recorded in this time.</p>
      )}
      {!table && charts.length > 0 && (
        <div className="charts">
          {charts.map((c) => {
            const last = c.data.findLast((r) => r.value != null)!;
            return (
              <figure className="chart" key={c.title}>
                <figcaption>
                  <span className="muted">{c.title}</span>
                  <span className="chart-now">
                    {amount(last.value!)}
                    <span className="muted"> {c.unit}</span>
                  </span>
                </figcaption>
                <TimeChart {...c} cursor={cursor} onCursor={setCursor} />
              </figure>
            );
          })}
        </div>
      )}
      {table && charts.length > 0 && (
        <div className="table-box readings" tabIndex={0}>
          <table className="files">
            <thead>
              <tr>
                <th scope="col">Time</th>
                {charts.map((c) => (
                  <th scope="col" className="end" key={c.title}>
                    {c.title}, {c.unit}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {points
                .map((p, i) => (
                  <tr key={p.at}>
                    <th scope="row" className="numeric">
                      {clock(p.at)}
                    </th>
                    {charts.map((c) => (
                      <td className="numeric end" key={c.title}>
                        {c.data[i].value == null
                          ? "No reading"
                          : amount(c.data[i].value!)}
                      </td>
                    ))}
                  </tr>
                ))
                .reverse()}
            </tbody>
          </table>
        </div>
      )}
      <dl className="card-facts">
        <Fact label="Status">
          {worker.online ? <State value={shown(worker)} /> : "Peer offline"}
        </Fact>
        <Fact label="Active requests">
          {worker.online && worker.chat_capable !== false
            ? `${worker.active} of ${worker.capacity}`
            : "Not measured"}
        </Fact>
        <Fact label="GPU use">
          {(worker.online
            ? (peer?.hardware?.gpus ?? [])
                .filter(
                  (g: { index: number; util?: number }) =>
                    worker.gpus.includes(g.index) && g.util != null,
                )
                .map(
                  (g: { index: number; util: number }) =>
                    `GPU ${g.index} at ${number(g.util, "%")}`,
                )
                .join(", ")
            : "") || "Not measured"}
        </Fact>
        <Fact label="Its memory at most">
          {learned?.peak_mib
            ? size(learned.peak_mib * 1024 ** 2)
            : "Not measured"}
        </Fact>
        {learned?.startup_ms > 0 && (
          <Fact label="Last start took">{seconds(learned.startup_ms)}</Fact>
        )}
      </dl>
      <h3 className="heading">Requests through the gateway</h3>
      <PerformanceTable worker={worker} />
    </section>
  );
}

/** The worker's log and its recent failed requests, read while it's on screen. */
export function Logs({ worker, cardId }: { worker: Worker; cardId: string }) {
  const logs = useDetail(worker, cardId, "logs", true, 4000);
  if (!worker.online)
    return <p className="muted">Peer {short(worker.node)} is offline.</p>;
  if (logs?.error)
    return (
      <p className="bad" role="alert">
        {logs.error}
      </p>
    );
  if (!logs) return <Working>Reading the worker log</Working>;
  return (
    <>
      {logs.data?.deployment_error && (
        <p className="bad wrap">{logs.data.deployment_error}</p>
      )}
      {logs.data?.failed_startup && (
        <Log title="Last failed launch" text={logs.data.failed_startup} />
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
  );
}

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
export function useDetail(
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

/** One fixed prompt, to compare commits and settings under the same load. */
export function Benchmark({
  worker,
  cardId,
  warn,
}: {
  worker: Worker;
  cardId: string;
  warn: (text: string) => void;
}) {
  const stored = useDetail(worker, cardId, "performance", true)?.data
    ?.benchmark;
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
        <p className="muted grow">
          One fixed prompt with up to 128 output tokens. Run it again to compare
          commits under similar load.
        </p>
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
    <div className="table-box">
      <table className="files">
        <thead>
          <tr>
            <th scope="col">Workload</th>
            <th scope="col" className="end">
              Samples
            </th>
            <th scope="col" className="end">
              Latency
            </th>
            <th scope="col" className="end">
              First text
            </th>
            <th scope="col" className="end">
              Output rate
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([bucket, row]) => {
            const [length, ...load] = bucket.split("_");
            return (
              <tr key={bucket}>
                <th scope="row">
                  {length === "short" ? "Short" : "Long"},{" "}
                  {concurrency[load.join("_")]}
                </th>
                <td className="numeric end">{row.samples}</td>
                <td className="numeric end">{number(row.elapsed_ms, " ms")}</td>
                <td className="numeric end">{number(row.ttft_ms, " ms")}</td>
                <td className="numeric end">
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
