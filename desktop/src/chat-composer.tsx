// The Chat studio's composer: the message, its files, dictation, the tools a chat may
// ask for, and which model answers and how much it thinks.
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  ArrowUp,
  Check,
  ChevronsUpDown,
  ImagePlus,
  LoaderCircle,
  Mic,
  Paperclip,
  Plus,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { call, plural, reason } from "./data";
import { Button, Working } from "./ui";
import { useRecorder } from "./recorder";
import { clock } from "./wave";
import {
  effortLabel,
  effortNow,
  effortsOf,
  sizeOf,
  type Attached,
  type ChatOptions,
} from "./chat-model";

// A button with a panel that opens over the chat. The panel closes on a click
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

// A tool this chat may ask for, as its MCP server describes it.
export type Tool = {
  server: string;
  serverName: string;
  name: string;
  where: string;
  definition: { name: string };
};
const same = (a: Tool, b: Tool) => a.server === b.server && a.name === b.name;
type Offered = { id: string; name: string; tools?: Tool[]; error?: string };

export type ModelRow = {
  name: string;
  about: string;
  // Off: it can't answer until it's started in Models.
  state: "ready" | "wakes" | "off";
  dot: string;
};

function Tools({
  offered,
  offer,
  chosen,
  choose,
  blocked,
  place,
}: {
  offered: Offered[] | undefined;
  offer: (servers: Offered[]) => void;
  chosen: Tool[];
  choose: (tools: Tool[]) => void;
  // Why this model can't use tools.
  blocked: string;
  place: (node: string) => string;
}) {
  const [error, fail] = useState("");
  // Each server is asked when the menu opens. What it said last time shows until
  // it answers.
  useEffect(() => {
    let here = true;
    const agents = (action: string, more = {}) =>
      call("agents", { action, ...more });
    agents("server-list")
      .then((servers: { id: string; name: string; owner: string }[]) => {
        if (!here) return;
        let all: Offered[] = servers.map(({ id, name }) => ({
          ...offered?.find((s) => s.id === id),
          id,
          name,
        }));
        offer(all);
        for (const { id, name, owner } of servers) {
          const update = (next: Partial<Offered>) => {
            if (!here) return;
            all = all.map((s) =>
              s.id === id ? { id: s.id, name: s.name, ...next } : s,
            );
            offer(all);
          };
          agents("server-tools", { server: id }).then(
            (tools: { name: string; definition?: Tool["definition"] }[]) =>
              update({
                tools: tools.flatMap(({ name: tool, definition }) =>
                  definition
                    ? {
                        server: id,
                        serverName: name,
                        name: tool,
                        where: `${name}, on ${place(owner)}`,
                        definition,
                      }
                    : [],
                ),
              }),
            (e) => update({ error: reason(e) }),
          );
        }
      })
      .catch((e) => here && fail(reason(e)));
    return () => {
      here = false;
    };
  }, []);
  const listed = offered?.flatMap((s) => s.tools ?? []) ?? [];
  const waiting =
    !error && (!offered || offered.some((s) => !s.tools && !s.error));
  // Tools that are on stay listed when their server stops offering them, so they
  // can be turned off.
  const gone = waiting
    ? []
    : chosen.filter((tool) => !listed.some((t) => same(t, tool)));
  return (
    <>
      <h3 className="label chat-pop-title">Tools this chat can ask for</h3>
      {blocked && <p className="chat-pop-note muted">{blocked}</p>}
      <div className="chat-tools-list">
        {[...listed, ...gone].map((tool) => (
          <label className="chat-switch" key={tool.server + tool.name}>
            <input
              type="checkbox"
              disabled={!!blocked}
              checked={chosen.some((t) => same(t, tool))}
              onChange={(e) =>
                choose(
                  e.target.checked
                    ? [...chosen, tool]
                    : chosen.filter((t) => !same(t, tool)),
                )
              }
            />
            <span>
              {tool.name}
              <span className="muted">
                {gone.includes(tool)
                  ? `${tool.serverName} doesn’t offer it now`
                  : tool.where}
              </span>
            </span>
          </label>
        ))}
        {offered?.map(
          (s) =>
            s.error && (
              <p className="chat-pop-note bad" key={s.id}>
                {s.name} didn’t answer. {s.error}
              </p>
            ),
        )}
        {error && <p className="chat-pop-note bad">{error}</p>}
        {waiting && (
          <div className="chat-pop-note">
            <Working>Finding tools</Working>
          </div>
        )}
      </div>
      <p className="chat-pop-note muted">
        {offered && !offered.length ? "None yet. " : "You approve each call. "}
        Add servers under Agents.
      </p>
    </>
  );
}

