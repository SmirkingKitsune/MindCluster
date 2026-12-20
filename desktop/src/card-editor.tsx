import { useState } from "react";
import { call, reason, specialFamily, type ModelCard } from "./data";
import { Button, Field, Working } from "./ui";

type Metadata = {
  revision: string;
  task?: string;
  gated: boolean;
  bytes: number;
  gguf: string[];
};
const auxiliary = (family: string) => family === "lora" || family === "draft";

export function CardEditor({
  initial,
  catalog,
  existing,
  busy,
  save,
  cancel,
  section,
}: {
  initial: ModelCard;
  catalog: { cards: ModelCard[]; families: Record<string, string> };
  section?: "Overview" | "Weights" | "Adapters" | "Speculation";
  existing: boolean;
  busy: boolean;
  save: (card: ModelCard) => void;
  cancel?: () => void;
}) {
  const [card, set] = useState(initial);
  const [info, inspect] = useState<Metadata>();
  const [pending, wait] = useState(false);
  const [error, warn] = useState("");
  // The maximum LoRA rank as typed. The card takes it once it's valid.
  const [rank, typeRank] = useState(String(initial.max_rank ?? 0));
  const patch = (changes: Partial<ModelCard>) =>
    set((c) => ({ ...c, ...changes }));
  const {
    family,
    adapters = [],
    tokenizer = { repo: "", revision: "main" },
  } = card;
  const options = catalog.cards.filter((c) => c.id !== card.id);
  const validRank = (text: string) =>
    /^\d{1,4}$/.test(text.trim()) && Number(text) <= 4096;
  // The rank is only used, and shown, with adapters attached.
  const rankProblem =
    adapters.length > 0 && !validRank(rank)
      ? "Enter a whole number from 0 to 4096."
      : "";
  async function lookup() {
    wait(true);
    warn("");
    inspect(undefined);
    try {
      const meta: Metadata = await call("huggingface", {
        repo: card.repo,
        revision: card.revision,
      });
      inspect(meta);
      patch({ revision: meta.revision });
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }
  const visible = (name: typeof section) => !section || name === section;
  return (
    <fieldset className="stack gap" disabled={busy || pending}>
      {visible("Overview") && (
        <div className="two">
          <Field label="Display name">
            <input
              className="in"
              value={card.name}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </Field>
          <Field label="Card ID">
            <input
              className="in code"
              disabled={existing}
              value={card.id}
              onChange={(e) => patch({ id: e.target.value.trim() })}
            />
          </Field>
          <Field label="Model family">
            <select
              className="in"
              value={family}
              onChange={(e) =>
                patch({
                  family: e.target.value,
                  implementation: "auto",
                  quantization: "auto",
                })
              }
            >
              {Object.entries(catalog.families).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        </div>
      )}
      {visible("Weights") && (
        <div className="stack">
          <div className="two">
            <Field label="Hugging Face repository">
              <input
                className="in code"
                placeholder="owner/model"
                value={card.repo}
                onChange={(e) => {
                  inspect(undefined);
                  patch({ repo: e.target.value.trim() });
                }}
              />
            </Field>
            <Field label="Revision">
              <input
                className="in code"
                value={card.revision}
                onChange={(e) => {
                  inspect(undefined);
                  patch({ revision: e.target.value.trim() });
                }}
              />
            </Field>
          </div>
          <div className="row">
            <Button disabled={!card.repo || !card.revision} onClick={lookup}>
              Inspect and pin commit
            </Button>
            {pending && <Working>Reading repository</Working>}
            {info && (
              <span className="muted">
                {[
                  info.task,
                  info.gated ? "Gated" : "",
                  info.bytes
                    ? (info.bytes / 1024 ** 3).toFixed(2) +
                      " GiB of safetensors"
                    : "",
                  info.gguf.length ? info.gguf.length + " GGUF files" : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
            {error && (
              <span className="bad" role="alert">
                {error}
              </span>
            )}
          </div>
        </div>
      )}
      {visible("Overview") && family === "diffusion-media" && (
        <Field label="Media endpoint">
          <select
            className="in"
            value={card.media_kind ?? "auto"}
            onChange={(e) =>
              patch({ media_kind: e.target.value as ModelCard["media_kind"] })
            }
          >
            <option value="auto">Detect from repository</option>
            <option value="image">Image generation</option>
            <option value="video">Video generation</option>
          </select>
        </Field>
      )}
      {visible("Weights") && !specialFamily(family) && !auxiliary(family) && (
        <div className="stack">
          <div className="two">
            <Field label="Weight format">
              <select
                className="in"
                value={card.quantization}
                onChange={(e) => patch({ quantization: e.target.value })}
              >
                <option value="auto">Checkpoint defaults</option>
                <option value="fp8">FP8</option>
                <option value="int4">INT4 · checkpoint metadata</option>
                <option value="awq">AWQ</option>
                <option value="gptq">GPTQ</option>
                <option value="gguf">GGUF · experimental</option>
              </select>
            </Field>
            <Field label="Model implementation">
              <select
                className="in"
                value={card.implementation}
                onChange={(e) => patch({ implementation: e.target.value })}
              >
                <option value="auto">SGLang with Transformers fallback</option>
                <option value="sglang">SGLang</option>
                <option value="transformers">Transformers</option>
              </select>
            </Field>
            {family === "diffusion-language" && (
              <Field label="Diffusion algorithm">
                <input
                  className="in"
                  value={card.dllm ?? "LowConfidence"}
                  onChange={(e) => patch({ dllm: e.target.value })}
                />
              </Field>
            )}
          </div>
          {card.quantization === "gguf" && (
            <div className="two">
              <Field label="GGUF filename">
                <input
                  list="gguf-files"
                  className="in"
                  value={card.gguf ?? ""}
                  onChange={(e) => patch({ gguf: e.target.value })}
                />
              </Field>
              <datalist id="gguf-files">
                {info?.gguf.map((file) => (
                  <option key={file} value={file} />
                ))}
              </datalist>
              <Field label="Tokenizer repository">
                <input
                  className="in"
                  value={tokenizer.repo}
                  onChange={(e) =>
                    patch({
                      tokenizer: { ...tokenizer, repo: e.target.value.trim() },
                    })
                  }
                />
              </Field>
              <Field label="Tokenizer revision">
                <input
                  className="in"
                  value={tokenizer.revision}
                  onChange={(e) =>
                    patch({
                      tokenizer: {
                        ...tokenizer,
                        revision: e.target.value.trim(),
                      },
                    })
                  }
                />
              </Field>
            </div>
          )}
        </div>
      )}
      {visible("Speculation") && family === "draft" && (
        <div className="row">
          <Field label="Speculative algorithm">
            <select
              className="in"
              value={card.algorithm ?? "EAGLE3"}
              onChange={(e) => patch({ algorithm: e.target.value })}
            >
              {["EAGLE3", "EAGLE", "STANDALONE", "DFLASH"].map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
          </Field>
          <label className="check">
            <input
              type="checkbox"
              checked={!!card.specforge}
              onChange={(e) => patch({ specforge: e.target.checked })}
            />
            Trained with SpecForge
          </label>
        </div>
      )}
      {visible("Adapters") && (family === "llm" || family === "vlm") && (
        <div className="stack">
          <h2 className="heading">Multi-LoRA defaults</h2>
          {options.some((c) => c.family === "lora") ? (
            options
              .filter((c) => c.family === "lora")
              .map((c) => (
                <label className="check" key={c.id}>
                  <input
                    type="checkbox"
                    checked={adapters.includes(c.id)}
                    onChange={(e) => {
                      const next = e.target.checked
                        ? [...adapters, c.id]
                        : adapters.filter((id) => id !== c.id);
                      patch({
                        adapters: next,
                        default_adapter: next.includes(
                          card.default_adapter ?? "",
                        )
                          ? card.default_adapter
                          : "",
                      });
                    }}
                  />
                  {c.name} · {c.id}
                </label>
              ))
          ) : (
            <p className="muted">Save a LoRA adapter card to attach it here.</p>
          )}
          {adapters.length > 0 && (
            <div className="two">
              <Field label="Default adapter">
                <select
                  className="in"
                  value={card.default_adapter ?? ""}
                  onChange={(e) => patch({ default_adapter: e.target.value })}
                >
                  <option value="">Base model</option>
                  {adapters.map((id) => (
                    <option key={id}>{id}</option>
                  ))}
                </select>
              </Field>
              <div className="stack tight">
                <Field label="Maximum LoRA rank (0 for automatic)">
                  <input
                    className="in"
                    type="number"
                    min={0}
                    max={4096}
                    step={1}
                    value={rank}
                    aria-invalid={!!rankProblem}
                    aria-describedby={rankProblem ? "rank-problem" : undefined}
                    onChange={(e) => {
                      typeRank(e.target.value);
                      if (validRank(e.target.value))
                        patch({ max_rank: Number(e.target.value) });
                    }}
                  />
                </Field>
                {rankProblem && (
                  <p className="bad" id="rank-problem" role="alert">
                    {rankProblem}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {visible("Speculation") && family === "llm" && (
        <div className="stack">
          <Field label="Speculative draft model">
            <select
              className="in"
              value={card.draft ?? ""}
              onChange={(e) => patch({ draft: e.target.value })}
            >
              <option value="">None</option>
              {options
                .filter((c) => c.family === "draft")
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} · {c.algorithm}
                    {c.specforge ? " · SpecForge" : ""}
                  </option>
                ))}
            </select>
          </Field>
          <p className="muted">
            Choose a draft trained for this target, including compatible
            SpecForge checkpoints.
          </p>
        </div>
      )}
      {(section !== "Adapters" || family === "llm" || family === "vlm") &&
        (section !== "Speculation" ||
          family === "llm" ||
          family === "draft") && (
          <div className="row">
            {cancel && <Button onClick={cancel}>Cancel</Button>}
            <Button
              variant="primary"
              disabled={
                !card.name.trim() ||
                !card.repo ||
                !card.revision ||
                !card.id ||
                !!rankProblem
              }
              onClick={() =>
                save({ ...card, algorithm: card.algorithm ?? "EAGLE3" })
              }
            >
              Save card
            </Button>
            {rankProblem && !visible("Adapters") && (
              <span className="bad">
                Fix the maximum LoRA rank on the Adapters tab to save.
              </span>
            )}
          </div>
        )}
    </fieldset>
  );
}
