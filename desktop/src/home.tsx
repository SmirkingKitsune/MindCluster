import { useState, type CSSProperties } from "react";
import {
  ArrowUpRight,
  AudioLines,
  BrainCircuit,
  ChevronDown,
  ChevronRight,
  Eye,
  ListFilter,
  Network,
  Server,
} from "lucide-react";
import type { App, View } from "./data";
import "./home.css";

type Destination = { label: string; view?: View };
type Family = {
  id: string;
  label: string;
  ring: string[];
  destinations?: Destination[];
};
type Category = {
  id: string;
  label: string;
  ring: string[];
  color: string;
  icon: typeof Server;
  families: Family[];
  view?: View;
};

const categories: Category[] = [
  {
    id: "text",
    label: "Text Generation & Reasoning",
    ring: ["Text &", "reasoning"],
    color: "var(--map-text)",
    icon: BrainCircuit,
    families: [
      {
        id: "llm",
        label: "Large Language Models (LLMs)",
        ring: ["Large language", "models"],
        destinations: [
          { label: "Agents", view: "Agents" },
          { label: "Conversations", view: "Conversations" },
        ],
      },
      {
        id: "diffusion-language",
        label: "Diffusion Language Models",
        ring: ["Diffusion", "language models"],
      },
    ],
  },
  {
    id: "vision",
    label: "Multimodal & Vision",
    ring: ["Multimodal", "& vision"],
    color: "var(--map-vision)",
    icon: Eye,
    families: [
      {
        id: "vlm",
        label: "Vision-Language Models (VLMs)",
        ring: ["Vision-", "language", "models"],
      },
      {
        id: "diffusion-media",
        label: "Diffusion Media Models (SGLang Diffusion)",
        ring: ["Diffusion", "media", "models"],
      },
    ],
  },
  {
    id: "audio",
    label: "Audio",
    ring: ["Audio"],
    color: "var(--map-audio)",
    icon: AudioLines,
    families: [
      {
        id: "omni",
        label: "Speech & Audio Models (SGLang Omni)",
        ring: ["Speech &", "audio models"],
        destinations: [
          { label: "Text-to-speech (TTS)" },
          { label: "Automatic speech recognition (ASR)" },
        ],
      },
    ],
  },
  {
    id: "retrieval",
    label: "Retrieval, Ranking & Scoring",
    ring: ["Retrieval", "& ranking"],
    color: "var(--map-retrieval)",
    icon: ListFilter,
    families: [
      {
        id: "embedding",
        label: "Embedding Models",
        ring: ["Embedding", "models"],
      },
      {
        id: "rerank",
        label: "Rerank & Classification Models",
        ring: ["Rerank &", "classification"],
      },
      {
        id: "reward",
        label: "Reward & Decision Models",
        ring: ["Reward &", "decision", "models"],
      },
    ],
  },
  {
    id: "cluster",
    label: "Nodes & Cluster",
    ring: ["Nodes &", "cluster"],
    color: "var(--map-cluster)",
    icon: Network,
    families: [],
    view: "Cluster",
  },
];

const center = 250;
const step =
  360 /
  categories.reduce((total, c) => total + Math.max(1, c.families.length), 0);
let angle = -130;
const sectors = categories.map((category) => {
  const start = angle;
  angle += Math.max(1, category.families.length) * step;
  return { category, start, end: angle };
});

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

function RingLabel({ lines }: { lines: string[] }) {
  return (
    <text textAnchor="middle" dominantBaseline="central">
      {lines.map((line, index) => (
        <tspan x="0" y={(index - (lines.length - 1) / 2) * 14} key={line}>
          {line}
        </tspan>
      ))}
    </text>
  );
}

const colorStyle = (category: Category): CSSProperties =>
  ({ "--map-accent": category.color }) as CSSProperties;