function Models({
  rows,
  model,
  choose,
  note,
  options,
  effort,
  setEffort,
  deploy,
}: {
  rows: ModelRow[];
  model: string;
  choose: (model: string) => void;
  note: string;
  options?: ChatOptions;
  effort?: string;
  setEffort: (effort: string) => void;
  deploy: () => void;
}) {
  const efforts = effortsOf(options);
  const now = effortNow(options, effort);
  const always = options?.thinking === "always";
  return (
    <>
      <h3 className="label chat-pop-title">Model</h3>
      <div className="chat-models">
        {rows.map((row) => (
          <button
            key={row.name}
            type="button"
            className="chat-choice"
            aria-pressed={row.name === model}
            disabled={row.state === "off"}
            onClick={() => choose(row.name)}
          >
            <span className={`lt-dot lt-dot-${row.dot}`} />
            <span className="chat-choice-text">
              <span className="wrap">{row.name}</span>
              <span className="muted">{row.about}</span>
            </span>
            {row.name === model && <Check size={15} className="picked" />}
          </button>
        ))}
        {!rows.length && (
          <div className="chat-pop-note stack">
            No text model is deployed.
            <div>
              <Button onClick={deploy}>Deploy model</Button>
            </div>
          </div>
        )}
      </div>
      {note && <p className="chat-pop-note muted">{note}</p>}
      {model && (efforts.length > 0 || always) && (
        <>
          <hr />
          <h3 className="label chat-pop-title">Thinking</h3>
          {efforts.length > 0 && (
            <div className="chat-effort" role="group" aria-label="Thinking">
              {efforts.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={value === now}
                  onClick={() => setEffort(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {always && (
            <p className="chat-pop-note muted">
              This model always thinks, so there is no Off.
            </p>
          )}
        </>
      )}
    </>
  );
}

function Tray({
  files,
  drop,
  choose,
  remove,
}: {
  files: Attached[];
  // Attach also shows where to drop files.
  drop: boolean;
  choose: () => void;
  remove: (file: Attached) => void;
}) {
  return (
    <div className="chat-tray">
      {files.map((file) => (
        <div
          key={file.id}
          className={"chat-file" + (file.kind === "image" ? " picture" : "")}
          title={`${file.name}, ${sizeOf(file.size)}`}
        >
          {file.kind === "image" ? (
            <img src={file.url} alt={file.name} />
          ) : (
            <>
              <span className="cut">{file.name}</span>
              <span className="muted">{sizeOf(file.size)}</span>
            </>
          )}
          <button
            type="button"
            aria-label={`Remove ${file.name}`}
            onClick={() => remove(file)}
          >
            <X size={13} />
          </button>
        </div>
      ))}
      {drop && (
        <button type="button" className="chat-drop" onClick={choose}>
          <ImagePlus size={18} />
          <span>
            Drop files here, or choose them
            <span className="muted">
              Images up to 20 MB, text up to 200 KB. Images sync to every peer
              at full size.
            </span>
          </span>
        </button>
      )}
    </div>
  );
}

export function Composer({
  active,
  fresh,
  box,
  draft,
  setDraft,
  files,
  add,
  remove,
  attaching,
  attach,
  menu,
  setMenu,
  tools,
  setTools,
  toolsBlocked,
  model,
  rows,
  choose,
  modelNote,
  options,
  effort,
  setEffort,
  listener,
  deployListener,
  deploy,
  place,
  note,
  busy,
  blocked,
  send,
  stop,
}: {
  active: boolean;
  // Changes when another chat opens, which ends any dictation.
  fresh: number;
  box: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  setDraft: (text: string) => void;
  files: Attached[];
  add: (files: File[]) => void;
  remove: (file: Attached) => void;
  attaching: boolean;
  attach: () => void;
  menu: string;
  setMenu: (menu: string) => void;
  tools: Tool[];
  setTools: (tools: Tool[]) => void;
  toolsBlocked: string;
  model: string;
  rows: ModelRow[];
  choose: (model: string) => void;
  modelNote: string;
  options?: ChatOptions;
  effort?: string;
  setEffort: (effort: string) => void;
  // The model that writes down speech, or "" when none is deployed.
  listener: string;
  deployListener: () => void;
  deploy: () => void;
  // "this machine", or which peer.
  place: (node: string) => string;
  // Something to say about the files.
  note: string;
  busy: boolean;
  // Nothing can be sent: no model, or a chat is opening.
  blocked: boolean;
  send: (text: string) => void;
  stop: () => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const recorder = useRecorder();
  const { started } = recorder;
  const [writing, setWriting] = useState(false);
  const [trouble, warn] = useState("");
  const [unheard, showUnheard] = useState(false);
  const [offered, offer] = useState<Offered[]>();
  // Which dictation is current, so a late transcript doesn't land in another chat.
  const turn = useRef(0);

  useEffect(() => {
    turn.current++;
    recorder.drop();
    setWriting(false);
    warn("");
    showUnheard(false);
  }, [fresh]);
  useEffect(() => {
    if (!active) recorder.drop();
  }, [active]);
  useEffect(() => {
    if (!started) return;
    const leave = (e: KeyboardEvent) => {
      if (e.key === "Escape") discard();
    };
    document.addEventListener("keydown", leave);
    return () => document.removeEventListener("keydown", leave);
  }, [started]);

  const focus = () => requestAnimationFrame(() => box.current?.focus());
  const toggle = (name: string) => (open: boolean) => setMenu(open ? name : "");

  function hear() {
    warn("");
    setMenu("");
    if (!listener) return showUnheard(!unheard);
    recorder.start().catch((e) => warn(reason(e)));
  }
  function discard() {
    recorder.drop();
    focus();
  }
  // Ends the dictation and gives the message with what was said added to it, or
  // null if that didn't work.
  async function finish(): Promise<string | null> {
    const mine = ++turn.current;
    setWriting(true);
    try {
      const data = await recorder.stop();
      if (!data) return null;
      const reply = await call("transcribe", {
        model: listener,
        response_format: "json",
        file: { name: "dictation.wav", type: "audio/wav", data },
      });
      if (turn.current !== mine) return null;
      const text = String(reply?.text ?? "").trim();
      if (!text) throw Error("No speech was heard.");
      return [draft.trimEnd(), text].filter(Boolean).join(" ");
    } catch (e) {
      if (turn.current === mine) warn(reason(e));
      return null;
    } finally {
      if (turn.current === mine) setWriting(false);
    }
  }
  async function write() {
    const text = await finish();
    if (text !== null) setDraft(text);
    focus();
  }
  async function submit() {
    if (busy || blocked || writing) return;
    if (!started) {
      if (draft.trim() || files.length) send(draft.trim());
      return;
    }
    const text = await finish();
    if (text !== null) send(text);
    focus();
  }

  const ready = !blocked && !writing && (!!started || !!draft.trim());
  const label = effortLabel(options, effort);
  const about = trouble || note;
  return (
    <div className="lt-composer">
      {(attaching || files.length > 0) && (
        <Tray
          files={files}
          drop={attaching}
          choose={() => picker.current?.click()}
          remove={remove}
        />
      )}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label="Images or text files"
        onChange={(e) => {
          add([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
      {about && (
        <p className="chat-note bad" role="alert">
          {about}
        </p>
      )}
      {unheard && !listener && (
        <div className="chat-note row" role="status">
          <span>
            Dictation needs a speech recognition model, such as Qwen3-ASR.
          </span>
          <Button size="sm" onClick={deployListener}>
            Model cards
          </Button>
        </div>
      )}
      {started ? (
        <div className="chat-hear">
          <span className="chat-heard" role="status">
            {/* Announced once, not every second. */}
            <span className="chat-hidden">Listening</span>
            <span className="numeric" aria-hidden="true">
              {clock((Date.now() - started) / 1000)}
            </span>
          </span>
          <div className="chat-wave" aria-hidden="true">
            {recorder.levels.map((level, i) => (
              <span key={i} style={{ height: `${8 + level * 92}%` }} />
            ))}
          </div>
          <Button variant="ghost" onClick={discard}>
            Discard
          </Button>
          <Button onClick={write}>
            <Square size={12} />
            Stop
          </Button>
        </div>
      ) : writing ? (
        <div className="chat-hear muted" role="status">
          <LoaderCircle size={15} className="lt-spin" />
          {listener} is writing it down
        </div>
      ) : (
        <textarea
          ref={box}
          rows={2}
          aria-label="Message"
          placeholder={model ? "Message " + model : "No model is ready"}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={(e) => {
            const pasted = [...e.clipboardData.files];
            if (!pasted.length) return;
            e.preventDefault();
            add(pasted);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing)
              return;
            e.preventDefault();
            submit();
          }}
        />
      )}
      <div className="chat-tools-row">
        <Menu
          open={menu === "plus"}
          set={toggle("plus")}
          className="above chat-plus"
          label="Files and tools"
          button={
            <>
              <button
                type="button"
                className="chat-round"
                aria-label="Add files or tools"
                title="Add files or tools"
                aria-expanded={menu === "plus"}
                onClick={() => setMenu(menu === "plus" ? "" : "plus")}
              >
                <Plus size={18} />
              </button>
              <button
                type="button"
                className="chat-round"
                aria-label="Dictate"
                title="Dictate"
                aria-pressed={!!started}
                disabled={writing}
                onClick={() => (started ? discard() : hear())}
              >
                <Mic size={17} />
              </button>
              {tools.length > 0 && !toolsBlocked && (
                <Button
                  variant="ghost"
                  onClick={() => setMenu(menu === "plus" ? "" : "plus")}
                >
                  <Wrench size={14} />
                  {plural(tools.length, "tool")}
                </Button>
              )}
            </>
          }
        >
          <button
            type="button"
            className="chat-choice"
            onClick={() => {
              attach();
              setMenu("");
              picker.current?.click();
            }}
          >
            <Paperclip size={15} />
            <span>Add images or text files</span>
          </button>
          <hr />
          <Tools
            offered={offered}
            offer={offer}
            chosen={tools}
            choose={setTools}
            blocked={toolsBlocked}
            place={place}
          />
        </Menu>
        <div className="push">
          <Menu
            open={menu === "model"}
            set={toggle("model")}
            className="above end chat-model-menu"
            label="Model and thinking"
            button={
              <button
                type="button"
                className="chat-model"
                aria-expanded={menu === "model"}
                onClick={() => setMenu(menu === "model" ? "" : "model")}
              >
                <span className="cut">{model || "No model is ready"}</span>
                {label && <span className="muted">{label}</span>}
                <ChevronsUpDown size={14} />
              </button>
            }
          >
            <Models
              rows={rows}
              model={model}
              choose={choose}
              note={modelNote}
              options={options}
              effort={effort}
              setEffort={setEffort}
              deploy={deploy}
            />
          </Menu>
        </div>
        {busy ? (
          <button
            type="button"
            className="chat-round stop"
            aria-label="Stop"
            title="Stop"
            onClick={stop}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <rect width="12" height="12" rx="2" fill="currentColor" />
            </svg>
          </button>
        ) : (
          <button
            type="button"
            className="chat-round send"
            aria-label="Send"
            title="Send"
            disabled={!ready && (blocked || writing || !files.length)}
            onClick={submit}
          >
            <ArrowUp size={18} strokeWidth={2.25} />
          </button>
        )}
      </div>
    </div>
  );
}
