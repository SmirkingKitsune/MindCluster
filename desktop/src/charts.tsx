// Lines over time: a chart that reads out its values, and a sparkline.
import {
  useEffect,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { call, poll, sum } from "./data";

type Rates = {
  requests_per_second?: number;
  tokens_per_second?: number;
  failed_requests?: number;
  ttft_ms?: number;
};
/** One reading of a machine, taken every few seconds. */
export type Sample = Rates & {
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
  active: number;
  // Each model by the name apps use. Readings from before 0.5.1 have none.
  models?: Record<string, Rates>;
};

/** The memory in use on these GPUs, in MiB. */
export function memoryUsed(point: Sample, indices: number[]) {
  if (point.unified)
    return point.ram_mib != null && point.available_mib != null
      ? point.ram_mib - point.available_mib
      : undefined;
  const gpus = point.gpus.filter(
    (g) => indices.includes(g.index) && g.total_mib && g.free_mib != null,
  );
  return gpus.length ? sum(gpus, (g) => g.total_mib! - g.free_mib!) : undefined;
}

/** The recent readings of these machines, or undefined until they arrive. A machine
 * that can't answer has none. */
export function useHistory(nodes: string[], minutes: number) {
  const [state, set] = useState<{
    key: string;
    points: Record<string, Sample[]>;
  }>();
  const key = JSON.stringify([nodes, minutes]);
  useEffect(() => {
    let stale = false;
    const read = async (node: string): Promise<[string, Sample[]]> => {
      try {
        const reply = await call("intelligence", {
          action: "history",
          node,
          minutes,
        });
        return [node, reply.points];
      } catch {
        return [node, []];
      }
    };
    const stop = poll(async () => {
      const rows = await Promise.all(nodes.map(read));
      if (!stale) set({ key, points: Object.fromEntries(rows) });
    }, 15000);
    return () => {
      stale = true;
      stop();
    };
  }, [key]);
  return state?.key === key ? state.points : undefined;
}

export type Reading = { at: number; value?: number | null };
const known = (r: Reading): r is { at: number; value: number } =>
  r.value != null && Number.isFinite(r.value);

/** A round number at or above `max`, for the top of a scale. */
export function roundUp(max: number) {
  if (max <= 0) return 1;
  const unit = 10 ** Math.floor(Math.log10(max));
  return [1, 1.5, 2, 3, 4, 5, 6, 8, 10].find((n) => n * unit >= max)! * unit;
}
export const amount = (value: number) =>
  new Intl.NumberFormat("en-US", {
    maximumFractionDigits: value < 1 ? 2 : value < 100 ? 1 : 0,
  }).format(value);
export function clock(at: number) {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

const HEIGHT = 100;
/** A line for each unbroken run of readings. A reading alone is a dot. */
function trace(runs: [number, number][][]) {
  return runs
    .map((run) =>
      run.length === 1
        ? `M${run[0][0]} ${run[0][1]}h.01`
        : "M" +
          run.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L"),
    )
    .join("");
}

export function TimeChart({
  data,
  title,
  unit,
  upper,
  tall,
  limit,
  cursor,
  onCursor,
}: {
  data: Reading[];
  title: string;
  unit: string;
  // The top of the scale. Without it, a round number above the largest reading.
  upper?: number;
  tall?: boolean;
  limit?: { value: number; label: string };
  // The time read out, when several charts share one.
  cursor?: number;
  onCursor?: (at?: number) => void;
}) {
  const [own, setOwn] = useState<number>();
  const time = onCursor ? cursor : own;
  const move = onCursor ?? setOwn;
  const readings = data.filter(known);
  if (!data.length || !readings.length) return null;
  const start = data[0].at;
  const span = Math.max(1, data[data.length - 1].at - start);
  const top =
    upper ||
    roundUp(Math.max(limit?.value ?? 0, ...readings.map((r) => r.value)));
  const x = (at: number) => (100 * (at - start)) / span;
  const y = (value: number) =>
    100 * (1 - Math.min(1, Math.max(0, value / top)));

  const runs: [number, number][][] = [];
  let open = false;
  for (const r of data) {
    if (known(r)) {
      if (!open) runs.push([]);
      runs[runs.length - 1].push([x(r.at) * 10, y(r.value)]);
    }
    open = known(r);
  }
  const line = trace(runs);
  const area = runs
    .filter((run) => run.length > 1)
    .map((run) => {
      const [first, last] = [run[0][0], run[run.length - 1][0]];
      return `${trace([run])}L${last} ${HEIGHT}L${first} ${HEIGHT}Z`;
    })
    .join("");

  const nearest = (at: number) =>
    readings.reduce((best, r) =>
      Math.abs(r.at - at) < Math.abs(best.at - at) ? r : best,
    );
  const read = time === undefined ? undefined : nearest(time);
  const point = (event: MouseEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    move(start + (span * (event.clientX - box.left)) / box.width);
  };
  const key = (event: KeyboardEvent) => {
    const last = readings.length - 1;
    const now = read ? readings.indexOf(read) : last;
    const next = {
      ArrowLeft: read ? now - 1 : last,
      ArrowRight: now + 1,
      Home: 0,
      End: last,
    }[event.key];
    if (event.key === "Escape") move(undefined);
    if (next === undefined) return;
    event.preventDefault();
    move(readings[Math.min(last, Math.max(0, next))].at);
  };
  const latest = readings[readings.length - 1];
  const words = (r: { value: number }) => `${amount(r.value)} ${unit}`.trim();
  return (
    <div className={"time-chart" + (tall ? " tall" : "")}>
      <span className="ytop numeric muted" aria-hidden="true">
        {amount(top)} {unit}
      </span>
      <div
        className="plot"
        role="img"
        tabIndex={0}
        aria-label={`${title}. Latest ${words(latest)}. Arrow keys read earlier values.`}
        onMouseMove={point}
        onMouseLeave={() => move(undefined)}
        onBlur={() => move(undefined)}
        onKeyDown={key}
      >
        <i className="grid" style={{ top: 0 }} />
        <i className="grid" style={{ top: "50%" }} />
        <i className="grid base" style={{ top: "100%" }} />
        <svg
          viewBox={`0 0 1000 ${HEIGHT}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <path className="area" d={area} />
          <path className="trend" d={line} />
        </svg>
        {limit && (
          <i className="limit" style={{ top: y(limit.value) + "%" }}>
            <span>{limit.label}</span>
          </i>
        )}
        {read && (
          <>
            <i className="cross" style={{ left: x(read.at) + "%" }} />
            <i
              className="cross-dot"
              style={{ left: x(read.at) + "%", top: y(read.value) + "%" }}
            />
            <span
              className="tip"
              style={
                x(read.at) > 50
                  ? { right: 100 - x(read.at) + "%", marginRight: 8 }
                  : { left: x(read.at) + "%", marginLeft: 8 }
              }
            >
              <span className="strong">{words(read)}</span>
              <span className="muted">{clock(read.at)}</span>
            </span>
          </>
        )}
      </div>
      <div className="axis numeric muted" aria-hidden="true">
        <span>{clock(start)}</span>
        <span>{clock(start + span)}</span>
      </div>
      <span className="hide" aria-live="polite">
        {read && `${words(read)} at ${clock(read.at)}`}
      </span>
    </div>
  );
}

/** A line with no scale, beside the number it leads to. */
export function Spark({ values }: { values: (number | null | undefined)[] }) {
  const count = values.length;
  const known = values.filter((v): v is number => v != null);
  if (known.length < 2) return <svg className="spark" aria-hidden="true" />;
  const top = Math.max(...known) || 1;
  const runs: [number, number][][] = [];
  let open = false;
  values.forEach((v, i) => {
    if (v != null) {
      if (!open) runs.push([]);
      runs[runs.length - 1].push([
        (100 * i) / (count - 1),
        27 - (26 * v) / top,
      ]);
    }
    open = v != null;
  });
  return (
    <svg
      className="spark"
      viewBox="0 0 100 28"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d={trace(runs)} />
    </svg>
  );
}
