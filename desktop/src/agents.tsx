import { useEffect, useState, type FormEvent } from "react";
import {
  Bot,
  CalendarClock,
  History,
  MessagesSquare,
  Plus,
  Settings2,
  Wrench,
} from "lucide-react";
import { call, called, reason, type App } from "./data";
import { Markdown } from "./markdown";
import { Button, Field, Working } from "./ui";
import "./agents.css";

type Agent = {
  id: string;
  owner: string;
  name: string;
  instructions: string;
  model: string;
  max_output_tokens: number;
  memory: "conversation" | "global" | "off";
  allow_routines: boolean;
  accept_agent_chats: boolean;
  contacts: string[];
  grants: Record<string, string[]>;
};
type Chat = { id: string; metadata: { label: string }; peer?: string };
type Message = {
  id: string;
  role: string;
  type: string;
  agent?: string;
  content?: { text?: string }[];
};
type Routine = {
  id: string;
  name: string;
  prompt: string;
  next_at: number;
  every_minutes: number;
  enabled: boolean;
  created_by: string;
};
type Run = {
  id: string;
  conversation: string;
  source: string;
  status: string;
  model: string;
  started_at: number;
  finished_at?: number;
  error?: string;
  events: { name: string; status: string; kind: string; time: number }[];
};
type Details = {
  agent: Agent;
  chats: Chat[];
  routines: Routine[];
  runs: Run[];
};
type Server = {
  id: string;
  owner: string;
  name: string;
  url: string;
  protocol: string;
};
type ServerTool = { name: string; description: string };
type Send = (action: string, fields?: object) => Promise<any>;

const request: Send = (action, fields = {}) =>
  call("agents", { action, ...fields });
const memoryModes = {
  conversation: "Conversation-only memory",
  global: "Agent-wide memory",
  off: "Memory off",
};
const sections = [
  ["Chat", MessagesSquare],
  ["Routines", CalendarClock],
  ["Tools", Wrench],
  ["Activity", History],
  ["Configuration", Settings2],
] as const;
type Section = (typeof sections)[number][0];
const sources: Record<string, string> = {
  chat: "Direct chat",
  agent_chat: "Agent conversation",
  routine_manual: "Manual routine run",
  scheduled: "Scheduled routine",
};
const timestamp = (time: number) => new Date(time).toLocaleString();
const toLocal = (time: number) =>
  new Date(time - new Date(time).getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);

