import { useEffect, useState } from "react";
import { ArrowLeft, Box, Download, Plus, Search } from "lucide-react";
import { call, reason, size, type App, type ModelCard } from "./data";
import { Button, Working } from "./ui";
import { CardEditor } from "./card-editor";

type Catalog = {
  cache: Record<string, boolean>;
  downloads: { key: string; repo: string; revision: string; bytes: number }[];
  cards: ModelCard[];
  examples: Pick<
    ModelCard,
    "repo" | "revision" | "name" | "family" | "algorithm" | "media_kind"
  >[];
  families: Record<string, string>;
  authenticated: boolean;
};
type DownloadJob = {
  key: string;
  card_id: string;
  name: string;
  repo: string;
  bytes: number;
  total: number;
  state: string;
  error: string;
};
type DownloadStatus = {
  jobs: DownloadJob[];
  total: number;
  free: number;
  active: string;
  cached: number;
};
const downloadLabels: Record<string, string> = {
  starting: "Inspecting checkpoint",
  downloading: "Downloading",
  paused: "Paused",
  pausing: "Pausing",
  cancelling: "Cancelling",
  cancelled: "Cancelled",
  completed: "Completed",
  failed: "Failed",
  interrupted: "Interrupted",
};
type Hit = { repo: string; task?: string; downloads: number };
const tasks: Record<string, string> = {
  "text-generation": "llm",
  "image-text-to-text": "vlm",
  "image-to-text": "vlm",
  "text-to-image": "diffusion-media",
  "text-to-video": "diffusion-media",
  "text-to-speech": "tts",
  "automatic-speech-recognition": "asr",
  "feature-extraction": "embedding",
  "sentence-similarity": "embedding",
  "text-ranking": "rerank",
  "text-classification": "rerank",
  "audio-to-audio": "audio",
};
const auxiliary = (family: string) => family === "lora" || family === "draft";
const emptyCard = (family: string, repo = ""): ModelCard => {
  const name = repo.split("/").pop() ?? "";
  return {
    id: name.slice(0, 96),
    name,
    repo,
    family: family || "llm",
    revision: "main",
    quantization: "auto",
    implementation: "auto",
  };
};

