// A model card's settings, shared by Add a model and the card page. On the card
// page every change saves as it's made: choices at once, text when you leave
// the field. `typing` marks a keystroke that waits for `commit`.
import { useId, useState } from "react";
import { type ModelCard } from "./data";
import { Field } from "./ui";
import {
  builtinName,
  defaultGguf,
  draftKinds,
  ggufName,
  gigabytes,
  type BuiltinDraft,
  type HubInfo,
  type Stored,
} from "./lifecycle";
import { ggufQuality } from "./flow-model";

export type Patch = (changes: Partial<ModelCard>, typing?: boolean) => void;
type Props = { card: ModelCard; patch: Patch; commit?: () => void };

const leave = (commit?: () => void) => ({
  onBlur: commit,
  onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") e.currentTarget.blur();
  },
});

/** Settings a card can't be saved without, as a sentence, or "". */
export function incomplete(card: ModelCard) {
  if (!card.name.trim()) return "Enter a name to save.";
  if (card.quantization === "gguf" && !card.gguf)
    return "Choose the GGUF file to save.";
  if (card.quantization === "gguf" && !card.tokenizer?.repo)
    return "Enter the tokenizer repository to save.";
  return "";
}

export function WeightFields({
  card,
  patch,
  commit,
  info,
  stored = [],
  best,
}: Props & {
  info?: HubInfo;
  // The files on this machine.
  stored?: Stored[];
  // The GGUF file to suggest.
  best?: string;
}) {
  const gguf = info?.gguf ?? [];
  const parts = info?.gguf_parts ?? {};
  const ggufDrafts = info?.gguf_drafts ?? [];
  const group = useId();
  // The card's own file is listed even when the repository no longer has it.
  const files =
    card.gguf && !gguf.includes(card.gguf) ? [card.gguf, ...gguf] : gguf;
  const here = (file: string) =>
    stored.some(
      (s) =>
        s.repo === card.repo &&
        s.revision === card.revision &&
        s.selection?.gguf === file,
    );
  return (
    <div className="stack">
      <div className="two">
        <Field label="Weight format">
          <select
            className="in"
            value={card.quantization}
            onChange={(e) =>
              patch(
                e.target.value === "gguf"
                  ? {
                      quantization: "gguf",
                      gguf: card.gguf ?? defaultGguf(gguf),
                      tokenizer: card.tokenizer ?? {
                        repo: "",
                        revision: "main",
                      },
                      // SGLang loads a GGUF without its draft layers.
                      builtin_draft: undefined,
                    }
                  : { quantization: e.target.value },
              )
            }
          >
            <option value="auto">Checkpoint defaults</option>
            <option value="fp8">FP8</option>
            <option value="int4">INT4, from checkpoint metadata</option>
            <option value="awq">AWQ</option>
            <option value="gptq">GPTQ</option>
            <option value="gguf">GGUF (experimental)</option>
          </select>
        </Field>
        <Field label="Model implementation">
          <select
            className="in"
            value={card.implementation}
            onChange={(e) => patch({ implementation: e.target.value })}
          >
            <option value="auto">SGLang, falling back to Transformers</option>
            <option value="sglang">SGLang</option>
            <option value="transformers">Transformers</option>
          </select>
        </Field>
        {card.family === "diffusion-language" && (
          <Field label="Diffusion algorithm">
            <input
              className="in"
              value={card.dllm ?? "LowConfidence"}
              onChange={(e) => patch({ dllm: e.target.value }, true)}
              {...leave(commit)}
            />
          </Field>
        )}
      </div>
      {card.quantization === "gguf" && (
        <>
          {gguf.length > 0 && (
            <fieldset className="opts" aria-label="GGUF file">
              {files.map((file) => (
                <label className="opt" key={file}>
                  <input
                    type="radio"
                    name={group}
                    checked={card.gguf === file}
                    onChange={() => patch({ gguf: file })}
                  />
                  <span className="opt-text">
                    <span className="strong">
                      {ggufQuality(file) || ggufName(file)}
                      {file === best && <span className="tag">Best fit</span>}
                    </span>
                    <span className="muted wrap">
                      {[
                        ggufQuality(file) && ggufName(file),
                        parts[file] && `in ${parts[file]} files`,
                        here(file) && "downloaded",
                        !gguf.includes(file) && "not in the repository",
                      ]
                        .filter(Boolean)
                        .join(", ")}
                    </span>
                  </span>
                  <span className="numeric">
                    {gigabytes(info?.gguf_bytes?.[file])}
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          <div className="two">
            {!gguf.length && (
              <Field label="GGUF file">
                <input
                  className="in code"
                  placeholder="model-Q4_K_M.gguf"
                  value={card.gguf ?? ""}
                  onChange={(e) => patch({ gguf: e.target.value.trim() }, true)}
                  {...leave(commit)}
                />
              </Field>
            )}
            <Field label="Tokenizer repository">
              <input
                className="in code"
                placeholder="owner/model"
                value={card.tokenizer?.repo ?? ""}
                onChange={(e) =>
                  patch(
                    {
                      tokenizer: {
                        revision: card.tokenizer?.revision ?? "main",
                        repo: e.target.value.trim(),
                      },
                    },
                    true,
                  )
                }
                {...leave(commit)}
              />
            </Field>
          </div>
        </>
      )}
      {card.quantization === "gguf" && ggufDrafts.length > 0 && (
        <p className="muted">
          This repository’s {draftKinds(ggufDrafts)}{" "}
          {ggufDrafts.length > 1 ? "drafts aren’t" : "draft isn’t"} listed:{" "}
          {ggufDrafts.length > 1 ? "they’re GGUF files" : "it’s a GGUF file"}{" "}
          for llama.cpp, which SGLang 1.0 can’t load as a draft.
        </p>
      )}
      {card.quantization === "gguf" && card.gguf && parts[card.gguf] && (
        <p className="muted">
          SGLang loads one GGUF file, so its {parts[card.gguf]} files are joined
          after downloading. That needs as much free space again while it runs.
        </p>
      )}
    </div>
  );
}

export function MediaFields({ card, patch }: Props) {
  return (
    <Field label="Media endpoint">
      <select
        className="in"
        value={card.media_kind ?? "auto"}
        onChange={(e) =>
          patch({ media_kind: e.target.value as ModelCard["media_kind"] })
        }
      >
        <option value="auto">Detect from the repository</option>
        <option value="image">Image generation</option>
        <option value="video">Video generation</option>
      </select>
    </Field>
  );
}

const ALGORITHMS = ["EAGLE3", "EAGLE", "STANDALONE", "DFLASH", "DSPARK"];
// How SGLang speculates with a draft in the model's own repository. NEXTN runs
// a checkpoint's multi-token prediction (MTP) layers.
const BUILTIN_ALGORITHMS = ["NEXTN", "DSPARK", "EAGLE3", "EAGLE", "DFLASH"];

/** Which folder of its repository an adapter or draft card loads. */
export function FolderField({
  card,
  patch,
  choices,
}: Props & { choices: string[] }) {
  const value = card.folder ?? "";
  const options = choices.includes(value) ? choices : [value, ...choices];
  return (
    <Field label={card.family === "lora" ? "Adapter" : "Draft folder"}>
      <select
        className="in code"
        value={value}
        onChange={(e) => patch({ folder: e.target.value || undefined })}
      >
        {options.map((f) => (
          <option key={f} value={f}>
            {f ? f + "/" : "Top of the repository"}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function DraftFields({ card, patch }: Props) {
  return (
    <div className="row">
      <Field label="Speculative algorithm">
        <select
          className="in"
          value={card.algorithm ?? "EAGLE3"}
          onChange={(e) => patch({ algorithm: e.target.value })}
        >
          {ALGORITHMS.map((a) => (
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
  );
}

const validRank = (text: string) =>
  /^\d{1,4}$/.test(text.trim()) && Number(text) <= 4096;

export function AdapterFields({
  card,
  patch,
  commit,
  loras,
}: Props & { loras: ModelCard[] }) {
  const adapters = card.adapters ?? [];
  // The rank as typed. The card takes it once it's a whole number in range.
  const [rank, typeRank] = useState(String(card.max_rank ?? 0));
  const problem = !validRank(rank)
    ? "Enter a whole number from 0 to 4096."
    : "";
  return (
    <div className="stack wide">
      <fieldset className="stack" aria-label="Attached adapters">
        {loras.map((c) => (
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
                  default_adapter: next.includes(card.default_adapter ?? "")
                    ? card.default_adapter
                    : "",
                });
              }}
            />
            <span>
              {c.name} <span className="code muted">{c.id}</span>
            </span>
          </label>
        ))}
      </fieldset>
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
            <Field label="Maximum LoRA rank, or 0 for automatic">
              <input
                className="in"
                type="number"
                min={0}
                max={4096}
                step={1}
                value={rank}
                aria-invalid={!!problem}
                aria-describedby={problem ? "rank-problem" : undefined}
                onChange={(e) => {
                  typeRank(e.target.value);
                  if (validRank(e.target.value))
                    patch({ max_rank: Number(e.target.value) }, true);
                }}
                {...leave(problem ? undefined : commit)}
              />
            </Field>
            {problem && (
              <p className="bad" id="rank-problem" role="alert">
                {problem}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function SpeculationFields({
  card,
  patch,
  drafts,
  builtins,
}: Props & { drafts: ModelCard[]; builtins: BuiltinDraft[] }) {
  const gguf = card.quantization === "gguf";
  const chosen = card.builtin_draft;
  const matches = (b: BuiltinDraft) =>
    !!chosen &&
    b.folder === chosen.folder &&
    (b.kind === "folder" || b.algorithm === chosen.algorithm);
  const kindOf = (c: { algorithm: string; folder: string }) =>
    c.folder
      ? "folder"
      : c.algorithm === "NEXTN"
        ? "mtp"
        : c.algorithm === "DSPARK"
          ? "dspark"
          : "folder";
  // The drafts in this checkpoint, and the one the card names if the Hub
  // didn't list it.
  const inside: BuiltinDraft[] = gguf
    ? []
    : chosen && !builtins.some(matches)
      ? [{ kind: kindOf(chosen), ...chosen }, ...builtins]
      : builtins;
  const index = inside.findIndex(matches);
  const value = card.draft
    ? "card:" + card.draft
    : index >= 0
      ? "builtin:" + index
      : "";
  const picked = index >= 0 ? inside[index] : undefined;
  return (
    <div className="stack">
      <Field label="Speculative draft">
        <select
          className="in"
          value={value}
          onChange={(e) => {
            const [kind, rest] = e.target.value.split(/:(.*)/s);
            if (kind === "card")
              patch({ draft: rest, builtin_draft: undefined });
            else if (kind === "builtin") {
              const b = inside[Number(rest)];
              patch({
                draft: "",
                builtin_draft: { algorithm: b.algorithm, folder: b.folder },
              });
            } else patch({ draft: "", builtin_draft: undefined });
          }}
        >
          <option value="">None</option>
          {inside.length > 0 && (
            <optgroup label="In this model’s repository">
              {inside.map((b, i) => (
                <option
                  key={b.kind + b.folder + b.algorithm}
                  value={"builtin:" + i}
                >
                  {builtinName(i === index && chosen ? { ...b, ...chosen } : b)}
                </option>
              ))}
            </optgroup>
          )}
          {(drafts.length > 0 || card.draft) && (
            <optgroup label="Draft cards">
              {card.draft && !drafts.some((c) => c.id === card.draft) && (
                <option value={"card:" + card.draft}>
                  {card.draft} (missing)
                </option>
              )}
              {drafts.map((c) => (
                <option key={c.id} value={"card:" + c.id}>
                  {c.name}, {c.algorithm}
                  {c.specforge ? " trained with SpecForge" : ""}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </Field>
      {picked?.kind === "folder" && chosen && (
        <div style={{ maxWidth: 240 }}>
          <Field label="Speculative algorithm">
            <select
              className="in"
              value={chosen.algorithm}
              onChange={(e) =>
                patch({
                  builtin_draft: { ...chosen, algorithm: e.target.value },
                })
              }
            >
              {BUILTIN_ALGORITHMS.map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
          </Field>
        </div>
      )}
      {gguf && (
        <p className="muted">
          SGLang loads a GGUF without draft layers, so only draft cards can
          speculate with it.
        </p>
      )}
    </div>
  );
}
