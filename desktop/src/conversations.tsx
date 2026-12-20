import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { STATES, call, count, reason, sum, type App, type Data } from "./data";
import { Button, ChatMessage, Composer, ModelChip } from "./ui";

type Turn = {
  id?: string;
  role: string;
  text: string;
  model?: string;
  meta?: string;
  error?: string;
  // The chat stream that writes this turn.
  stream?: string;
};
type MemoryScope = "conversation" | "global";
let streams = 0;
const memoryLabels: Record<MemoryScope, string> = {
  conversation: "Conversation-only memory",
  global: "Global + conversation memory",
};

function measure(r: Data) {
  const { usage, output_ms: ms, first_ms: first } = r;
  const out = usage?.output_tokens;
  const cached = usage?.input_tokens_details?.cached_tokens;
  return [
    out && count(out) + " tok",
    out && ms > 50 && ((out * 1000) / ms).toFixed(1) + " tok/s",
    first > 0 && "first token " + count(first) + " ms",
    cached > 0 && count(cached) + " tok from cache",
    r.cut && "cut off at the length limit",
  ]
    .filter(Boolean)
    .join(" · ");
}

// This stays mounted while other screens are open, so an unsaved chat lasts
// until the window closes.
export function Conversations({
  active,
  side,
  bar,
  wanted,
  workers,
  peers,
  tick,
  go,
}: App & {
  active: boolean;
  side: HTMLElement | null;
  bar: HTMLElement | null;
  wanted?: string;
}) {
  const [picked, pick] = useState("");
  const [picking, open] = useState(false);
  const [chats, list] = useState<Data[]>([]);
  const [chat, choose] = useState<{
    id: string;
    saved: boolean;
    memoryScope: MemoryScope;
  }>({
    id: "",
    saved: true,
    memoryScope: "conversation",
  });
  const [turns, show] = useState<Turn[]>([]);
  const [tokens, use] = useState(0);
  const [busy, wait] = useState(false);
  const [problem, warn] = useState("");
  const end = useRef<HTMLDivElement>(null);
  const running = useRef("");
  const menu = useRef<HTMLDivElement>(null);

  const [opening, setOpening] = useState(false);
  const [draftKey, resetDraft] = useState(0);
  const [truncated, truncate] = useState(false);
  const syncing = peers.some((p) => !p.online || p.pending || p.behind);
  const models = new Map<string, typeof workers>();
  for (const worker of workers) {
    if (worker.chat_capable === false) continue;
    const aliases = [worker.id];
    for (const adapter of worker.card?.adapters ?? [])
      aliases.push(worker.id + ":" + adapter);
    for (const alias of aliases)
      models.set(alias, [...(models.get(alias) ?? []), worker]);
  }
  const names = [...models.keys()].sort();
  const serving = (name: string) =>
    models.get(name)!.filter((w) => w.online && w.state === "ready");
  const loadable = (name: string) =>
    models
      .get(name)!
      .some(
        (w) =>
          w.online &&
          w.wakeable &&
          ["stopped", "starting", "updating"].includes(w.state),
      );
  const ready = names.filter((name) => serving(name).length);
  const model =
    names.includes(picked) && (ready.includes(picked) || loadable(picked))
      ? picked
      : (ready[0] ?? names.find(loadable) ?? "");
  const current = chats.find((c) => c.id === chat.id);
  const title =
    current?.metadata?.label ?? (chat.saved ? "New chat" : "Private chat");

  useEffect(() => {
    if (wanted) pick(wanted);
  }, [wanted]);
  const load = () =>
    call("history")
      .then((rows: Data[]) =>
        list([...rows].sort((a, b) => b.created_at - a.created_at)),
      )
      .catch(() => {});
  useEffect(() => {
    if (active) load();
  }, [active, tick]);
  // A stream's tokens and result go to the turn that started it, and nowhere
  // else once that turn is no longer shown.
  const update = (stream: string, change: (turn: Turn) => Turn) =>
    show((rows) => rows.map((r) => (r.stream === stream ? change(r) : r)));
  useEffect(
    () =>
      window.mind.listen((stream, text) =>
        update(stream, (r) => ({ ...r, text: r.text + text })),
      ),
    [],
  );
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [turns, active]);
  useEffect(() => {
    if (!picking) return;
    menu.current?.querySelector<HTMLElement>("button:enabled")?.focus();
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (
        e instanceof MouseEvent &&
        (menu.current?.contains(e.target as Node) ||
          bar?.contains(e.target as Node))
      )
        return;
      open(false);
    };
    document.addEventListener("keydown", close);
    document.addEventListener("mousedown", close);
    return () => {
      document.removeEventListener("keydown", close);
      document.removeEventListener("mousedown", close);
    };
  }, [picking]);

  function begin(saved: boolean) {
    resetDraft((key) => key + 1);
    truncate(false);
    choose({ id: "", saved, memoryScope: "conversation" });
    show([]);
    use(0);
    warn("");
  }
  async function resume(conversation: Data) {
    const id = conversation.id;
    setOpening(true);
    begin(true);
    choose({
      id,
      saved: true,
      memoryScope:
        conversation.memory_scope === "conversation"
          ? "conversation"
          : "global",
    });
    try {
      const { data, has_more } = await call("items", { id });
      truncate(has_more);
      show(
        data
          .reverse()
          .filter((m: Data) => m.role === "user" || m.role === "assistant")
          .map((m: Data) => ({
            id: m.status === "incomplete" ? undefined : m.id,
            role: m.role,
            text:
              typeof m.content === "string"
                ? m.content
                : (m.content ?? []).map((c: Data) => c.text ?? "").join(""),
          })),
      );
    } catch (e) {
      begin(true);
      warn("This chat couldn’t be opened. " + reason(e));
    } finally {
      setOpening(false);
    }
  }
  async function branch(through: string) {
    setOpening(true);
    try {
      const child = await call("branch", {
        id: chat.id,
        through,
        label: "Branch · " + title.slice(0, 80),
      });
      await load();
      await resume(child);
    } catch (e) {
      warn("Couldn’t branch this chat. " + reason(e));
    } finally {
      setOpening(false);
    }
  }
  async function send(text: string) {
    const stream = String(++streams);
    running.current = stream;
    wait(true);
    warn("");
    let id = chat.id;
    try {
      if (chat.saved && !id) {
        id = (
          await call("conversation", {
            label: text.slice(0, 50),
            memory_scope: chat.memoryScope,
          })
        ).id;
        choose({ ...chat, id });
        load();
      }
      const input = chat.saved
        ? text
        : [
            ...turns
              .filter((t) => t.text && !t.error)
              .map((t) => ({ role: t.role, content: t.text })),
            { role: "user", content: text },
          ];
      show((rows) => [
        ...rows,
        { role: "user", text },
        { role: "assistant", text: "", model, stream },
      ]);
      const r = await call("chat", { model, id, input, stream });
      update(stream, (t) => ({
        ...t,
        id: r.item_id,
        meta: r.stopped
          ? "Stopped" + (chat.saved ? ". This exchange may not be saved" : "")
          : measure(r),
      }));
      if (r.usage) use(r.usage.total_tokens);
    } catch (e) {
      const text = reason(e);
      if (chat.saved && !id) warn("This chat couldn’t be saved: " + text);
      else update(stream, (t) => ({ ...t, error: text }));
    } finally {
      running.current = "";
      wait(false);
    }
  }

  return (
    <>
      {active &&
        side &&
        createPortal(
          <>
            <div className="stack" style={{ paddingBottom: 16 }}>
              <Button disabled={busy || opening} onClick={() => begin(true)}>
                New chat
              </Button>
              <Button
                variant="ghost"
                disabled={busy || opening}
                onClick={() => begin(false)}
              >
                New private chat
              </Button>
            </div>
            {chats.length > 0 && (
              <div className="caption muted" style={{ padding: "0 12px 4px" }}>
                Saved chats
              </div>
            )}
            {chats.map((c) => (
              <button
                key={c.id}
                className="item"
                aria-pressed={c.id === chat.id}
                disabled={busy || opening}
                onClick={() => c.id !== chat.id && resume(c)}
              >
                <span className="cut">{c.metadata?.label || c.id}</span>
              </button>
            ))}
          </>,
          side,
        )}
      {active &&
        bar &&
        createPortal(
          <ModelChip
            name={model || "No model ready"}
            ready={ready.includes(model)}
            open={picking}
            onClick={() => open(!picking)}
          />,
          bar,
        )}
      <div className="chat" hidden={!active}>
        {picking && active && (
          <div className="menu" role="menu" aria-label="Model" ref={menu}>
            {names.map((name) => {
              const up = serving(name);
              const state = models.get(name)![0].state;
              return (
                <button
                  key={name}
                  className="item"
                  role="menuitemradio"
                  aria-checked={name === model}
                  disabled={!up.length && !loadable(name)}
                  onClick={() => {
                    pick(name);
                    open(false);
                  }}
                >
                  <span
                    className={
                      "lt-dot lt-dot-" +
                      (up.length ? "ready" : (STATES[state]?.[1] ?? "idle"))
                    }
                  />
                  <span className="cut">{name}</span>
                  <span className="numeric push">
                    {up.length
                      ? `${sum(up, (w) => w.active)} of ${sum(up, (w) => w.capacity)} active`
                      : loadable(name)
                        ? state === "stopped"
                          ? "Loads on demand"
                          : "Loading"
                        : (STATES[state]?.[0] ?? state)}
                  </span>
                </button>
              );
            })}
            <button
              className="item"
              role="menuitem"
              onClick={() => go("Deploy")}
            >
              Deploy another model
            </button>
          </div>
        )}
        <header>
          <h1 className="heading cut">{title}</h1>
          <span className="muted">
            {chat.saved
              ? chat.id
                ? memoryLabels[chat.memoryScope] +
                  (syncing ? " · Peer sync pending" : "")
                : "Saved chat"
              : "Private · Memory off · Kept in this window only"}
          </span>
          {chat.saved && (
            <button className="link push" onClick={() => go("Memory")}>
              View memory
            </button>
          )}
        </header>
        <div className="turns">
          <div className="lane">
            {truncated && (
              <div className="muted">
                Showing messages from the latest 100 items. Earlier items remain
                saved.
              </div>
            )}
            {problem && (
              <div className="note" role="alert">
                {problem}
              </div>
            )}
            {!turns.length && !current && (
              <div className="stack" style={{ margin: "auto 0" }}>
                <div className="display">
                  {!model
                    ? "No model is ready"
                    : chat.saved
                      ? `Ask ${model} something`
                      : `Private chat with ${model}`}
                </div>
                <div className="prose muted" style={{ maxWidth: 520 }}>
                  {!model
                    ? "Deploy a model, or wait for one to finish starting."
                    : chat.saved
                      ? "Saved chats and their memories sync to paired peers."
                      : "Nothing you write here is saved, synced to other peers or added to memory."}
                </div>
                {chat.saved && !chat.id && (
                  <fieldset
                    className="chat-memory stack tight"
                    disabled={busy || opening}
                  >
                    <legend className="strong">Memory for this chat</legend>
                    {(["conversation", "global"] as const).map(
                      (memoryScope) => (
                        <label className="row" key={memoryScope}>
                          <input
                            type="radio"
                            name="chat-memory"
                            checked={chat.memoryScope === memoryScope}
                            onChange={() => choose({ ...chat, memoryScope })}
                          />
                          {memoryLabels[memoryScope]}
                        </label>
                      ),
                    )}
                  </fieldset>
                )}
                {!model && (
                  <div className="row" style={{ paddingTop: 8 }}>
                    <Button variant="primary" onClick={() => go("Deploy")}>
                      Deploy model
                    </Button>
                  </div>
                )}
              </div>
            )}
            {turns.map((t, i) => (
              <ChatMessage
                key={i}
                role={t.role}
                name={t.model || "Assistant"}
                meta={
                  chat.saved && chat.id && t.role === "assistant" && t.id ? (
                    <>
                      {t.meta && <span>{t.meta} · </span>}
                      <button
                        className="link"
                        disabled={opening || busy}
                        title="Copy the chat through this reply into a new saved chat"
                        onClick={() => branch(t.id!)}
                      >
                        Branch here
                      </button>
                    </>
                  ) : (
                    t.meta
                  )
                }
                streaming={
                  busy && t.role === "assistant" && i === turns.length - 1
                }
                markdown={t.role === "assistant" ? t.text : undefined}
              >
                {t.role !== "assistant" && t.text}
                {t.error && (
                  <div className="bad ui" role="alert">
                    The reply failed: {t.error}
                  </div>
                )}
              </ChatMessage>
            ))}
            <div ref={end} />
          </div>
        </div>
        <div className="lane ask">
          <Composer
            key={draftKey}
            placeholder={model ? "Message " + model : "No model is ready"}
            disabled={!model || opening}
            generating={busy}
            tokens={tokens ? count(tokens) + " tok in this chat" : undefined}
            onSend={send}
            onStop={() => call("cancel", { stream: running.current })}
          />
        </div>
      </div>
    </>
  );
}