export function Library({
  go,
  family = "",
  workers,
  openDownloads,
}: App & { family?: string; openDownloads?: boolean }) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [query, filter] = useState("");
  const [selected, select] = useState(family);
  const [screen, show] = useState<"library" | "hub" | "edit" | "downloads">(
    openDownloads ? "downloads" : "library",
  );
  const [initial, edit] = useState<ModelCard>();
  const [error, warn] = useState("");
  const [busy, wait] = useState(false);
  const [remove, confirm] = useState("");
  const [downloads, setDownloads] = useState<DownloadStatus>();
  useEffect(() => {
    call("cards")
      .then(setCatalog)
      .catch((e) => warn(reason(e)));
  }, []);
  useEffect(() => {
    if (screen !== "downloads") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const status = await call("cards", { action: "downloads" });
        if (!cancelled) setDownloads(status);
      } catch (e) {
        if (!cancelled) warn(reason(e));
      } finally {
        if (!cancelled) timer = setTimeout(refresh, 1000);
      }
    }
    refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [screen]);
  function change(next: typeof screen) {
    warn("");
    confirm("");
    show(next);
    if (next === "library")
      call("cards")
        .then(setCatalog)
        .catch((e) => warn(reason(e)));
  }
  function open(card: ModelCard) {
    edit(card);
    change("edit");
  }
  async function request(action: string, card: ModelCard | string) {
    wait(true);
    warn("");
    try {
      const result = await call("cards", {
        action,
        id: typeof card === "string" ? card : card.id,
        card,
        previous: action === "delete" ? card : undefined,
      });
      if (action === "resolve") go("Deploy", { card: result });
      else if (action === "start-download") {
        change("downloads");
      } else if (
        action === "resume-download" ||
        action === "pause-download" ||
        action === "cancel-download"
      ) {
        setDownloads(await call("cards", { action: "downloads" }));
        confirm("");
      } else {
        setCatalog(result);
        if (action === "save") {
          select("");
          filter("");
        }
        change(action === "remove-download" ? "hub" : "library");
      }
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }
  const matches = (c: ModelCard) =>
    (!selected ||
      c.family === selected ||
      (selected === "omni" && ["audio", "asr", "tts"].includes(c.family)) ||
      (selected === "reward" && c.family === "decision")) &&
    [c.name, c.repo, c.id, c.quantization, c.family]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase());
  const cards = catalog?.cards.filter(matches) ?? [];
  const examples =
    catalog?.examples
      .map((c) => ({ ...emptyCard(c.family, c.repo), ...c }))
      .filter(matches) ?? [];
  return (
    <div className="page">
      <div className="row">
        <Button
          variant="ghost"
          onClick={() =>
            screen === "library" ? go("Models") : change("library")
          }
          disabled={busy}
        >
          <ArrowLeft size={15} />
          {screen === "library" ? "Models" : "Model library"}
        </Button>
        {screen === "library" && catalog && (
          <>
            <Button
              className="push"
              disabled={busy}
              onClick={() => change("hub")}
            >
              Hugging Face
            </Button>
            <Button disabled={busy} onClick={() => change("downloads")}>
              <Download size={15} />
              Downloads
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => open(emptyCard(selected))}
            >
              <Plus size={15} />
              New card
            </Button>
          </>
        )}
      </div>
      <div className="stack">
        <h1 className="title">
          {screen === "library"
            ? "Model library"
            : screen === "hub"
              ? "Hugging Face"
              : screen === "downloads"
                ? "Downloads"
                : "New model card"}
        </h1>
        {screen === "library" && (
          <p className="muted">
            Save cards here and deploy to any online peer. Pin all revisions to
            download weights here in advance.
          </p>
        )}
        {screen === "hub" && (
          <p className="muted">
            {catalog?.authenticated
              ? "This daemon has an HF_TOKEN."
              : "Public access. Set HF_TOKEN on the daemon for gated or private repositories."}
          </p>
        )}
        {error && (
          <div className="bad wrap" role="alert">
            {error}
          </div>
        )}
      </div>
      {!catalog && !error && <Working>Opening library</Working>}
      {screen === "downloads" && catalog && (
        <div className="stack wide">
          {!downloads && !error && <Working>Checking downloads</Working>}
          {downloads && (
            <>
              <div className="stack tight">
                <strong>This peer’s disk</strong>
                <span>
                  {size(downloads.free)} free of {size(downloads.total)}
                </span>
                <span className="muted">
                  {size(downloads.cached)} in completed snapshots ·{" "}
                  {size(
                    downloads.jobs
                      .filter((job) => job.state !== "completed")
                      .reduce((total, job) => total + job.bytes, 0),
                  )}{" "}
                  in partial downloads
                </span>
              </div>
              {!downloads.jobs.length && (
                <p className="muted">
                  Pin the revisions on a saved card to start a download.
                </p>
              )}
              {downloads.jobs.map((job) => (
                <section className="library-hit stack" key={job.key}>
                  <div className="row">
                    <div className="stack tight grow wrap">
                      <strong>{job.name}</strong>
                      <span className="code muted">{job.repo}</span>
                    </div>
                    <span>{downloadLabels[job.state] ?? job.state}</span>
                  </div>
                  {job.total > 0 && (
                    <progress
                      className="download-progress"
                      aria-label={job.name + " download"}
                      max={job.total}
                      value={job.bytes}
                    />
                  )}
                  {(job.total > 0 || job.bytes > 0) && (
                    <span className="muted">
                      {size(job.bytes)}
                      {job.total > 0 && " of " + size(job.total)}
                    </span>
                  )}
                  {job.error && <span className="bad">{job.error}</span>}
                  <div className="row">
                    {["starting", "downloading"].includes(job.state) && (
                      <Button
                        disabled={busy}
                        onClick={() => request("pause-download", job.key)}
                      >
                        Pause
                      </Button>
                    )}
                    {["paused", "failed", "interrupted"].includes(
                      job.state,
                    ) && (
                      <Button
                        disabled={busy || !!downloads.active}
                        onClick={() => request("resume-download", job.key)}
                      >
                        Resume
                      </Button>
                    )}
                    {[
                      "starting",
                      "downloading",
                      "pausing",
                      "paused",
                      "failed",
                      "interrupted",
                    ].includes(job.state) &&
                      (remove === job.key ? (
                        <>
                          <span>Cancel and delete partial files?</span>
                          <Button disabled={busy} onClick={() => confirm("")}>
                            Keep files
                          </Button>
                          <Button
                            variant="danger"
                            disabled={busy}
                            onClick={() => request("cancel-download", job.key)}
                          >
                            Cancel download
                          </Button>
                        </>
                      ) : (
                        <Button
                          disabled={busy}
                          onClick={() => confirm(job.key)}
                        >
                          Cancel
                        </Button>
                      ))}
                  </div>
                </section>
              ))}
            </>
          )}
        </div>
      )}
      {catalog && screen === "hub" && (
        <>
          <Hub
            choose={(hit) =>
              open(
                emptyCard(selected || tasks[hit.task ?? ""] || "llm", hit.repo),
              )
            }
          />
          {catalog.downloads.length > 0 && (
            <section className="stack wide">
              <h2 className="heading">Cached on this peer</h2>
              {catalog.downloads.map((item) => (
                <div key={item.key} className="library-hit row">
                  <span className="grow wrap">
                    {item.repo} · {item.revision.slice(0, 12)} ·{" "}
                    {(item.bytes / 1024 ** 3).toFixed(2)} GiB
                  </span>
                  {remove === item.key ? (
                    <>
                      <Button disabled={busy} onClick={() => confirm("")}>
                        Cancel
                      </Button>
                      <Button
                        variant="danger"
                        disabled={busy}
                        onClick={() => request("remove-download", item.key)}
                      >
                        Remove cached weights
                      </Button>
                    </>
                  ) : (
                    <Button disabled={busy} onClick={() => confirm(item.key)}>
                      Remove
                    </Button>
                  )}
                </div>
              ))}
            </section>
          )}
        </>
      )}
      {catalog && screen === "edit" && initial && (
        <CardEditor
          initial={initial}
          catalog={catalog}
          existing={false}
          busy={busy}
          save={(card) => request("save", card)}
          cancel={() => change("library")}
        />
      )}
      {catalog && screen === "library" && (
        <>
          <div className="two">
            <input
              className="in"
              aria-label="Filter model cards"
              placeholder="Search cards or repositories"
              value={query}
              onChange={(e) => filter(e.target.value)}
            />
            <select
              className="in"
              aria-label="Filter by family"
              value={selected}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">All model families</option>
              {Object.entries(catalog.families).map(([key, label]) => (
                <option value={key} key={key}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          {!cards.length && !examples.length && (
            <div className="muted">
              {catalog.cards.length
                ? "No cards match these filters."
                : "Create a card or find a checkpoint on Hugging Face."}
            </div>
          )}
          {cards.length > 0 && (
            <div className="library-grid">
              {cards.map((c) => {
                const running = workers.filter(
                  (w) => w.card?.id === c.id && w.state === "ready",
                );
                return (
                  <article key={c.id} className="library-card stack wide">
                    <div className="stack tight">
                      <div className="row muted">
                        <Box size={15} />
                        {catalog.families[c.family]}
                      </div>
                      <h2 className="heading wrap">{c.name}</h2>
                      <div className="code wrap muted">
                        {c.repo} · {c.revision.slice(0, 12)}
                      </div>
                    </div>
                    <div className="wrap">
                      {c.family === "draft"
                        ? [c.algorithm, c.specforge ? "SpecForge" : ""]
                            .filter(Boolean)
                            .join(" · ")
                        : c.family === "lora"
                          ? c.id
                          : [
                              c.quantization === "auto"
                                ? "Checkpoint defaults"
                                : c.quantization.toUpperCase(),
                              c.implementation === "auto"
                                ? ""
                                : c.implementation,
                              c.adapters?.length && c.adapters.length + " LoRA",
                              c.draft && "Draft " + c.draft,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                      {running.length > 0 && (
                        <div className="muted">
                          Serving as {running.map((w) => w.id).join(", ")}
                        </div>
                      )}
                      {catalog.cache[c.id] === true && (
                        <p className="muted">Cached on this peer</p>
                      )}
                    </div>
                    <div className="row library-actions">
                      {remove === c.id ? (
                        <>
                          <span>Remove this card?</span>
                          <Button size="sm" onClick={() => confirm("")}>
                            Cancel
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            disabled={busy}
                            onClick={() => request("delete", c)}
                          >
                            Remove
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            size="sm"
                            disabled={busy}
                            onClick={() => go("Card", { cardId: c.id })}
                          >
                            Open card
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => confirm(c.id)}
                          >
                            Delete
                          </Button>
                          {catalog.cache[c.id] === false && (
                            <Button
                              size="sm"
                              disabled={busy}
                              onClick={() => request("start-download", c)}
                            >
                              Download
                            </Button>
                          )}
                          {!auxiliary(c.family) && (
                            <Button
                              className="push"
                              size="sm"
                              disabled={busy}
                              onClick={() => request("resolve", c)}
                            >
                              Deploy
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          {examples.length > 0 && (
            <section className="stack wide">
              <h2 className="heading">Starter cards</h2>
              <div className="library-grid">
                {examples.map((c) => (
                  <article key={c.repo} className="library-card stack wide">
                    <div className="row muted">
                      <Box size={15} />
                      {catalog.families[c.family]}
                    </div>
                    <div className="stack tight">
                      <h3 className="heading wrap">{c.name}</h3>
                      <span className="code muted wrap">
                        {c.repo} · {c.revision.slice(0, 12)}
                      </span>
                    </div>
                    <div className="library-actions">
                      <Button size="sm" onClick={() => open(c)}>
                        Use template
                      </Button>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function Hub({ choose }: { choose: (hit: Hit) => void }) {
  const [query, type] = useState("");
  const [hits, setHits] = useState<Hit[]>();
  const [error, warn] = useState("");
  const [pending, wait] = useState(false);
  async function search() {
    if (pending || !query.trim()) return;
    wait(true);
    warn("");
    setHits(undefined);
    try {
      setHits((await call("huggingface", { query })).results);
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }
  return (
    <div className="stack wide">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          search();
        }}
      >
        <input
          className="in grow"
          aria-label="Search Hugging Face"
          placeholder="Model name or owner/repository"
          value={query}
          onChange={(e) => type(e.target.value)}
        />
        <Button type="submit" disabled={pending || !query.trim()}>
          <Search size={14} />
          Search
        </Button>
      </form>
      {pending && <Working>Searching Hugging Face</Working>}
      {error && (
        <div role="alert" className="bad">
          {error}
        </div>
      )}
      {hits?.length === 0 && <p>No matching repositories.</p>}
      {hits?.map((hit) => (
        <div key={hit.repo} className="row library-hit">
          <div className="stack tight grow wrap">
            <strong>{hit.repo}</strong>
            <span className="muted">
              {hit.task} · {hit.downloads.toLocaleString()} downloads
            </span>
          </div>
          <Button onClick={() => choose(hit)}>Use repository</Button>
        </div>
      ))}
    </div>
  );
}
