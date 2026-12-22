import { useState, type CSSProperties } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Network,
  Server,
} from "lucide-react";
import type { App } from "./data";
import {
  FAN,
  STUDIOS,
  branchKey,
  drives,
  type Branch,
  type Studio,
} from "./studios";
import "./studio.css";
import "./home.css";

const center = 262;
// Radii of the studio ring and the branch ring. The branch ring is wide enough
// for a caption at 3 and 9 o'clock, where its width is horizontal.
const RING = [78, 148];
const FANRING = [158, 252];
// Studios share the inner ring equally, with Chat centered at the top.
const STEP = 360 / STUDIOS.length;
const START = -90 - STEP / 2;
const sectors = STUDIOS.map((studio, i) => ({
  studio,
  start: START + i * STEP,
  end: START + (i + 1) * STEP,
}));

function point(radius: number, degrees: number) {
  const radians = (degrees * Math.PI) / 180;
  return [
    Math.cos(radians) * radius + center,
    Math.sin(radians) * radius + center,
  ];
}

function wedge(inner: number, outer: number, start: number, end: number) {
  return [
    "M",
    point(outer, start),
    "A",
    outer,
    outer,
    0,
    0,
    1,
    point(outer, end),
    "L",
    point(inner, end),
    "A",
    inner,
    inner,
    0,
    0,
    0,
    point(inner, start),
    "Z",
  ].join(" ");
}

const accent = (studio: Studio): CSSProperties =>
  ({ "--map-accent": `var(--map-${studio.medium})` }) as CSSProperties;
const planned = (studio: Studio) => !studio.branches.some((b) => b.view);

function Flow({ branch }: { branch: Branch }) {
  return (
    <>
      {branch.input} <span className="home-arrow">→</span> {branch.output}
    </>
  );
}

