import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Boxes,
  Bot,
  BrainCircuit,
  House,
  MessagesSquare,
  Network,
  Plug,
  Settings2,
} from "lucide-react";
import {
  call,
  peersOf,
  poll,
  reason,
  type App as Shared,
  type Data,
  type Preset,
  type User,
  type View,
} from "./data";
import { Cluster } from "./cluster";
import { Connect } from "./connect";
import { Intelligence } from "./intelligence";
import { Deploy } from "./deploy";
import { Disconnected } from "./disconnected";
import { Home } from "./home";
import { AudioStudio } from "./audio";
import { ImageStudio } from "./image";
import { ModelPage } from "./card-workspace";
import { Memory } from "./memory";
import { Models } from "./models";
import { ChatStudio } from "./chat";
import { Agents } from "./agents";
import { Handover, Settings } from "./settings";
import { Button, TitleBar, Working } from "./ui";
import "./latent.css";
import "./style.css";
import "./library.css";
import "./models.css";

const NAV: [View, typeof Network][] = [
  ["Home", House],
  ["Cluster", Network],
  ["Models", Boxes],
  ["Chat", MessagesSquare],
  ["Agents", Bot],
  ["Memory", BrainCircuit],
  ["Connect", Plug],
  ["Settings", Settings2],
];
// The daemon usually answers within a couple of seconds of the app opening.
const GRACE = 4;
// Views that open a studio, which stays mounted once opened.
const STUDIO_VIEWS: View[] = ["Audio", "Image", "Chat"];