export function Home({ go }: Pick<App, "go">) {
  const [categoryId, setCategory] = useState(categories[0].id);
  const [familyId, setFamily] = useState("");

  function openCategory(category: Category) {
    if (category.view) {
      go(category.view);
      return;
    }
    if (categoryId !== category.id) setFamily("");
    setCategory(category.id);
  }

  function openFamily(category: Category, family: Family) {
    setCategory(category.id);
    setFamily(familyId === family.id ? "" : family.id);
  }

  return (
    <div className="page home">
      <header className="home-header">
        <h1>SGLang server</h1>
        <p className="prose muted">
          Explore model families and manage your inference cluster.
        </p>
      </header>
      <div className="home-layout">
        <div className="home-diagram">
          <svg viewBox="0 0 500 500" aria-hidden="true">
            {[71, 159, 243].map((r) => (
              <circle
                className="home-guide"
                cx={center}
                cy={center}
                r={r}
                key={r}
              />
            ))}
            <circle className="home-hub" cx={center} cy={center} r="61" />
            <Server x={237} y={218} width={26} height={26} strokeWidth={1.55} />
            <text
              className="home-hub-label"
              x={center}
              y={268}
              textAnchor="middle"
            >
              SGLang
            </text>
            {sectors.map(({ category, start, end }) => {
              const Icon = category.icon;
              const [x, y] = point(115, (start + end) / 2);
              return (
                <g key={category.id} style={colorStyle(category)}>
                  <g
                    className="home-sector home-sector-category"
                    data-selected={category.id === categoryId}
                    data-sector={category.id}
                    onClick={() => openCategory(category)}
                  >
                    <path d={wedge(80, 150, start + 1.25, end - 1.25)} />
                    <g transform={`translate(${x} ${y})`}>
                      <Icon
                        x={-9}
                        y={-25}
                        width={18}
                        height={18}
                        strokeWidth={1.65}
                      />
                      <g transform="translate(0 8)">
                        <RingLabel lines={category.ring} />
                      </g>
                    </g>
                  </g>
                  {category.families.map((family, i) => {
                    const first = start + step * i;
                    const [x, y] = point(200, first + step / 2);
                    return (
                      <g
                        key={family.id}
                        className="home-sector home-sector-family"
                        data-selected={family.id === familyId}
                        data-sector={family.id}
                        onClick={() => openFamily(category, family)}
                      >
                        <path
                          d={wedge(167, 235, first + 1.25, first + step - 1.25)}
                        />
                        <g transform={`translate(${x} ${y})`}>
                          <RingLabel lines={family.ring} />
                        </g>
                      </g>
                    );
                  })}
                </g>
              );
            })}
          </svg>
        </div>
        <nav className="home-navigation" aria-label="SGLang server map">
          {categories.map((category) => {
            const Icon = category.icon;
            const expanded = category.id === categoryId;
            return (
              <section
                className="home-category"
                key={category.id}
                style={colorStyle(category)}
              >
                <button
                  className="home-category-button"
                  type="button"
                  aria-expanded={category.view ? undefined : expanded}
                  aria-controls={
                    category.view ? undefined : `home-${category.id}`
                  }
                  onClick={() => openCategory(category)}
                >
                  <span className="home-category-icon">
                    <Icon size={17} strokeWidth={1.7} />
                  </span>
                  <span>{category.label}</span>
                  {category.view ? (
                    <ArrowUpRight size={15} />
                  ) : expanded ? (
                    <ChevronDown size={15} />
                  ) : (
                    <ChevronRight size={15} />
                  )}
                </button>
                {!category.view && (
                  <ul
                    className="home-families"
                    id={`home-${category.id}`}
                    hidden={!expanded}
                  >
                    {category.families.map((family) => (
                      <li key={family.id}>
                        <button
                          type="button"
                          className="home-family-button"
                          aria-expanded={
                            family.destinations
                              ? family.id === familyId
                              : undefined
                          }
                          aria-controls={
                            family.destinations
                              ? `home-${family.id}`
                              : undefined
                          }
                          aria-pressed={
                            family.destinations
                              ? undefined
                              : family.id === familyId
                          }
                          onClick={() => openFamily(category, family)}
                        >
                          <span>{family.label}</span>
                          {family.destinations ? (
                            family.id === familyId ? (
                              <ChevronDown size={14} />
                            ) : (
                              <ChevronRight size={14} />
                            )
                          ) : (
                            <span className="home-planned">Planned</span>
                          )}
                        </button>
                        {family.id === familyId && (
                          <button
                            type="button"
                            className="home-destination"
                            onClick={() => go("Library", { family: family.id })}
                          >
                            Model cards <ArrowUpRight size={15} />
                          </button>
                        )}
                        {family.destinations && (
                          <ul
                            className="home-destinations"
                            id={`home-${family.id}`}
                            hidden={family.id !== familyId}
                          >
                            {family.destinations.map(({ label, view }) => (
                              <li key={label}>
                                {view ? (
                                  <button
                                    type="button"
                                    className="home-destination"
                                    onClick={() => go(view)}
                                  >
                                    {label}
                                    <ArrowUpRight size={15} />
                                  </button>
                                ) : (
                                  <div className="home-destination">
                                    <span>{label}</span>
                                    <span className="home-planned">
                                      Planned
                                    </span>
                                  </div>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </nav>
      </div>
    </div>
  );
}