export function Home({ go, workers }: Pick<App, "go" | "workers">) {
  const [studioId, setStudio] = useState("");
  const [branchId, setBranch] = useState("");
  const ready = workers.filter((w) => w.state === "ready");
  const isReady = (branch: Branch) => ready.some((w) => drives(branch, w));

  function openStudio(studio: Studio) {
    setStudio(studioId === studio.id ? "" : studio.id);
    setBranch("");
  }

  function openBranch(studio: Studio, branch: Branch) {
    if (branch.view) {
      go(branch.view, { branch: branch.id });
      return;
    }
    const key = branchKey(studio, branch);
    setStudio(studio.id);
    setBranch(branchId === key ? "" : key);
  }

  const open = sectors.find((s) => s.studio.id === studioId);
  return (
    <div className="page home">
      <header className="home-header">
        <h1>Studios</h1>
        <p className="prose muted">
          Each studio works with the models your cluster serves. Pick one to see
          what it takes in and what it makes.
        </p>
      </header>
      <div className="home-layout">
        <div className="home-diagram">
          <svg viewBox="0 0 524 524" aria-hidden="true">
            {[71, 153, 258].map((r) => (
              <circle
                className="home-guide"
                cx={center}
                cy={center}
                r={r}
                key={r}
              />
            ))}
            <g className="home-hub" onClick={() => go("Cluster")}>
              <circle cx={center} cy={center} r="61" />
              <Server
                x={center - 13}
                y={center - 32}
                width={26}
                height={26}
                strokeWidth={1.55}
              />
              <text x={center} y={center + 18} textAnchor="middle">
                SGLang
              </text>
            </g>
            {sectors.map(({ studio, start, end }) => {
              const Icon = studio.icon;
              const [x, y] = point((RING[0] + RING[1]) / 2, (start + end) / 2);
              return (
                <g
                  key={studio.id}
                  className="home-sector home-sector-studio"
                  style={accent(studio)}
                  data-selected={studio.id === studioId}
                  data-planned={planned(studio)}
                  data-sector={studio.id}
                  onClick={() => openStudio(studio)}
                >
                  <path d={wedge(RING[0], RING[1], start + 1.25, end - 1.25)} />
                  <g transform={`translate(${x} ${y})`}>
                    <Icon
                      x={-9}
                      y={-21}
                      width={18}
                      height={18}
                      strokeWidth={1.65}
                    />
                    <text y={11} textAnchor="middle">
                      {studio.label}
                    </text>
                  </g>
                </g>
              );
            })}
            {open && (
              <g key={open.studio.id} style={accent(open.studio)}>
                {open.studio.branches.map((branch, i, all) => {
                  const first =
                    (open.start + open.end) / 2 - (all.length * FAN) / 2;
                  const from = first + i * FAN;
                  const [x, y] = point(
                    (FANRING[0] + FANRING[1]) / 2,
                    from + FAN / 2,
                  );
                  const key = branchKey(open.studio, branch);
                  return (
                    <g
                      key={key}
                      className="home-sector home-sector-branch"
                      style={{ "--i": i } as CSSProperties}
                      data-selected={key === branchId}
                      data-planned={!branch.view}
                      data-sector={key}
                      onClick={() => openBranch(open.studio, branch)}
                    >
                      <path
                        d={wedge(
                          FANRING[0],
                          FANRING[1],
                          from + 1.25,
                          from + FAN - 1.25,
                        )}
                      />
                      <g transform={`translate(${x} ${y})`}>
                        <text textAnchor="middle">
                          <tspan x="0" y="-6">
                            {branch.label}
                          </tspan>
                          <tspan className="home-flow" x="0" y="10">
                            {branch.input} → {branch.output}
                          </tspan>
                        </text>
                      </g>
                    </g>
                  );
                })}
              </g>
            )}
          </svg>
        </div>
        <nav className="home-navigation" aria-label="Studios">
          {STUDIOS.map((studio) => {
            const Icon = studio.icon;
            const expanded = studio.id === studioId;
            return (
              <section
                className="home-studio"
                key={studio.id}
                style={accent(studio)}
              >
                <button
                  className="home-studio-button"
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={`home-${studio.id}`}
                  aria-describedby={
                    planned(studio) ? `home-${studio.id}-status` : undefined
                  }
                  onClick={() => openStudio(studio)}
                >
                  <span className="home-studio-icon">
                    <Icon size={17} strokeWidth={1.7} />
                  </span>
                  <span>{studio.label}</span>
                  {/* Status is the button's description, not part of its name. */}
                  {planned(studio) && (
                    <span
                      className="home-planned"
                      id={`home-${studio.id}-status`}
                      aria-hidden="true"
                    >
                      Planned
                    </span>
                  )}
                  {expanded ? (
                    <ChevronDown size={15} />
                  ) : (
                    <ChevronRight size={15} />
                  )}
                </button>
                <div
                  className="home-studio-body"
                  id={`home-${studio.id}`}
                  hidden={!expanded}
                >
                  <p className="home-about">{studio.about}</p>
                  <ul className="home-branches">
                    {studio.branches.map((branch) => {
                      const key = branchKey(studio, branch);
                      const id = `home-${studio.id}-${branch.id}`;
                      const selected = key === branchId;
                      const live = isReady(branch);
                      return (
                        <li key={key}>
                          <button
                            type="button"
                            className="home-branch-button"
                            aria-describedby={`${id}-flow`}
                            aria-expanded={branch.view ? undefined : selected}
                            aria-controls={branch.view ? undefined : id}
                            onClick={() => openBranch(studio, branch)}
                          >
                            <span className="home-branch-text">
                              <span className="home-branch-name">
                                {branch.label}
                                {live && (
                                  <span
                                    className="lt-dot lt-dot-ready"
                                    title="A model is ready"
                                    aria-hidden="true"
                                  />
                                )}
                              </span>
                              <span
                                className="home-branch-flow"
                                id={`${id}-flow`}
                                aria-hidden="true"
                              >
                                <Flow branch={branch} />
                                <span className="home-hidden">
                                  {branch.view ? "" : ". Planned"}
                                  {live ? ". A model is ready" : ""}
                                </span>
                              </span>
                            </span>
                            {branch.view ? (
                              <ArrowUpRight size={15} />
                            ) : (
                              <span className="home-planned" aria-hidden="true">
                                Planned
                              </span>
                            )}
                          </button>
                          {!branch.view && (
                            <div
                              className="home-branch-detail"
                              id={id}
                              hidden={!selected}
                            >
                              <p>{branch.about}</p>
                              {branch.families.length > 0 && (
                                <button
                                  type="button"
                                  className="home-destination"
                                  onClick={() => go("Library", { family: key })}
                                >
                                  Model cards <ArrowUpRight size={15} />
                                </button>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </section>
            );
          })}
          <button
            className="home-studio-button home-cluster"
            type="button"
            onClick={() => go("Cluster")}
          >
            <span className="home-studio-icon">
              <Network size={17} strokeWidth={1.7} />
            </span>
            <span>Nodes & cluster</span>
            <ArrowUpRight size={15} />
          </button>
        </nav>
      </div>
    </div>
  );
}
