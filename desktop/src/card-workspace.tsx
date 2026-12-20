import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ArrowLeft } from "lucide-react";
import {
  call,
  gpuList,
  reason,
  short,
  type App,
  size,
  type ModelCard,
  type Worker,
} from "./data";
import { CardEditor } from "./card-editor";
import { CardAPI } from "./card-api";
import { WorkerRow } from "./models";
import { Button, Copy, Field, Section, State, Working } from "./ui";

const tabs = [
  "Overview",
  "Weights",
  "Adapters",
  "Speculation",
  "Deployment",
  "Performance",
  "Logs",
  "API",
] as const;
export type CardTab = (typeof tabs)[number];
type EditTab = "Overview" | "Weights" | "Adapters" | "Speculation";
const editTabs = tabs.slice(0, 4);
const keyOf = (worker: Worker) => worker.node + "/" + worker.id;
const time = (ms: number) => new Date(ms).toLocaleString();
const number = (value?: number | null, unit = "") =>
  value == null
    ? "—"
    : new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(
        value,
      ) + unit;

type Catalog = {
  cards: ModelCard[];
  families: Record<string, string>;
  cache: Record<string, boolean>;
  cached_bytes?: Record<string, number>;
};
type HardwareDetails = {
  architectures?: string[];
  model_type?: string;
  context?: number;
  revision?: string;
  task?: string;
};
type WorkerDetails = {
  revision?: string;
  architecture?: HardwareDetails;
  previous?: { revision: string; bytes: number };
  bytes?: number;
  rate?: number;
  length?: number;
  startup?: string;
  failed_startup?: string;
  deployment_error?: string;
  errors?: { at: number; http_status: number }[];
  benchmark?: Sample;
};
type Sample = {
  at?: number;
  save_failed?: boolean;
  revision: string;
  elapsed_ms: number;
  first_text_ms: number | null;
  output_tokens: number;
  tokens_per_second: number | null;
  status: string;
};

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="card-facts">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className="wrap">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function CardWorkspace(
  app: App & { cardId: string; initialTab?: CardTab },
) {
  const { go, peers, status, cardId, initialTab } = app;
  const [tab, select] = useState<CardTab>(initialTab ?? "Overview");
  const [catalog, setCatalog] = useState<Catalog>();
  const [selection, setSelection] = useState("");
  const [error, warn] = useState("");
  const [notice, notify] = useState("");
  const [busy, wait] = useState(false);
  const [details, setDetails] = useState<{
    key: string;
    data?: WorkerDetails;
    error?: string;
  }>();
  const [architecture, describe] = useState<{
    source: string;
    info: HardwareDetails;
  }>();
  const [benchmark, setBenchmark] = useState<{ key: string; sample: Sample }>();
  const [testing, setTesting] = useState(false);
  const tabButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedEditor = editTabs.includes(tab);
  const [editorTab, setEditorTab] = useState<EditTab>("Overview");

  const card = catalog?.cards.find((record) => record.id === cardId);
  const deployments = peers
    .flatMap((peer) => peer.workers)
    .filter((worker) => worker.card?.id === cardId);
  const worker =
    deployments.find((w) => keyOf(w) === selection) ??
    deployments.find((w) => w.online && w.state === "ready") ??
    deployments.find((w) => w.online) ??
    deployments[0];
  const workerKey = worker && keyOf(worker);
  const instanceKey = workerKey + "/" + (worker?.instance ?? "");
  const workerOnline = worker?.online;
  const detail =
    tab === "Weights" || tab === "Overview"
      ? "weights"
      : tab === "Logs"
        ? "logs"
        : tab === "Speculation"
          ? "speculation"
          : tab === "Performance"
            ? "performance"
            : "";
  const detailKey = detail + "/" + instanceKey;
  const currentDetails = details?.key === detailKey ? details : undefined;
  const current = currentDetails?.data;
  const source = card && card.repo + "@" + card.revision;
  const architectureInfo =
    architecture?.source === source
      ? architecture?.info
      : worker?.card?.repo === card?.repo &&
          (current?.revision === card?.revision ||
            !/^[a-f0-9]{40}$/.test(card?.revision ?? ""))
        ? current?.architecture
        : undefined;
  const sample =
    benchmark?.key === instanceKey &&
    benchmark?.sample.revision === worker?.revision
      ? benchmark?.sample
      : current?.benchmark;

  useEffect(() => {
    let mounted = true;
    call("cards")
      .then((result) => {
        if (mounted) setCatalog(result);
      })
      .catch((e) => {
        if (mounted) warn(reason(e));
      });
    return () => {
      mounted = false;
    };
  }, [cardId]);

  useEffect(() => {
    if (!workerKey || !workerOnline || !detail) return;
    const [node, id] = workerKey.split("/");
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const data = await call("worker-details", {
          node,
          id,
          card_id: cardId,
          detail,
        });
        if (!stale) setDetails({ key: detailKey, data });
      } catch (e) {
        if (!stale) setDetails({ key: detailKey, error: reason(e) });
      } finally {
        if (!stale && (detail === "logs" || detail === "speculation"))
          timer = setTimeout(update, 4000);
      }
    }
    update();
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [
    workerKey,
    workerOnline,
    detail,
    detailKey,
    cardId,
    worker?.revision,
    worker?.state,
  ]);

  function open(next: CardTab) {
    select(next);
    if (editTabs.includes(next)) setEditorTab(next as EditTab);
    warn("");
    notify("");
  }
  function navigate(event: KeyboardEvent, index: number) {
    const keys: Record<string, number> = {
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    const next = keys[event.key];
    if (next === undefined) return;
    event.preventDefault();
    open(tabs[next]);
    tabButtons.current[next]?.focus();
  }
  async function act(action: string, edited?: ModelCard, deployment?: Worker) {
    if (!card) return;
    wait(true);
    warn("");
    notify("");
    try {
      const value = await call("cards", {
        action,
        id: card.id,
        card: edited ?? card,
        previous: card,
      });
      if (action === "resolve")
        go("Deploy", { card: value, worker: deployment, cardId });
      else if (action === "start-download") go("Library", { downloads: true });
      else {
        setCatalog(value);
        // Only edits that change which files a card needs leave it uncached.
        notify(
          catalog?.cache[card.id] && value.cache[card.id] === false
            ? "Card saved. Its new settings need weights this peer hasn’t cached, so the next download or deployment fetches them."
            : "Card saved.",
        );
      }
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }
  async function inspect() {
    if (!card || !source) return;
    wait(true);
    warn("");
    try {
      const info = await call("huggingface", {
        repo: card.repo,
        revision: card.revision,
        architecture: true,
      });
      describe({ source, info });
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }
  async function runBenchmark() {
    if (!worker || !workerKey) return;
    setTesting(true);
    warn("");
    try {
      const result = await call("worker-benchmark", {
        node: worker.node,
        id: worker.id,
        card_id: cardId,
      });
      setBenchmark({ key: instanceKey, sample: result });
      setDetails({ key: detailKey, data: { benchmark: result } });
    } catch (e) {
      warn(reason(e));
    } finally {
      setTesting(false);
    }
  }

  const picker = worker && (
    <Field label="Deployment">
      <select
        className="in"
        value={workerKey}
        onChange={(e) => setSelection(e.target.value)}
      >
        {deployments.map((w) => (
          <option key={keyOf(w)} value={keyOf(w)}>
            {w.id} · {short(w.node)} · {w.online ? w.state : "offline"}
          </option>
        ))}
      </select>
    </Field>
  );
  const feedback =
    detail &&
    worker &&
    (!worker.online ? (
      <p className="muted">This peer is offline.</p>
    ) : currentDetails?.error ? (
      <p className="bad" role="alert">
        {currentDetails.error}
      </p>
    ) : !currentDetails ? (
      <Working>Reading worker {detail}</Working>
    ) : null);

  return (
    <div className="page card-workspace">
      <div className="row">
        <Button variant="ghost" onClick={() => go("Library")}>
          <ArrowLeft size={15} />
          Model library
        </Button>
      </div>
      {error && (
        <div className="bad wrap" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="muted" role="status">
          {notice}
        </div>
      )}
      {!catalog && !error && <Working>Opening model card</Working>}
      {catalog && !card && <p>This model card could not be found.</p>}
      {catalog && card && (
        <>
          <header className="stack tight">
            <p className="muted">{catalog.families[card.family]}</p>
            <h1 className="title wrap">{card.name}</h1>
            <p className="code muted wrap">{card.repo}</p>
          </header>
          <div className="card-tabs" role="tablist" aria-label="Model card">
            {tabs.map((name, index) => (
              <button
                id={`model-tab-${index}`}
                role="tab"
                type="button"
                key={name}
                aria-selected={tab === name}
                aria-controls="model-tab-panel"
                tabIndex={tab === name ? 0 : -1}
                onClick={() => open(name)}
                onKeyDown={(event) => navigate(event, index)}
                ref={(el) => {
                  tabButtons.current[index] = el;
                }}
              >
                {name}
              </button>
            ))}
          </div>
          <section
            className="stack gap"
            id="model-tab-panel"
            role="tabpanel"
            aria-labelledby={`model-tab-${tabs.indexOf(tab)}`}
            tabIndex={0}
          >
            {tab === "Overview" && (
              <>
                <Section title="Checkpoint">
                  <Facts
                    rows={[
                      [
                        "Source",
                        <code>https://huggingface.co/{card.repo}</code>,
                      ],
                      [
                        "Architecture",
                        architectureInfo?.architectures?.join(", ") ||
                          architectureInfo?.model_type ||
                          (architectureInfo
                            ? "Unavailable for this revision"
                            : "Inspect the repository"),
                      ],
                      [
                        "Capability",
                        [catalog.families[card.family], architectureInfo?.task]
                          .filter(Boolean)
                          .join(" · "),
                      ],
                      [
                        "Context limit",
                        number(architectureInfo?.context, " tokens"),
                      ],
                      [
                        "Deployment status",
                        deployments.length
                          ? deployments
                              .map(
                                (w) =>
                                  w.id +
                                  " · " +
                                  (w.online ? w.state : "offline"),
                              )
                              .join(", ")
                          : "Undeployed",
                      ],
                    ]}
                  />
                  <div className="row">
                    <Button disabled={busy} onClick={inspect}>
                      Inspect architecture
                    </Button>
                    <Copy
                      text={`https://huggingface.co/${card.repo}`}
                      label="Copy source URL"
                    />
                  </div>
                </Section>
              </>
            )}
            {tab === "Weights" && (
              <Section title="Storage">
                <Facts
                  rows={[
                    ["Configured revision", <code>{card.revision}</code>],
                    [
                      "Quantization",
                      card.quantization === "auto"
                        ? "Checkpoint defaults"
                        : card.quantization.toUpperCase(),
                    ],
                    [
                      "Cache on this peer",
                      catalog.cache[cardId]
                        ? catalog.cached_bytes?.[cardId] != null
                          ? size(catalog.cached_bytes[cardId])
                          : "Cached"
                        : "No cached snapshot",
                    ],
                  ]}
                />
                {catalog.cache[cardId] === false && (
                  <div>
                    <Button
                      disabled={busy}
                      onClick={() => act("start-download")}
                    >
                      Download weights
                    </Button>
                  </div>
                )}
                {picker}
                {feedback}
                {current?.revision && (
                  <Facts
                    rows={[
                      ["Deployed revision", <code>{current.revision}</code>],
                      ["Deployed files", size(current.bytes ?? 0)],
                      [
                        "Rollback revision",
                        current.previous ? (
                          <code>{current.previous.revision}</code>
                        ) : (
                          "No rollback checkpoint"
                        ),
                      ],
                    ]}
                  />
                )}
              </Section>
            )}
            {tab === "Adapters" && (
              <Section title="LoRA">
                {picker}
                <Facts
                  rows={[
                    ["Configured", card.adapters?.join(", ") || "None"],
                    [
                      "Configured default",
                      card.default_adapter || "Base model",
                    ],
                    [
                      "Loaded on deployment",
                      worker?.card?.adapters?.join(", ") || "None reported",
                    ],
                    [
                      "Serving default",
                      worker?.card?.default_adapter ||
                        (worker ? "Base model" : "—"),
                    ],
                  ]}
                />
                {!(card.family === "llm" || card.family === "vlm") && (
                  <p className="muted">
                    Attach adapter cards from an LLM or vision-language target.
                  </p>
                )}
              </Section>
            )}
            {tab === "Speculation" && (
              <Section title="Draft decoding">
                <Facts
                  rows={[
                    [
                      "Configured draft",
                      catalog.cards.find((c) => c.id === card.draft)?.name ??
                        card.draft ??
                        "None",
                    ],
                    ["Deployed draft", worker?.card?.draft || "None"],
                    [
                      "Deployed algorithm",
                      worker?.card?.parts?.[worker?.card?.draft]?.algorithm ||
                        "—",
                    ],
                  ]}
                />
                {picker}
                {feedback}
                {current?.rate != null ? (
                  <Facts
                    rows={[
                      [
                        "Draft tokens accepted",
                        number(current.rate * 100, "%"),
                      ],
                      ["Mean tokens per verification", number(current.length)],
                    ]}
                  />
                ) : (
                  <p className="muted">
                    Acceptance rates appear after a metrics-enabled draft worker
                    reports speculative decoding.
                  </p>
                )}
              </Section>
            )}
            <div hidden={!selectedEditor}>
              <Section title="Card settings">
                <CardEditor
                  key={JSON.stringify(card)}
                  initial={card}
                  existing
                  busy={busy}
                  catalog={catalog}
                  section={editorTab}
                  save={(edited) => act("save", edited)}
                />
              </Section>
            </div>
            {tab === "Deployment" && (
              <Section title="Placement and runtime">
                {card.family === "lora" || card.family === "draft" ? (
                  <p className="muted">
                    Deploy this checkpoint as part of a target model.
                  </p>
                ) : (
                  <div>
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => act("resolve")}
                    >
                      Plan deployment
                    </Button>
                  </div>
                )}
                {!deployments.length && (
                  <p className="muted">No deployments for this card.</p>
                )}
                {deployments.map((w) => (
                  <div key={keyOf(w)} className="library-hit stack wide">
                    <div className="row">
                      <h3 className="heading grow">{w.id}</h3>
                      {w.managed && !w.members && w.online && (
                        <Button
                          disabled={busy}
                          onClick={() => act("resolve", undefined, w)}
                        >
                          Configure
                        </Button>
                      )}
                    </div>
                    <Facts
                      rows={[
                        [
                          "Runtime",
                          w.image ||
                            [
                              w.engine === "omni" ? "SGLang Omni" : "SGLang",
                              w.sglang_version,
                              w.runtime,
                            ]
                              .filter(Boolean)
                              .join(" · "),
                        ],
                        ["GPUs", w.gpus.length ? gpuList(w.gpus) : "—"],
                        [
                          "Context",
                          number(w.tuning?.context_length, " tokens"),
                        ],
                        ["Concurrency", number(w.capacity)],
                      ]}
                    />
                    <WorkerRow w={w} app={app} />
                  </div>
                ))}
              </Section>
            )}
            {tab === "Performance" && (
              <Section title="Performance">
                {picker}
                {!worker ? (
                  <p className="muted">Deploy this card to view performance.</p>
                ) : (
                  <>
                    <Facts
                      rows={[
                        [
                          "Worker status",
                          worker.online ? (
                            <State value={worker.state} />
                          ) : (
                            "Peer offline"
                          ),
                        ],
                        [
                          "Active gateway requests",
                          worker.online && worker.chat_capable !== false
                            ? `${worker.active} / ${worker.capacity}`
                            : "—",
                        ],
                        [
                          "GPU utilization",
                          worker.online
                            ? (
                                peers.find((p) => p.id === worker.node)
                                  ?.hardware?.gpus ?? []
                              )
                                .filter((g: { index: number }) =>
                                  worker.gpus.includes(g.index),
                                )
                                .map(
                                  (g: { index: number; util: number }) =>
                                    `GPU ${g.index} · ${number(g.util, "%")}`,
                                )
                                .join(", ") || "—"
                            : "—",
                        ],
                        [
                          "Observed memory peak",
                          worker.performance?.peak_mib
                            ? size(worker.performance.peak_mib * 1024 ** 2)
                            : "—",
                        ],
                      ]}
                    />
                    <h3 className="heading">Observed request metrics</h3>
                    <PerformanceTable worker={worker} />
                    <h3 className="heading">Text benchmark</h3>
                    <p className="muted">
                      Runs one fixed prompt on this deployment with up to 128
                      output tokens. Use repeated runs to compare revisions
                      under similar load.
                    </p>
                    <div>
                      <Button
                        disabled={
                          testing ||
                          !(
                            worker.online &&
                            worker.state === "ready" &&
                            worker.chat_capable !== false &&
                            worker.managed
                          )
                        }
                        onClick={runBenchmark}
                      >
                        {testing ? "Running benchmark…" : "Run benchmark"}
                      </Button>
                    </div>
                    {sample && (
                      <Facts
                        rows={[
                          [
                            "Recorded",
                            sample.at ? time(sample.at) : "This session",
                          ],
                          ["Result", sample.status],
                          ["Revision", <code>{sample.revision}</code>],
                          ["Latency", number(sample.elapsed_ms, " ms")],
                          [
                            "Time to first text",
                            number(sample.first_text_ms, " ms"),
                          ],
                          ["Generated tokens", number(sample.output_tokens)],
                          [
                            "End-to-end output rate",
                            number(sample.tokens_per_second, " tok/s"),
                          ],
                        ]}
                      />
                    )}
                    {sample?.save_failed && (
                      <p className="warn">
                        This benchmark could not be saved to disk.
                      </p>
                    )}
                  </>
                )}
              </Section>
            )}
            {tab === "Logs" && (
              <Section title="Worker diagnostics">
                {picker}
                {feedback}
                {!worker && (
                  <p className="muted">Deploy this card to view its logs.</p>
                )}
                {current && (
                  <>
                    {current.deployment_error && (
                      <p className="bad wrap">{current.deployment_error}</p>
                    )}
                    {current.failed_startup && (
                      <Log
                        title="Last failed launch"
                        text={current.failed_startup}
                      />
                    )}
                    {current.startup && (
                      <Log title="Worker log" text={current.startup} />
                    )}
                    {!current.startup && !current.failed_startup && (
                      <p className="muted">
                        No worker log is available for this deployment.
                      </p>
                    )}
                    <h3 className="heading">Recent inference failures</h3>
                    {current.errors?.length ? (
                      <ul className="stack">
                        {[...current.errors].reverse().map((event, i) => (
                          <li key={event.at + "-" + i}>
                            {time(event.at)} ·{" "}
                            {event.http_status
                              ? `HTTP ${event.http_status}`
                              : "Generation failed"}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="muted">
                        No failures recorded for this worker instance.
                      </p>
                    )}
                  </>
                )}
              </Section>
            )}
            {tab === "API" && (
              <Section title="Endpoints and examples">
                {picker}
                <CardAPI
                  card={card}
                  worker={worker}
                  port={status.options.port}
                />
              </Section>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function Log({ title, text }: { title: string; text: string }) {
  return (
    <div className="stack tight">
      <div className="row">
        <h3 className="heading grow">{title}</h3>
        <Copy text={text} label="Copy log" />
      </div>
      <pre className="card-code card-log" tabIndex={0}>
        {text}
      </pre>
    </div>
  );
}

type Bucket = {
  samples: number;
  ttft_ms?: number;
  elapsed_ms?: number;
  output_tokens_per_second?: number;
};
const concurrency: Record<string, string> = {
  "1": "1 active",
  "2_4": "2–4 active",
  "5_plus": "5+ active",
};
function PerformanceTable({ worker }: { worker: Worker }) {
  const rows = Object.entries<Bucket>(worker.performance?.buckets ?? {}).filter(
    ([, row]) => row.samples > 0,
  );
  if (!rows.length)
    return (
      <p className="muted">
        No completed gateway samples recorded for this deployment configuration.
      </p>
    );
  return (
    <div className="card-table">
      <table>
        <thead>
          <tr>
            <th>Workload</th>
            <th>Samples</th>
            <th>Latency</th>
            <th>First text</th>
            <th>Output rate</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([bucket, row]) => {
            const [length, ...load] = bucket.split("_");
            return (
              <tr key={bucket}>
                <td>
                  {length === "short" ? "Short" : "Long"} ·{" "}
                  {concurrency[load.join("_")]}
                </td>
                <td>{row.samples}</td>
                <td>{number(row.elapsed_ms, " ms")}</td>
                <td>{number(row.ttft_ms, " ms")}</td>
                <td>{number(row.output_tokens_per_second, " tok/s")}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
