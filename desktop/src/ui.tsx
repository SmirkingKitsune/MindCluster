import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import {
  ArrowUp,
  ChevronDown,
  LoaderCircle,
  Minus,
  Square,
  X,
} from "lucide-react";
import { PROFILES, STATES, call, poll, size, type Worker } from "./data";
import { Markdown } from "./markdown";

const cx = (...names: (string | false | undefined)[]) =>
  names.filter(Boolean).join(" ");

export function Button({
  variant = "secondary",
  size = "md",
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
}) {
  return (
    <button
      type="button"
      {...rest}
      className={cx("lt-btn", "lt-btn-" + variant, "lt-btn-" + size, className)}
    />
  );
}

// The MindCluster mark from assets/branding/MindCluster.svg, cropped to its
// outline. The eyes are holes, so the surface behind shows through in either
// theme.
export function Mark({ size = 16 }: { size?: number }) {
  return (
    <svg
      className="lt-mark"
      viewBox="118 246 1017 790"
      width={Math.round((size * 1017) / 790)}
      height={size}
      aria-hidden="true"
    >
      <path
        fill="#f2b84b"
        fillRule="evenodd"
        d="M247 450C260 332 374 246 506 246C596 246 675 288 712 357C748 327 794 310 843 310C950 310 1035 393 1030 498C1097 530 1135 598 1135 672C1135 816 997 928 821 928C746 928 682 902 634 857C579 905 511 927 429 919C399 974 348 1016 292 1029C265 1036 245 1010 261 985C287 944 299 902 294 875C194 847 118 754 118 648C118 562 167 485 247 450ZM468 610a45.5 79 0 1 0 91 0a45.5 79 0 1 0-91 0ZM695 610a45.5 79 0 1 0 91 0a45.5 79 0 1 0-91 0Z"
      />
    </svg>
  );
}

export function TitleBar({ slot }: { slot: (el: HTMLElement | null) => void }) {
  const act = (action: string) => () => call("window", { action });
  return (
    <header className="lt-titlebar">
      <div className="lt-titlebar-title">
        <Mark size={14} />
        MindCluster
      </div>
      <div className="lt-titlebar-center" ref={slot} />
      <div className="lt-wcs">
        <button
          className="lt-wc"
          aria-label="Minimize"
          onClick={act("minimize")}
        >
          <Minus size={14} strokeWidth={1.75} />
        </button>
        <button
          className="lt-wc"
          aria-label="Maximize"
          onClick={act("maximize")}
        >
          <Square size={12} strokeWidth={1.75} />
        </button>
        <button
          className="lt-wc lt-wc-close"
          aria-label="Close"
          onClick={act("close")}
        >
          <X size={14} strokeWidth={1.75} />
        </button>
      </div>
    </header>
  );
}

export function ModelChip({
  name,
  ready,
  open,
  onClick,
}: {
  name: string;
  ready: boolean;
  open: boolean;
  onClick: () => void;
}) {
  return (
    <button
      className={cx("lt-chip", ready && "lt-chip-ready")}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={onClick}
    >
      <span className={cx("lt-dot", ready && "lt-dot-ready")} />
      {name}
      <ChevronDown size={14} strokeWidth={1.75} />
    </button>
  );
}

export function State({ value }: { value: string }) {
  const [label, tone] = STATES[value] ?? [value, "idle"];
  return (
    <span className={cx("state", tone === "error" && "bad")}>
      <span className={"lt-dot lt-dot-" + tone} />
      {label}
    </span>
  );
}

