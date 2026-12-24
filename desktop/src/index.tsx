import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Boxes,
  Bot,
  BrainCircuit,
  House,
  MessagesSquare,
  Network,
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
  type View,
} from "./data";
import { Cluster } from "./cluster";
import { Intelligence } from "./intelligence";
import { Deploy } from "./deploy";
import { Disconnected } from "./disconnected";
import { Home } from "./home";
import { AudioStudio } from "./audio";
import { ImageStudio } from "./image";
import { Library } from "./library";
import { CardWorkspace } from "./card-workspace";
import { Memory } from "./memory";
import { Models } from "./models";
import { Conversations } from "./conversations";
import { Agents } from "./agents";
import { Settings } from "./settings";
import { Button, TitleBar, Working } from "./ui";
import "./latent.css";
import "./style.css";
import "./library.css";

const NAV: [View, typeof Network][] = [
  ["Home", House],
  ["Cluster", Network],
  ["Models", Boxes],
  ["Conversations", MessagesSquare],
  ["Agents", Bot],
  ["Memory", BrainCircuit],
  ["Settings", Settings2],
];
// The daemon usually answers within a couple of seconds of the app opening.
const GRACE = 4;
// Views that open a studio, which stays mounted once opened.
const STUDIO_VIEWS: View[] = ["Audio", "Image"];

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
  const [side, sideSlot] = useState<HTMLElement | null>(null);
  // A studio keeps what it made until the app closes, so it stays mounted
  // once opened.
  const [opened, open] = useState<ReadonlySet<View>>(new Set());
  const [bar, barSlot] = useState<HTMLElement | null>(null);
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
  const failed = workers.filter((w) => w.state === "failed").length;
  const up = link === "up" && status;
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
      <TitleBar slot={barSlot} />
      <div className="panes">
        <div className="side">
          <nav aria-label="Main">
            {NAV.map(([name, Icon]) => {
              const here =
                view === name ||
                (STUDIO_VIEWS.includes(view) && name === "Home") ||
                (view === "Intelligence" && name === "Cluster") ||
                ((view === "Deploy" || view === "Library" || view === "Card") &&
                  name === "Models");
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
                </button>
              );
            })}
          </nav>
          <div className="slot" ref={sideSlot} />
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
          {up && view === "Models" && <Models {...shared} />}
          {up && view === "Library" && (
            <Library
              key={visit}
              {...shared}
              family={preset.family}
              openDownloads={preset.downloads}
              add={preset.add}
            />
          )}
          {up && view === "Card" && preset.cardId && (
            <CardWorkspace
              key={visit}
              {...shared}
              cardId={preset.cardId}
              initialTab={preset.cardTab}
            />
          )}
          {up && view === "Deploy" && (
            <Deploy key={visit} {...shared} preset={preset} />
          )}
          {up && view === "Memory" && <Memory {...shared} />}
          {up && view === "Agents" && <Agents {...shared} />}
          {up && view === "Settings" && (
            <Settings {...shared} theme={theme} paint={dress} />
          )}
          {status && opened.has("Audio") && (
            <div hidden={!up || view !== "Audio"}>
              <AudioStudio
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
                go={go}
                active={!!up && view === "Image"}
                branch={view === "Image" ? preset.branch : undefined}
                visit={visit}
              />
            </div>
          )}
          {status && (
            <Conversations
              {...shared}
              active={!!up && view === "Conversations"}
              side={side}
              bar={bar}
              wanted={view === "Conversations" ? preset.worker?.id : undefined}
            />
          )}
        </main>
      </div>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