function App() {
  const [view, show] = useState<View>("Home");
  const [preset, fill] = useState<Preset>({});
  const [visit, count] = useState(0);
  const [status, set] = useState<Data>();
  const [link, join] = useState<"waiting" | "up" | "down">("waiting");
  const [error, warn] = useState("");
  const [tick, refresh] = useState(0);
  const [theme, dress] = useState(
    localStorage.getItem("theme") === "dark" ? "dark" : "light",
  );
  // A studio keeps what it made until the app closes, so it stays mounted
  // once opened.
  const [opened, open] = useState<ReadonlySet<View>>(new Set());
  const missed = useRef(0);
  const known = useRef(false);

  const update = () =>
    call("status")
      .then((s) => {
        missed.current = 0;
        known.current = true;
        set(s);
        join("up");
      })
      .catch(() => {
        missed.current++;
        if (missed.current >= (known.current ? 2 : GRACE)) join("down");
      });
  useEffect(() => poll(update, 2000), []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("theme", theme);
  }, [theme]);

  const go = (next: View, with_: Preset = {}) => {
    if (STUDIO_VIEWS.includes(next) && !opened.has(next))
      open((was) => new Set(was).add(next));
    show(next);
    fill(with_);
    count((n) => n + 1);
    warn("");
  };
  async function run(method: string, data?: Data) {
    warn("");
    try {
      const result = await call(method, data);
      refresh((n) => n + 1);
      await update();
      return result;
    } catch (e) {
      warn(reason(e));
      return null;
    }
  }

  const peers = status ? peersOf(status) : [];
  const online = peers.filter((p) => p.online);
  const workers = online.flatMap((p) => p.workers);
  // Every part of a split model fails when one does.
  const failed = new Set(
    workers
      .filter((w) => w.state === "failed")
      .map((w) => w.group_id ?? w.node + "/" + w.id),
  ).size;
  const outdated = online.some(
    (p) => p.engine?.update && p.engine.job?.state !== "installing",
  );
  const up = link === "up" && status;

  // Who this desktop belongs to. Until there are users, no one in particular.
  const users: User[] = status?.users ?? [];
  const user: string = status?.user ?? "";
  // Another user's chats and results leave the window with them.
  const last = useRef("");
  const [seat, turn] = useState(0);
  useEffect(() => {
    if (last.current && last.current !== user) turn((n) => n + 1);
    last.current = user;
  }, [user]);
  // This desktop's key, when it has chats of its own that a user's would hide.
  const [moving, move] = useState<{ key: Data; user: User }>();
  const assign = (account: string) =>
    run("users", { action: "assign", key: status!.application, account });
  async function become(account: string) {
    const next = users.find((u) => u.id === account);
    if (!next) return;
    if (!user) {
      const keys: Data[] = await call("applications").catch(() => []);
      const key = keys.find((k) => k.id === status!.application);
      if (key?.own_chats) return move({ key, user: next });
    }
    await assign(account);
  }
  const shared: Shared = {
    run,
    go,
    status: status ?? {},
    peers,
    online,
    workers,
    tick,
  };
  return (
    <div className="window">
      <TitleBar />
      <div className="panes">
        <div className="side">
          <nav aria-label="Main">
            {NAV.map(([name, Icon]) => {
              const here =
                view === name ||
                ((view === "Audio" || view === "Image") && name === "Home") ||
                (view === "Intelligence" && name === "Cluster") ||
                ((view === "Deploy" || view === "Card") && name === "Models");
              return (
                <button
                  key={name}
                  className="item"
                  aria-label={name}
                  aria-current={here ? "page" : undefined}
                  onClick={() => go(name)}
                >
                  <Icon size={16} strokeWidth={1.75} />
                  {name}
                  {name === "Models" && up && failed > 0 && (
                    <span className="label bad push">{failed} failed</span>
                  )}
                  {name === "Cluster" && up && outdated && (
                    <span className="label muted push">SGLang update</span>
                  )}
                </button>
              );
            })}
          </nav>
          <div className="slot" />
          <div className="foot" role="status">
            <div className="state">
              <span
                className={
                  "lt-dot lt-dot-" +
                  { up: "ready", waiting: "loading", down: "error" }[link]
                }
              />
              {
                {
                  up: "Daemon connected",
                  waiting: "Connecting",
                  down: "Daemon not connected",
                }[link]
              }
            </div>
            {users.length > 0 && (
              <select
                className="in"
                aria-label="Current user"
                value={user}
                onChange={(e) => become(e.target.value)}
              >
                {!user && <option value="">Choose a user</option>}
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            )}
            {status && (
              <div className="numeric muted">
                127.0.0.1:{status.options.port}
              </div>
            )}
          </div>
        </div>
        <main className="main">
          {error && up && (
            <div className="alert" role="alert">
              <span className="wrap">{error}</span>
              <Button variant="ghost" size="sm" onClick={() => warn("")}>
                Dismiss
              </Button>
            </div>
          )}
          {up && users.length > 0 && !user && (
            <div className="alert calm" role="status">
              <span>
                Choose who uses this desktop, to see their chats, memory and
                agents.
              </span>
              <div className="row">
                {users.slice(0, 4).map((u) => (
                  <Button key={u.id} size="sm" onClick={() => become(u.id)}>
                    {u.name}
                  </Button>
                ))}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => go("Settings")}
                >
                  Someone else
                </Button>
              </div>
            </div>
          )}
          <div hidden={view !== "Home"}>
            <Home go={go} workers={workers} />
          </div>
          {view !== "Home" && link === "waiting" && (
            <div className="page">
              <div className="start">
                <Working>Connecting to the daemon</Working>
              </div>
            </div>
          )}
          {view !== "Home" && link === "down" && (
            <Disconnected onStarted={update} />
          )}
          {up && view === "Cluster" && <Cluster {...shared} />}
          {up && view === "Intelligence" && <Intelligence {...shared} />}
          {up && view === "Models" && (
            <Models key={visit} {...shared} preset={preset} />
          )}
          {up && view === "Card" && (
            <ModelPage key={visit} {...shared} preset={preset} />
          )}
          {up && view === "Deploy" && (
            <Deploy key={visit} {...shared} preset={preset} />
          )}
          {up && view === "Memory" && <Memory key={user} {...shared} />}
          {up && view === "Agents" && <Agents key={user} {...shared} />}
          {up && view === "Connect" && <Connect {...shared} />}
          {up && view === "Settings" && (
            <Settings {...shared} theme={theme} paint={dress} />
          )}
          {status && opened.has("Audio") && (
            <div hidden={!up || view !== "Audio"}>
              <AudioStudio
                key={seat}
                go={go}
                active={!!up && view === "Audio"}
                branch={view === "Audio" ? preset.branch : undefined}
                visit={visit}
              />
            </div>
          )}
          {status && opened.has("Image") && (
            <div className="studio-mount" hidden={!up || view !== "Image"}>
              <ImageStudio
                key={seat}
                go={go}
                active={!!up && view === "Image"}
                branch={view === "Image" ? preset.branch : undefined}
                visit={visit}
              />
            </div>
          )}
          {status && opened.has("Chat") && (
            <div className="chat-mount" hidden={!up || view !== "Chat"}>
              <ChatStudio
                key={seat}
                {...shared}
                active={!!up && view === "Chat"}
                branch={view === "Chat" ? preset.branch : undefined}
                wanted={view === "Chat" ? preset.worker?.id : undefined}
                visit={visit}
              />
            </div>
          )}
          {moving && (
            <Handover
              here
              app={moving.key}
              name="this desktop"
              user={moving.user}
              onClose={() => move(undefined)}
              onConfirm={async () => {
                await assign(moving.user.id);
                move(undefined);
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