const GIB = 1024 ** 3;
const duration = (seconds: number) => {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return `about ${minutes} min`;
  const rest = minutes % 60;
  return `about ${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
};

// A deployment's download as the main process measures it: the bytes in its
// staging folder, and the size it expects when the download recorded one.
export type Download = { bytes: number; total?: number };

// What Setup says. `download` is undefined while nothing is staged: before
// the download starts and once the weights have moved into place. `total` is
// the last size recorded. Built-in profiles have an approximate size for a
// download from before sizes were recorded. `peak` is the most bytes seen,
// and `samples` are recent [time in ms, bytes] readings.
export function setupText(
  profile: string,
  download: Download | undefined,
  total: number | undefined,
  peak: number,
  samples: [number, number][],
) {
  const approximate = !total && PROFILES[profile]?.gib;
  const expected = total || (approximate ? approximate * GIB : 0);
  if (expected && download) {
    const { bytes } = download;
    if (bytes >= expected * (approximate ? 0.97 : 1))
      return "Checking the downloaded weights.";
    const [first, last] = [samples[0], samples.at(-1)];
    const span = first && last ? (last[0] - first[0]) / 1000 : 0;
    const rate = first && last && span >= 10 ? (last[1] - first[1]) / span : 0;
    return (
      `Downloading the weights: ${size(bytes)} of ` +
      `${approximate ? "about " : ""}${size(expected)}` +
      (rate > 0 ? `, ${duration((expected - bytes) / rate)} left.` : ".")
    );
  }
  if (expected && peak >= expected * (approximate ? 0.9 : 1))
    return "Starting SGLang and loading the model.";
  return "Installing SGLang, downloading the weights and loading the model. A first deployment can take a while.";
}

// What a model being provisioned is doing. On this machine the main process
// can measure the weight download, so show how far it has got.
export function Setup({ w, local }: { w: Worker; local: boolean }) {
  const [download, measure] = useState<Download>();
  const samples = useRef<[number, number][]>([]);
  const peak = useRef(0);
  // Kept for once the weights move into place and the readings stop.
  const total = useRef<number>(undefined);
  useEffect(() => {
    if (!local) return;
    const check = () =>
      call("progress")
        .then((sizes: Record<string, Download>) => {
          const now = sizes?.[w.id];
          if (now) {
            const at = Date.now();
            peak.current = Math.max(peak.current, now.bytes);
            if (now.total) total.current = now.total;
            samples.current = [
              ...samples.current.filter(([t]) => at - t < 60000),
              [at, now.bytes],
            ];
          }
          measure(now);
        })
        .catch(() => {});
    return poll(check, 2000);
  }, [local, w.id]);
  return (
    <div className="muted">
      {setupText(
        w.profile,
        download,
        total.current,
        peak.current,
        samples.current,
      )}
    </div>
  );
}

export function Working({ children }: { children: ReactNode }) {
  return (
    <div className="state" role="status">
      <LoaderCircle size={16} strokeWidth={1.75} className="lt-spin" />
      {children}
    </div>
  );
}

// `markdown` is model output, rendered as Markdown before `children`.
export function ChatMessage({
  role,
  name,
  meta,
  streaming,
  markdown,
  children,
}: {
  role: string;
  name?: string;
  meta?: ReactNode;
  streaming?: boolean;
  markdown?: string;
  children?: ReactNode;
}) {
  const caret = streaming ? (
    <span className="lt-caret" aria-hidden="true" />
  ) : undefined;
  return (
    <article className={"lt-msg lt-msg-" + role} aria-busy={streaming}>
      {role !== "user" && <div className="lt-msg-head">{name}</div>}
      <div className="lt-msg-body">
        {markdown === undefined ? (
          <>
            {children}
            {caret}
          </>
        ) : (
          <>
            <Markdown text={markdown} tail={caret} />
            {children}
          </>
        )}
      </div>
      {meta && <div className="lt-msg-meta">{meta}</div>}
    </article>
  );
}

export function Composer({
  placeholder,
  disabled,
  generating,
  tokens,
  onSend,
  onStop,
}: {
  placeholder: string;
  disabled: boolean;
  generating: boolean;
  tokens?: string;
  onSend: (text: string) => void;
  onStop: () => void;
}) {
  const [text, set] = useState("");
  const send = () => {
    if (disabled || generating || !text.trim()) return;
    onSend(text.trim());
    set("");
  };
  return (
    <div className="lt-composer">
      <textarea
        rows={2}
        aria-label="Message"
        placeholder={placeholder}
        value={text}
        onChange={(e) => set(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing)
            return;
          e.preventDefault();
          send();
        }}
      />
      <div className="lt-composer-bar">
        {tokens && <span className="lt-composer-count numeric">{tokens}</span>}
        {generating ? (
          <Button
            className="lt-btn-icon"
            aria-label="Stop generating"
            onClick={onStop}
          >
            <Square size={14} strokeWidth={1.75} fill="currentColor" />
          </Button>
        ) : (
          <Button
            variant="primary"
            className="lt-btn-icon"
            aria-label="Send"
            disabled={disabled || !text.trim()}
            onClick={send}
          >
            <ArrowUp size={16} strokeWidth={1.75} />
          </Button>
        )}
      </div>
    </div>
  );
}

export function Section({
  title,
  note,
  children,
}: {
  title: ReactNode;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="sec">
      <div className="stack tight">
        <h2 className="heading">{title}</h2>
        {note && <div className="muted">{note}</div>}
      </div>
      <div className="stack">{children}</div>
    </section>
  );
}

export function Field({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <label className="field">
      {label}
      {children}
    </label>
  );
}

export function Copy({
  text,
  label = "Copy",
  ghost,
}: {
  text: string;
  label?: string;
  ghost?: boolean;
}) {
  const [done, set] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => set(false), 2000);
    return () => clearTimeout(timer);
  }, [done]);
  return (
    <Button
      size="sm"
      variant={ghost ? "ghost" : "secondary"}
      onClick={() => navigator.clipboard.writeText(text).then(() => set(true))}
    >
      {done ? "Copied" : label}
    </Button>
  );
}

// Danger actions only ever appear inside this confirmation.
export function Confirm({
  title,
  children,
  keep,
  action,
  onClose,
  onConfirm,
}: {
  title: string;
  children: ReactNode;
  keep: string;
  action: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} aria-label={title} onClose={onClose}>
      <div className="stack">
        <h2 className="title">{title}</h2>
        <p className="muted">{children}</p>
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <Button onClick={onClose}>{keep}</Button>
          <Button variant="danger" onClick={onConfirm}>
            {action}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
