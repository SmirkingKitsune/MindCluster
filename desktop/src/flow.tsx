// The file diagram: what goes into a model, the parts it's made of, and what comes
// out. Small on a tile, full size on a model's page and in Deploy.
import { useEffect, useState, type CSSProperties } from "react";
import {
  AudioLines,
  ChartScatter,
  CircleCheck,
  CircleSlash,
  Download,
  Files,
  Film,
  Gauge,
  Image,
  LoaderCircle,
  MessageSquareText,
  Mic,
  Music,
  Puzzle,
  Search,
  Tag,
  Text,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { call, type ModelCard } from "./data";
import {
  MINI_HEIGHT,
  STATE_WORDS,
  describe,
  draw,
  mini,
  shapeOf,
  type Block,
  type Box,
  type FileState,
  type Kind,
  type Layout,
  type Line,
  type Port,
  type Shape,
  type Side,
} from "./flow-model";
import {
  ACTIVE,
  PARTIAL,
  draftKind,
  gigabytes,
  type Catalog,
  type Checkpoint,
  type Job,
  type Life,
} from "./lifecycle";

const PORTS: Record<Port, LucideIcon> = {
  Text,
  Image,
  Video: Film,
  Speech: AudioLines,
  Voice: Mic,
  Lyrics: Text,
  Style: Tag,
  Music,
  "Text and speech": AudioLines,
  Vector: ChartScatter,
  Query: Search,
  Documents: Files,
  Score: Gauge,
};
const STATES: Record<FileState, LucideIcon> = {
  have: CircleCheck,
  get: Download,
  part: Download,
  load: LoaderCircle,
  skip: CircleSlash,
  missing: TriangleAlert,
};
export const KIND_ICONS: Record<Kind, LucideIcon> = {
  text: MessageSquareText,
  sound: AudioLines,
  image: Image,
  search: Search,
  part: Puzzle,
};

/** Bytes in a few characters, for a block that is only so wide. */
export const whole = (bytes = 0) =>
  bytes >= 1e10 ? Math.round(bytes / 1e9) + " GB" : gigabytes(bytes);

/** Where a card's files are, and how much of them has arrived. */
export function filesOf(life: Life): { state: FileState; got: number } {
  const { job } = life;
  if (life.downloaded) return { state: "have", got: 1 };
  if (job && [...ACTIVE, ...PARTIAL].includes(job.state))
    return { state: "part", got: job.total ? job.bytes / job.total : 0 };
  return { state: "get", got: 0 };
}

const sideName = (part: Checkpoint) =>
  part.card?.family === "draft"
    ? `${draftKind(part.card.algorithm) || "Speculative"} draft`
    : (part.card?.name ?? part.role);

/** A saved card's shape, with its attached files. */
export function pictureOf(
  card: ModelCard,
  catalog: Catalog,
  life: Life,
  {
    jobs = [],
    bytes = 0,
    edit,
    state,
    got,
  }: {
    jobs?: Job[];
    // The size of its files when nothing here says.
    bytes?: number;
    edit?: boolean;
    state?: FileState;
    got?: number;
  } = {},
): Shape {
  const own = life.parts.find((p) => p.key === "target");
  const layouts = catalog.layouts ?? {};
  const sides = life.parts
    .filter((p) => p.key !== "target")
    .map((p): Side => {
      const job =
        p.card &&
        jobs.find((j) => j.card_id === p.card!.id && ACTIVE.includes(j.state));
      const size =
        p.stored?.bytes ??
        layouts[p.card?.id ?? ""]?.parts.reduce(
          (n, part) => n + (part.bytes ?? 0),
          0,
        );
      return {
        id:
          p.key === "tokenizer"
            ? "tokenizer"
            : p.role === "Draft"
              ? "draft"
              : "adapter",
        label: p.missing ? `Missing ${p.role.toLowerCase()}` : sideName(p),
        bytes: size || undefined,
        state: p.missing ? "missing" : p.stored ? "have" : job ? "part" : "get",
        got: job?.total ? job.bytes / job.total : 0,
      };
    });
  const files = filesOf(life);
  return shapeOf(card, {
    layout: layouts[card.id],
    state: state ?? files.state,
    got: got ?? files.got,
    bytes: own?.stored?.bytes || bytes,
    sides,
    hosts: life.aux ? life.attachedTo.map((c) => c.name) : undefined,
    edit,
  });
}

/** The library with this card's parts read. When its files aren't here, Hugging Face
 * says what they hold, so ask only for a card the person has opened. */
export function useLayout(card?: ModelCard, catalog?: Catalog) {
  const [found, set] = useState<{ key: string; layout: Layout }>();
  const key = card
    ? JSON.stringify([
        card.family,
        card.repo,
        card.revision,
        card.quantization,
        card.gguf,
        card.folder,
      ])
    : "";
  const saved = card && catalog?.layouts?.[card.id];
  const ready = !!catalog;
  useEffect(() => {
    if (!card || !ready || saved) return;
    let stale = false;
    call("cards", { action: "layout", card })
      .then((layout) => !stale && set({ key, layout }))
      // Without it, the picture shows the model as one part.
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [key, ready, !saved]);
  const layout = saved ?? (found?.key === key ? found.layout : undefined);
  return (
    catalog &&
    (card && layout
      ? { ...catalog, layouts: { ...catalog.layouts, [card.id]: layout } }
      : catalog)
  );
}

const at = ({ x, y, w, h }: Box): CSSProperties => ({
  left: x + "%",
  top: y,
  width: w + "%",
  height: h,
});

function Lines({ lines, height }: { lines: Line[]; height: number }) {
  return (
    <svg
      className="flow-lines"
      viewBox={`0 0 1000 ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {lines.map((line, i) => (
        <path key={i} d={line.d} className={line.off ? "off" : undefined} />
      ))}
    </svg>
  );
}

/** A tile's picture. The tile's own words say what it shows. */
export function Mini({ shape, running }: { shape: Shape; running?: boolean }) {
  const picture = mini(shape);
  return (
    <div className="mini" aria-hidden="true">
      <Lines lines={picture.lines} height={MINI_HEIGHT} />
      {picture.ports.map(({ port, y, out, off }, i) => {
        const Icon = PORTS[port];
        return (
          <Icon
            key={i}
            className={"mini-port" + (out ? " out" : "") + (off ? " off" : "")}
            style={{ top: y }}
          />
        );
      })}
      {picture.blocks.map((block, i) => (
        <span
          key={i}
          className={[
            "mini-block",
            block.ghost ? "ghost" : running ? "on" : block.state,
            block.main && "main",
          ]
            .filter(Boolean)
            .join(" ")}
          style={
            {
              ...at(block.box),
              "--got": Math.round(block.got * 100) + "%",
            } as CSSProperties
          }
        >
          {block.bytes ? whole(block.bytes) : ""}
        </span>
      ))}
    </div>
  );
}

function FileStateWords({
  state,
  got = 0,
  bytes,
}: {
  state: FileState;
  got?: number;
  bytes?: number;
}) {
  const Icon = STATES[state];
  return (
    <span className="flow-state">
      <Icon
        size={14}
        className={state === "load" ? "lt-spin" : undefined}
        aria-hidden="true"
      />
      {state === "part" && bytes && got > 0 ? (
        `${gigabytes(bytes * got) || "0 GB"} of ${gigabytes(bytes)}`
      ) : state === "skip" ? (
        <>
          Not loaded<span className="flow-by"> by SGLang</span>
        </>
      ) : (
        STATE_WORDS[state]
      )}
    </span>
  );
}

/** The diagram at full size. Its parts are buttons that `pick` answers to. */
export function Flow({
  shape,
  small,
  picked,
  pick,
}: {
  shape: Shape;
  small?: boolean;
  picked?: string;
  pick: (id: string) => void;
}) {
  const { height, frame, parts, lines, dots, ports } = draw(shape, small);
  const part = (block: Block, box: Box, look: string) => (
    <button
      key={block.id}
      type="button"
      className={[
        "flow-part",
        look,
        block.state && "solo " + block.state,
        block.empty && "empty",
      ]
        .filter(Boolean)
        .join(" ")}
      style={at(box)}
      aria-pressed={picked === undefined ? undefined : picked === block.id}
      onClick={() => pick(block.id)}
    >
      <span className="flow-name">{block.label}</span>
      {!block.empty && look !== "host" && (
        <span className="numeric">{gigabytes(block.bytes)}</span>
      )}
      {block.state && (
        <FileStateWords
          state={block.state}
          got={block.got}
          bytes={block.bytes}
        />
      )}
    </button>
  );
  return (
    <div
      className="flow"
      data-type={shape.kind}
      role="group"
      aria-label={describe(shape, gigabytes)}
      style={{ height }}
    >
      {shape.frame && frame && (
        <div className={"flow-file " + shape.state} style={at(frame)}>
          <div className="flow-file-head">
            <span className="strong">{shape.frame}</span>
            <span className="numeric">{gigabytes(shape.bytes)}</span>
            <FileStateWords
              state={shape.state}
              got={shape.got}
              bytes={shape.bytes}
            />
          </div>
          {(shape.state === "part" || shape.state === "load") && (
            <i
              className="flow-got"
              style={{
                width: (shape.state === "load" ? 1 : shape.got) * 100 + "%",
              }}
            />
          )}
        </div>
      )}
      <Lines lines={lines} height={height} />
      {ports.map(({ port, y, out, off }, i) => {
        const Icon = PORTS[port];
        return (
          <div
            key={i}
            className={"flow-port" + (out ? " out" : "") + (off ? " off" : "")}
            style={{ top: y }}
          >
            <Icon size={14} aria-hidden="true" />
            <span>{port}</span>
          </div>
        );
      })}
      {parts.map(({ block, box, look }) => part(block, box, look))}
      {dots.map((dot, i) => (
        <i
          key={i}
          className={"flow-dot" + (dot.off ? " off" : "")}
          style={{ left: dot.x + "%", top: dot.y }}
        />
      ))}
    </div>
  );
}
