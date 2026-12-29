import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { LoaderCircle, Minus, Square, X } from "lucide-react";
import {
  PROFILES,
  STATES,
  call,
  called,
  poll,
  size,
  type Worker,
} from "./data";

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

export function TitleBar() {
  const act = (action: string) => () => call("window", { action });
  return (
    <header className="lt-titlebar">
      <div className="lt-titlebar-title">
        <Mark size={14} />
        MindCluster
      </div>
      <div className="lt-titlebar-center" />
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
// staging folder, and the size it expects when the download recorded one. `from`
// is the machine it copies them from, unless they come from Hugging Face.
export type Download = { bytes: number; total?: number; from?: string };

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
    const { bytes, from } = download;
    if (bytes >= expected * (approximate ? 0.97 : 1))
      return "Checking the downloaded weights.";
    const [first, last] = [samples[0], samples.at(-1)];
    const span = first && last ? (last[0] - first[0]) / 1000 : 0;
    const rate = first && last && span >= 10 ? (last[1] - first[1]) / span : 0;
    return (
      (from
        ? `Copying the weights from ${called(from)}: `
        : "Downloading the weights: ") +
      `${size(bytes)} of ` +
      `${approximate ? "about " : ""}${size(expected)}` +
      (rate > 0 ? `, ${duration((expected - bytes) / rate)} left.` : ".")
    );
  }
  if (expected && peak >= expected * (approximate ? 0.9 : 1))
    return "Starting SGLang and loading the model.";
  return "Installing SGLang, downloading the weights and loading the model. A first deployment can take a while.";
}

/** What a model being provisioned is doing. On this machine the main process can
 * measure the weight download, so say how far it has got. */
export function useSetup(w: Worker | undefined, local: boolean) {
  const [download, measure] = useState<Download>();
  const samples = useRef<[number, number][]>([]);
  const peak = useRef(0);
  // Kept for once the weights move into place and the readings stop.
  const total = useRef<number>(undefined);
  const id = w?.id;
  useEffect(() => {
    if (!local || !id) return;
    const check = () =>
      call("progress")
        .then((sizes: Record<string, Download>) => {
          const now = sizes?.[id];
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
  }, [local, id]);
  const size = total.current;
  return {
    text: setupText(w?.profile, download, size, peak.current, samples.current),
    // How much has arrived, from 0 to 1, while it's downloading.
    got:
      size && download && download.bytes < size
        ? download.bytes / size
        : undefined,
    // Everything has arrived, so it's checking, installing or loading.
    arrived: !!size && peak.current >= size,
  };
}
export function Setup({ w, local }: { w: Worker; local: boolean }) {
  return <div className="muted">{useSetup(w, local).text}</div>;
}

export function Working({ children }: { children: ReactNode }) {
  return (
    <div className="state" role="status">
      <LoaderCircle size={16} strokeWidth={1.75} className="lt-spin" />
      {children}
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

// A button with a panel that opens over the page. The panel closes on a click
// elsewhere, and focus comes back to the button.
export function Menu({
  open,
  set,
  button,
  className = "",
  label,
  children,
}: {
  open: boolean;
  set: (open: boolean) => void;
  button: ReactNode;
  className?: string;
  // Names the panel, unless what's inside does.
  label?: string;
  children: ReactNode;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const was = useRef(false);
  useEffect(() => {
    const here = anchor.current!;
    if (!open) {
      if (was.current && document.activeElement === document.body)
        here.querySelector("button")?.focus();
      was.current = false;
      return;
    }
    was.current = true;
    const panel = here.lastElementChild!;
    if (!panel.contains(document.activeElement))
      (
        panel.querySelector<HTMLElement>('[aria-pressed="true"]:enabled') ??
        panel.querySelector<HTMLElement>("button:enabled, input:enabled")
      )?.focus();
    const away = (e: MouseEvent) => {
      if (!here.contains(e.target as Node)) set(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);
  return (
    <div className="chat-anchor" ref={anchor}>
      {button}
      {open &&
        (label ? (
          <div
            className={"chat-pop " + className}
            role="group"
            aria-label={label}
          >
            {children}
          </div>
        ) : (
          children
        ))}
    </div>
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