export function Agents({ workers, peers, status }: App) {
  const [catalog, setCatalog] = useState<Agent[]>([]);
  const [selection, select] = useState("");
  const [error, setError] = useState("");
  const current = catalog.find(({ id }) => selection === id);
  const models = [
    ...new Set(
      workers
        .filter(
          (worker) =>
            (worker.state === "ready" || worker.wakeable) &&
            worker.chat_capable !== false,
        )
        .flatMap((worker) => [
          worker.id,
          ...(worker.card?.adapters ?? []).map(
            (id: string) => `${worker.id}:${id}`,
          ),
        ]),
    ),
  ].sort();
  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    // Each poll waits for the previous one, so a slow daemon isn't sent a backlog.
    const refresh = () =>
      request("list")
        .then((items) => {
          if (mounted) setCatalog(items);
        })
        .catch((error) => {
          if (mounted) setError(reason(error));
        })
        .finally(() => {
          if (mounted) timer = setTimeout(refresh, 2500);
        });
    refresh();
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, []);
  const remember = (agent: Agent) => {
    setCatalog((existing) => [
      ...existing.filter(({ id }) => id !== agent.id),
      agent,
    ]);
    select(agent.id);
  };
  return (
    <div className="page agents-page">
      <header className="row between">
        <h1 className="row">
          <Bot size={25} /> Agents
        </h1>
        <Button
          disabled={status.users?.length > 0 && !status.user}
          onClick={() => {
            select("new");
            setError("");
          }}
        >
          <Plus size={16} /> New agent
        </Button>
      </header>
      {error && (
        <p role="alert" className="bad">
          {error}
        </p>
      )}
      <div className="agents-grid">
        <nav className="agents-roster stack" aria-label="Agents list">
          {[...catalog]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((agent) => (
              <button
                className="item"
                aria-current={agent.id === selection ? "page" : undefined}
                key={agent.id}
                onClick={() => {
                  select(agent.id);
                  setError("");
                }}
              >
                <Bot size={16} />{" "}
                <span className="stack tight">
                  <strong>{agent.name}</strong>
                  <small className="muted">{agent.model}</small>
                </span>
              </button>
            ))}
          {catalog.length === 0 && (
            <p className="muted">Your agents will appear here.</p>
          )}
        </nav>
        {selection === "new" ? (
          <section className="agents-panel stack wide">
            <h2>Create agent</h2>
            <Configuration
              modelNames={models}
              catalog={catalog}
              peers={peers}
              local={status.id}
              save={async (fields) => remember(await request("save", fields))}
            />
          </section>
        ) : current ? (
          <Workspace
            key={current.id}
            agent={current}
            catalog={catalog}
            modelNames={models}
            peers={peers}
            local={status.id}
            save={remember}
          />
        ) : (
          <section className="agents-panel stack wide agents-empty">
            <Bot size={34} />
            <h2>
              {catalog.length ? "Select an agent" : "Create your first agent"}
            </h2>
            {!catalog.length && (
              <p className="muted">
                Give an agent instructions, a model, and a memory scope.
              </p>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

function Workspace({
  agent,
  catalog,
  modelNames,
  peers,
  local,
  save,
}: {
  agent: Agent;
  catalog: Agent[];
  modelNames: string[];
  peers: App["peers"];
  local: string;
  save: (agent: Agent) => void;
}) {
  const [section, select] = useState<Section>("Chat");
  const [details, update] = useState<Details>();
  const [chat, pickChat] = useState("");
  const [error, warn] = useState("");
  const send: Send = (action, data = {}) =>
    request(action, { ...data, agent: agent.id });
  const refresh = () => send("details").then(update);
  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = () =>
      request("details", { agent: agent.id })
        .then((result) => {
          if (mounted) update(result);
        })
        .catch((error) => {
          if (mounted) warn(reason(error));
        })
        .finally(() => {
          if (mounted) timer = setTimeout(poll, 1800);
        });
    poll();
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [agent.id]);
  const operate: Send = async (action, fields = {}) => {
    warn("");
    try {
      const result = await send(action, fields);
      await refresh();
      return result;
    } catch (error) {
      warn(reason(error));
      throw error;
    }
  };
  const agentName = (id: string) =>
    catalog.find((item) => item.id === id)?.name ?? id;
  const openChat = (id: string) => {
    pickChat(id);
    select("Chat");
  };
  return (
    <section className="agents-panel stack wide" aria-label={agent.name}>
      <header className="stack tight">
        <h2>{agent.name}</h2>
        <div className="row muted">
          <span>{agent.model}</span>
          <span aria-hidden="true">·</span>
          <span>{memoryModes[agent.memory]}</span>
        </div>
      </header>
      <nav className="agents-tabs row" aria-label="Agent workspace">
        {sections.map(([name, Icon]) => (
          <button
            key={name}
            className="item"
            aria-current={section === name ? "page" : undefined}
            onClick={() => {
              select(name);
              warn("");
            }}
          >
            <Icon size={15} />
            {name}
          </button>
        ))}
      </nav>
      {error && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
      {!details ? (
        <Working>Loading agent</Working>
      ) : (
        <>
          {section === "Chat" && (
            <AgentChat
              agent={agent}
              catalog={catalog}
              chats={details.chats}
              chat={chat}
              choose={pickChat}
              send={operate}
              agentName={agentName}
            />
          )}
          {section === "Routines" && (
            <Routines
              rows={details.routines}
              send={operate}
              openChat={openChat}
            />
          )}
          {section === "Activity" && (
            <Activity runs={details.runs} openChat={openChat} />
          )}
          {section === "Configuration" && (
            <Configuration
              agent={agent}
              modelNames={modelNames}
              catalog={catalog}
              peers={peers}
              local={local}
              save={async (fields) => save(await operate("save", fields))}
            />
          )}
          {section === "Tools" && (
            <Tools
              agent={agent}
              save={async (fields) =>
                save(await operate("save", { ...agent, ...fields }))
              }
            />
          )}
        </>
      )}
    </section>
  );
}

function Configuration({
  agent,
  modelNames,
  catalog,
  peers,
  local,
  save,
}: {
  agent?: Agent;
  modelNames: string[];
  catalog: Agent[];
  peers: App["peers"];
  local: string;
  save: (data: object) => Promise<void>;
}) {
  const [name, setName] = useState(agent?.name ?? "");
  const [model, setModel] = useState(agent?.model ?? modelNames[0] ?? "");
  const [tokens, setTokens] = useState(agent?.max_output_tokens ?? 2048);
  const [instructions, setInstructions] = useState(agent?.instructions ?? "");
  const [owner, setOwner] = useState(agent?.owner ?? local);
  const [memory, setMemory] = useState<Agent["memory"]>(
    agent?.memory ?? "conversation",
  );
  const [routines, setRoutines] = useState(agent?.allow_routines ?? false);
  const [inbound, setInbound] = useState(agent?.accept_agent_chats ?? false);
  const [contacts, setContacts] = useState(agent?.contacts ?? []);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, warn] = useState("");
  const onSave = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    warn("");
    setNotice("");
    try {
      await save({
        name: name.trim(),
        model: model.trim(),
        max_output_tokens: tokens,
        instructions,
        owner,
        memory,
        allow_routines: routines,
        accept_agent_chats: inbound,
        contacts,
        grants: agent?.grants ?? {},
      });
      setNotice("Configuration saved.");
    } catch (error) {
      warn(reason(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack wide" onSubmit={onSave}>
      <div className="agents-fields">
        <Field label="Agent name">
          <input
            className="in"
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </Field>
        <Field label="Model or alias">
          <input
            className="in"
            list="agent-models"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            required
          />
          <datalist id="agent-models">
            {modelNames.map((id) => (
              <option key={id} value={id} />
            ))}
          </datalist>
        </Field>
        <Field label="Reply token limit">
          <input
            className="in"
            type="number"
            min={16}
            max={8192}
            value={tokens}
            onChange={(e) => setTokens(Number(e.target.value))}
            required
          />
        </Field>
        <Field label="Memory">
          <select
            className="in"
            value={memory}
            onChange={(e) => setMemory(e.target.value as Agent["memory"])}
          >
            {Object.entries(memoryModes).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Owning daemon">
          <select
            className="in"
            value={owner}
            onChange={(e) => setOwner(e.target.value)}
            disabled={!!agent}
          >
            {peers
              .filter((peer) => peer.online || peer.id === owner)
              .map((peer) => (
                <option key={peer.id} value={peer.id}>
                  {called(peer.id) + (peer.local ? ", this machine" : "")}
                </option>
              ))}
          </select>
        </Field>
      </div>
      <Field label="Instructions">
        <textarea
          className="in"
          rows={5}
          maxLength={16000}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
        />
      </Field>
      <fieldset className="agents-permissions stack">
        <legend>Automation permissions</legend>
        <label>
          <input
            type="checkbox"
            checked={routines}
            onChange={(e) => setRoutines(e.target.checked)}
          />{" "}
          Create its own routines
        </label>
        <label>
          <input
            type="checkbox"
            checked={inbound}
            onChange={(e) => setInbound(e.target.checked)}
          />{" "}
          Accept chats from agents that have this agent as a contact
        </label>
      </fieldset>
      {!!catalog.filter((peer) => peer.id !== agent?.id).length && (
        <fieldset className="agents-permissions stack">
          <legend>Agent contacts</legend>
          {catalog
            .filter((peer) => peer.id !== agent?.id)
            .map((peer) => (
              <label key={peer.id}>
                <input
                  type="checkbox"
                  checked={contacts.includes(peer.id)}
                  onChange={(e) =>
                    setContacts(
                      e.target.checked
                        ? [...contacts, peer.id]
                        : contacts.filter((id) => id !== peer.id),
                    )
                  }
                />{" "}
                {peer.name}
              </label>
            ))}
        </fieldset>
      )}
      {error && !agent && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <Button
          type="submit"
          disabled={busy || !name.trim() || !model.trim() || !owner}
        >
          {agent ? "Save configuration" : "Create agent"}
        </Button>
        <span role="status">{notice}</span>
      </div>
    </form>
  );
}

function AgentChat({
  agent,
  catalog,
  chats,
  chat,
  choose,
  send,
  agentName,
}: {
  agent: Agent;
  catalog: Agent[];
  chats: Chat[];
  chat: string;
  choose: (id: string) => void;
  send: Send;
  agentName: (id: string) => string;
}) {
  const [items, update] = useState<Message[]>([]);
  const [prompt, setPrompt] = useState("");
  const [target, setTarget] = useState("");
  const [pending, setPending] = useState(false);
  const [error, warn] = useState("");
  const current = chats.find((item) => item.id === chat);
  const contacts = catalog.filter(
    (item) => agent.contacts.includes(item.id) && item.accept_agent_chats,
  );
  useEffect(() => {
    let mounted = true;
    update([]);
    warn("");
    if (!chat) return;
    let timer: ReturnType<typeof setTimeout>;
    const poll = () =>
      request("chat-items", { agent: agent.id, conversation: chat })
        .then((rows) => {
          if (mounted) update(rows);
        })
        .catch((error) => {
          if (mounted) warn(reason(error));
        })
        .finally(() => {
          if (mounted) timer = setTimeout(poll, 1400);
        });
    poll();
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [agent.id, chat]);
  const newChat = async () => {
    setTarget("");
    try {
      choose((await send("chat-new", { name: `Chat ${chats.length + 1}` })).id);
    } catch {}
  };
  const post = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    try {
      let id = chat;
      if (target) {
        id = (await send("pair-send", { target, prompt })).conversation;
        setTarget("");
      } else {
        if (!id) {
          id = (await send("chat-new", { name: prompt.trim().slice(0, 72) }))
            .id;
          choose(id);
        }
        await send("chat-send", { conversation: id, prompt });
      }
      choose(id);
      update(
        await request("chat-items", { agent: agent.id, conversation: id }),
      );
      setPrompt("");
    } catch {
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="stack wide">
      <div className="row">
        <Field label="Conversation">
          <select
            className="in"
            value={chat}
            onChange={(e) => {
              choose(e.target.value);
              setTarget("");
            }}
            disabled={pending}
          >
            <option value="">New conversation</option>
            {[...chats].reverse().map((row) => (
              <option key={row.id} value={row.id}>
                {row.metadata.label}
              </option>
            ))}
          </select>
        </Field>
        <Button size="sm" onClick={newChat} disabled={pending}>
          New agent chat
        </Button>
      </div>
      {contacts.length > 0 && (
        <Field label="Start an agent-to-agent chat">
          <select
            className="in"
            value={target}
            disabled={pending}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">Chat directly</option>
            {contacts.map((peer) => (
              <option key={peer.id} value={peer.id}>
                {peer.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {error && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
      {current?.peer && (
        <p className="muted">One-on-one with {agentName(current.peer)}</p>
      )}
      <div
        className="agent-messages stack wide"
        aria-label="Chat transcript"
        aria-live="polite"
      >
        {items
          .filter((item) => item.type === "message")
          .map((item) => {
            const text =
              item.content?.map((part) => part.text ?? "").join("") ?? "";
            // Only the person's own messages are plain text. Agents write Markdown.
            const typed =
              item.role !== "assistant" && !item.agent && !current?.peer;
            return (
              <article key={item.id} className="stack tight agent-message">
                <strong>
                  {item.agent
                    ? agentName(item.agent)
                    : item.role === "assistant"
                      ? agent.name
                      : current?.peer
                        ? agentName(current.peer)
                        : "You"}
                </strong>
                {typed ? <div>{text}</div> : <Markdown text={text} />}
              </article>
            );
          })}
        {pending && <Working>Waiting for {agent.name}</Working>}
      </div>
      <form className="stack" onSubmit={post}>
        <Field
          label={
            target
              ? `Instructions for chatting with ${agentName(target)}`
              : "Message to agent"
          }
        >
          <textarea
            className="in"
            rows={3}
            maxLength={target ? 14000 : 16000}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            disabled={pending}
            required
          />
        </Field>
        <div className="row">
          <Button type="submit" disabled={pending || !prompt.trim()}>
            {target ? "Start agent chat" : "Send message"}
          </Button>
        </div>
      </form>
    </div>
  );
}

function Routines({
  rows,
  send,
  openChat,
}: {
  rows: Routine[];
  send: Send;
  openChat: (id: string) => void;
}) {
  const [editing, edit] = useState<Routine>();
  const [open, show] = useState(false);
  const [busy, setBusy] = useState("");
  const change = async (row: Routine, action: string, fields: object = {}) => {
    setBusy(row.id);
    try {
      const result = await send(action, { routine: row.id, ...fields });
      if (result.conversation) openChat(result.conversation);
    } catch {
    } finally {
      setBusy("");
    }
  };
  return (
    <section className="stack wide">
      <header className="row between">
        <h3>Scheduled routines</h3>
        <Button
          size="sm"
          onClick={() => {
            edit(undefined);
            show(true);
          }}
        >
          New routine
        </Button>
      </header>
      {open && (
        <RoutineForm
          key={editing?.id ?? "new"}
          row={editing}
          close={() => show(false)}
          send={send}
        />
      )}
      {!rows.length && !open && (
        <p className="muted">This agent has no routines.</p>
      )}
      {rows.map((row) => (
        <article className="agents-card stack" key={row.id}>
          <header className="row between">
            <strong>{row.name}</strong>
            <span className="muted">
              {row.enabled ? "Scheduled" : "Inactive"}
            </span>
          </header>
          <span className="muted">
            {row.created_by === "agent" ? "Created by agent" : "Created by you"}{" "}
            ·{" "}
            {row.every_minutes ? `Every ${row.every_minutes} min` : "Runs once"}
          </span>
          {row.enabled && <span>Next run {timestamp(row.next_at)}</span>}
          <p className="wrap">{row.prompt}</p>
          <div className="row">
            <Button
              size="sm"
              disabled={!!busy}
              onClick={() => change(row, "routine-run")}
            >
              {busy === row.id ? "Working…" : "Run now"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!!busy}
              onClick={() => {
                edit(row);
                show(true);
              }}
            >
              Edit
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!!busy}
              onClick={() =>
                change(row, "routine-toggle", { enabled: !row.enabled })
              }
            >
              {row.enabled ? "Pause" : "Resume"}
            </Button>
          </div>
        </article>
      ))}
    </section>
  );
}

function RoutineForm({
  row,
  close,
  send,
}: {
  row?: Routine;
  close: () => void;
  send: Send;
}) {
  const [name, setName] = useState(row?.name ?? "");
  const [prompt, setPrompt] = useState(row?.prompt ?? "");
  const [start, setStart] = useState(
    toLocal(Math.max(row?.next_at ?? 0, Date.now() + 60000)),
  );
  const [every, setEvery] = useState(row?.every_minutes ?? 0);
  const [busy, setBusy] = useState(false);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await send("routine-save", {
        routine: row?.id,
        name,
        prompt,
        start_at: new Date(start).getTime(),
        every_minutes: every,
        enabled: row?.enabled ?? true,
      });
      close();
    } catch {
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="agents-card stack wide" onSubmit={save}>
      <Field label="Routine name">
        <input
          className="in"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={120}
          required
        />
      </Field>
      <Field label="Task instructions">
        <textarea
          className="in"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={3}
          maxLength={16000}
          required
        />
      </Field>
      <div className="agents-fields">
        <Field label="First run in local time">
          <input
            className="in"
            type="datetime-local"
            value={start}
            onChange={(e) => setStart(e.target.value)}
            required
          />
        </Field>
        <Field label="Repeat every (minutes, 0 for once)">
          <input
            className="in"
            type="number"
            min={0}
            max={525600}
            value={every}
            onChange={(e) => setEvery(Number(e.target.value))}
            required
          />
        </Field>
      </div>
      <div className="row">
        <Button type="submit" disabled={busy}>
          Save routine
        </Button>
        <Button type="button" variant="ghost" onClick={close}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function Tools({
  agent,
  save,
}: {
  agent: Agent;
  save: (data: object) => Promise<void>;
}) {
  const [servers, setServers] = useState<Server[]>([]);
  const [server, select] = useState("");
  const [tools, setTools] = useState<ServerTool[]>([]);
  const [grants, setGrants] = useState(agent.grants);
  const [add, setAdd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, warn] = useState("");
  const [notice, setNotice] = useState("");
  const refresh = async () =>
    setServers(
      (await request("server-list")).filter(
        (row: Server) => row.owner === agent.owner,
      ),
    );
  useEffect(() => {
    refresh().catch((error) => warn(reason(error)));
  }, [agent.owner]);
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    warn("");
    setNotice("");
    try {
      await fn();
    } catch (error) {
      warn(reason(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="stack wide">
      <header className="row between">
        <h3>MCP servers</h3>
        <Button size="sm" onClick={() => setAdd(!add)}>
          Add server
        </Button>
      </header>
      <p className="muted">
        Grant tools individually. Approved tools can run during chats and
        scheduled routines.
      </p>
      {error && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
      {add && (
        <ServerForm
          busy={busy}
          submit={(data) =>
            act(async () => {
              const row = await request("server-save", {
                ...data,
                owner: agent.owner,
              });
              await refresh();
              select(row.id);
              setTools([]);
              setAdd(false);
            })
          }
        />
      )}
      <Field label="MCP server">
        <select
          className="in"
          value={server}
          onChange={(e) => {
            select(e.target.value);
            setTools([]);
            warn("");
          }}
        >
          <option value="">Select a server</option>
          {servers.map((row) => (
            <option key={row.id} value={row.id}>
              {row.name}
            </option>
          ))}
        </select>
      </Field>
      {server && (
        <>
          <code className="muted wrap">
            {servers.find((row) => row.id === server)?.url}
          </code>
          <div className="row">
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                act(async () =>
                  setTools(await request("server-tools", { server })),
                )
              }
            >
              Discover tools
            </Button>
          </div>
          <fieldset className="agents-permissions stack">
            <legend>Allowed tools</legend>
            {Array.from(
              new Set([
                ...tools.map((tool) => tool.name),
                ...(grants[server] ?? []),
              ]),
            )
              .sort()
              .map((name) => (
                <label key={name}>
                  <input
                    type="checkbox"
                    checked={grants[server]?.includes(name) ?? false}
                    onChange={(e) =>
                      setGrants({
                        ...grants,
                        [server]: e.target.checked
                          ? [...(grants[server] ?? []), name]
                          : (grants[server] ?? []).filter(
                              (tool) => tool !== name,
                            ),
                      })
                    }
                  />
                  <strong> {name}</strong>
                  <span className="muted">
                    {" "}
                    {tools.find((tool) => tool.name === name)?.description}
                  </span>
                </label>
              ))}
            {!tools.length && !grants[server]?.length && (
              <p className="muted">Discover tools to grant access.</p>
            )}
          </fieldset>
          <div className="row">
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await save({
                    grants: Object.fromEntries(
                      Object.entries(grants).filter(
                        ([id, names]) =>
                          names.length && servers.some((row) => row.id === id),
                      ),
                    ),
                  });
                  setNotice("Tool permissions saved.");
                })
              }
            >
              Save tool permissions
            </Button>
            <span role="status">{notice}</span>
          </div>
        </>
      )}
    </section>
  );
}

function ServerForm({
  busy,
  submit,
}: {
  busy: boolean;
  submit: (data: object) => void;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [protocol, setProtocol] = useState("2026-07-28");
  return (
    <form
      className="agents-card stack wide"
      onSubmit={(e) => {
        e.preventDefault();
        submit({ name, url, token, protocol });
      }}
    >
      <div className="agents-fields">
        <Field label="Server name">
          <input
            className="in"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </Field>
        <Field label="Streamable HTTP endpoint">
          <input
            className="in"
            type="url"
            placeholder="https://example.com/mcp"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            required
          />
        </Field>
        <Field label="Protocol version">
          <select
            className="in"
            value={protocol}
            onChange={(e) => setProtocol(e.target.value)}
          >
            <option>2026-07-28</option>
            <option>2025-11-25</option>
          </select>
        </Field>
        <Field label="Bearer token (optional)">
          <input
            className="in"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </Field>
      </div>
      <div className="row">
        <Button type="submit" size="sm" disabled={busy}>
          Save MCP server
        </Button>
      </div>
    </form>
  );
}

function Activity({
  runs,
  openChat,
}: {
  runs: Run[];
  openChat: (id: string) => void;
}) {
  return (
    <section className="stack wide">
      <h3>Execution history</h3>
      {!runs.length && (
        <p className="muted">
          Chat replies, routine runs, and tool calls will appear here.
        </p>
      )}
      {runs.map((run) => (
        <article className="agents-card stack" key={run.id}>
          <header className="row between">
            <strong>{sources[run.source] ?? run.source}</strong>
            <span className={run.status === "failed" ? "bad" : "muted"}>
              {run.status}
            </span>
          </header>
          <span className="muted">
            {timestamp(run.started_at)} · {run.model}
            {run.finished_at
              ? ` · ${Math.max(0, run.finished_at - run.started_at) / 1000}s`
              : ""}
          </span>
          {run.error && <p className="bad wrap">{run.error}</p>}
          {run.events.length > 0 && (
            <details>
              <summary>Execution log</summary>
              <ul>
                {run.events.map((event, index) => (
                  <li key={index}>
                    {event.name} ·{" "}
                    {event.kind === "mcp_discovery" ? "discovery" : "tool call"}{" "}
                    · {event.status}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <div className="row">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => openChat(run.conversation)}
            >
              Open conversation
            </Button>
          </div>
        </article>
      ))}
    </section>
  );
}
