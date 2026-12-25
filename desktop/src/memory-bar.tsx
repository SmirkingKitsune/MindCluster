// What fills a GPU's memory, as a thin meter or a labelled bar.
import { PROFILES, sum, type Card, type Peer, type Worker } from "./data";
import type { Kind } from "./flow-model";
import type { Catalog } from "./lifecycle";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
/** An amount of memory. Files are in GB, as Hugging Face counts them. */
export const memory = (bytes: number) =>
  bytes >= 10 * GIB
    ? Math.round(bytes / GIB) + " GiB"
    : bytes >= 0.1 * GIB
      ? (bytes / GIB).toFixed(1) + " GiB"
      : Math.round(bytes / MIB) + " MiB";

export type Segment = {
  label: string;
  bytes: number;
  // One hue per model in steps, "solid" for a model in one piece, gray for the rest.
  tone: "m1" | "m2" | "m3" | "m4" | "solid" | "other";
  // An estimate, drawn hatched. A measurement is drawn solid.
  guess?: boolean;
};
const tone = (s: Segment) => `seg ${s.tone}${s.guess ? " guess" : ""}`;
const shown = (segments: Segment[]) => segments.filter((s) => s.bytes > 0);

export function Meter({
  segments,
  total,
  kind,
  tall,
  width,
}: {
  segments: Segment[];
  total: number;
  kind?: Kind;
  tall?: boolean;
  width?: string;
}) {
  const parts = shown(segments);
  return (
    <span
      className={"membar" + (tall ? " tall" : "")}
      data-type={kind ?? ""}
      style={{ width }}
      role="img"
      aria-label={
        parts.map((s) => `${s.label} ${memory(s.bytes)}`).join(", ") ||
        "Nothing in use"
      }
    >
      {parts.map((s) => (
        <i
          key={s.label}
          className={tone(s)}
          style={{ width: (100 * s.bytes) / total + "%" }}
        />
      ))}
    </span>
  );
}

/** Deploy's bar: what a model would take of a GPU's memory, and what's left. */
export function Budget({
  segments,
  total,
  where,
}: {
  segments: Segment[];
  total: number;
  where: string;
}) {
  const parts = shown(segments);
  const used = sum(parts, (s) => s.bytes);
  const scale = Math.max(total, used, 1);
  const over = total > 0 && used > total;
  return (
    <>
      <div className="budget" aria-hidden="true">
        {parts.map((s) => (
          <i
            key={s.label}
            className={tone(s)}
            style={{ width: (100 * s.bytes) / scale + "%" }}
          >
            {s.bytes / scale > 0.09 ? memory(s.bytes) : ""}
          </i>
        ))}
        {over && (
          <b className="edge" style={{ left: (100 * total) / scale + "%" }} />
        )}
      </div>
      <div className="legend">
        {parts.map((s) => (
          <span key={s.label}>
            <i className={tone(s)} />
            {s.label}
            <span className="numeric muted">{memory(s.bytes)}</span>
          </span>
        ))}
        {total > used && (
          <span>
            <i className="seg none" />
            Free
            <span className="numeric muted">{memory(total - used)}</span>
          </span>
        )}
        {over && (
          <span className="strong">
            <i className="edge-key" />
            {where} has {memory(total)}
          </span>
        )}
      </div>
    </>
  );
}

/** The size of what a worker loaded, when this machine knows it. */
function loaded(worker: Worker, catalog?: Catalog) {
  const { card } = worker;
  if (!card) return (PROFILES[worker.profile]?.gib ?? 0) * GIB;
  return (
    catalog?.cached_bytes?.[card.id] ??
    sum(catalog?.layouts?.[card.id]?.parts ?? [], (p) => p.bytes ?? 0)
  );
}

/** What holds the memory of a running worker's GPUs. */
export function usage(worker: Worker, peer: Peer, catalog?: Catalog) {
  const cards = peer.cards.filter((c) => worker.gpus.includes(c.index));
  const total = sum(cards, (c) => c.total) * MIB;
  const free = sum(cards, (c) => c.free) * MIB;
  const used = Math.max(0, total - free);
  // Its own part is known once it has been measured.
  const own = Math.min(used, (worker.performance?.peak_mib ?? 0) * MIB);
  // Each machine of a split model holds an equal share.
  const weights = Math.min(
    own,
    loaded(worker, catalog) / (worker.members?.length ?? 1),
  );
  const segments: Segment[] = own
    ? [
        { label: "Weights", bytes: weights, tone: "m1" },
        { label: "Cache and working memory", bytes: own - weights, tone: "m4" },
        { label: "Other programs", bytes: used - own, tone: "other" },
      ]
    : [{ label: "In use", bytes: used, tone: "solid" }];
  return { total, free, used, own, segments };
}

/** What holds one GPU's memory: its model in one piece, then everything else. */
export function holding(card: Card, peer: Peer, catalog?: Catalog): Segment[] {
  const used = Math.max(0, card.total - card.free) * MIB;
  const { worker } = card;
  if (!worker) return [{ label: "In use", bytes: used, tone: "other" }];
  const { own } = usage(worker, peer, catalog);
  // Until it's been measured, its share of what's in use isn't known.
  const mine = own ? own / worker.gpus.length : used;
  return [
    { label: worker.id, bytes: mine, tone: "solid", guess: !own },
    { label: "Other programs", bytes: used - mine, tone: "other" },
  ];
}
