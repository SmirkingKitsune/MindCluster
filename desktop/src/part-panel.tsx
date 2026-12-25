// What a part of the diagram does and what can be changed about it, on a model's page
// and while adding one.
import { useState, type ReactNode } from "react";
import { familyOf, type ModelCard } from "./data";
import {
  AdapterFields,
  DraftFields,
  FolderField,
  MediaFields,
  SpeculationFields,
  WeightFields,
  type Patch,
} from "./card-editor";
import type { Block, Shape } from "./flow-model";
import {
  gigabytes,
  type Catalog,
  type Checkpoint,
  type HubInfo,
  type Life,
} from "./lifecycle";
import { Button } from "./ui";

const MMPROJ =
  "SGLang doesn’t load mmproj files, so this model reads only text here and the file isn’t downloaded. A safetensors version of the model has the vision encoder inside its checkpoint and does read images.";

/** What a part of the diagram does, and what can be changed about it. */
export function PartPanel({
  block,
  shape,
  card,
  life,
  info,
  catalog,
  patch,
  commit,
  savedKey,
  source,
  find,
  attach,
  open,
  busy,
  best,
}: {
  block: Block;
  shape: Shape;
  card: ModelCard;
  life: Life;
  info?: HubInfo;
  catalog: Catalog;
  patch: Patch;
  commit: () => void;
  savedKey: string;
  source: (part: Checkpoint) => ReactNode;
  // The rest needs a saved card: Add a model has none yet.
  find?: (family: string) => void;
  attach?: (target: ModelCard, on: boolean) => void;
  open?: (card: ModelCard) => void;
  busy?: boolean;
  // The GGUF file to suggest.
  best?: string;
}) {
  const { family } = card;
  const box = shape.kind === "image" ? "repository" : "checkpoint";
  const amount = gigabytes(block.bytes);
  const parts = (role: string) => life.parts.filter((p) => p.role === role);
  const own = life.parts.find((p) => p.key === "target")!;
  const about = (title: string, text: ReactNode) => (
    <div className="stack tight">
      <h3 className="heading">{title}</h3>
      <p className="muted flow-about">{text}</p>
    </div>
  );
  if (block.id === "main") {
    // The folders of its repository an adapter or draft card can load.
    const folders =
      family === "lora"
        ? (info?.adapter_folders ?? [])
        : family === "draft"
          ? [
              ...(info?.architectures?.length ? [""] : []),
              ...(info?.model_folders ?? []),
            ]
          : [];
    return (
      <>
        {about(
          block.label,
          card.quantization === "gguf"
            ? "The repository has one file for each quality. Pick another to download it."
            : family === "lora"
              ? "It changes how a model writes without replacing its weights. It loads with each model it’s attached to."
              : family === "draft"
                ? "It guesses several words ahead and the model it’s attached to checks them, which makes replies faster without changing them."
                : amount
                  ? `${amount} of the ${box}. A pinned commit gives every machine the same weights.`
                  : "A pinned commit gives every machine the same weights.",
        )}
        {source(own)}
        {folders.length > 1 ||
        (folders.length > 0 && !folders.includes(card.folder ?? "")) ? (
          <div style={{ maxWidth: 360 }}>
            <FolderField card={card} patch={patch} choices={folders} />
          </div>
        ) : null}
        {family === "draft" ? (
          <DraftFields card={card} patch={patch} />
        ) : family === "diffusion-media" ? (
          <MediaFields card={card} patch={patch} />
        ) : ["omni", "tts", "asr", "audio", "lora"].includes(family) ? null : (
          <WeightFields
            card={card}
            patch={patch}
            commit={commit}
            info={info}
            stored={catalog.downloads}
            best={best}
          />
        )}
      </>
    );
  }
  if (block.id === "tokenizer")
    return (
      <>
        {about(
          "Tokenizer",
          "It turns text into the tokens the model reads. GGUF repositories have none that SGLang can use, so it comes from the original model’s repository.",
        )}
        {life.parts.filter((p) => p.key === "tokenizer").map(source)}
      </>
    );
  if (block.id === "mmproj")
    return about(
      block.label,
      <>
        {amount && `${amount}. `}
        {MMPROJ}
      </>,
    );
  if (block.id === "draft" || (block.id === "mtp" && family === "llm")) {
    const drafts = catalog.cards.filter((c) => c.family === "draft");
    const any =
      drafts.length || info?.drafts?.length || card.builtin_draft || card.draft;
    return (
      <>
        {about(
          block.id === "mtp" ? "Draft layers" : "Draft model",
          block.id === "mtp"
            ? `${amount ? amount + " inside the checkpoint. " : ""}They can guess ahead for the language model, so a separate draft model is optional.`
            : "It guesses several words ahead and the language model checks them, which makes replies faster without changing them.",
        )}
        {any ? (
          <SpeculationFields
            card={card}
            patch={patch}
            drafts={drafts}
            builtins={info?.drafts ?? []}
          />
        ) : (
          <EmptyNote
            text="There are no draft cards in the library yet."
            action="Find a draft model"
            onClick={find && (() => find("draft"))}
          />
        )}
        {parts("Draft").map(source)}
      </>
    );
  }
  if (block.id === "adapter") {
    const loras = catalog.cards.filter((c) => c.family === "lora");
    return (
      <>
        {about(
          "Adapters",
          "A LoRA adapter changes how a model writes without replacing its weights. Requests pick one with model:adapter.",
        )}
        {loras.length ? (
          <AdapterFields
            key={savedKey}
            card={card}
            patch={patch}
            commit={commit}
            loras={loras}
          />
        ) : (
          <EmptyNote
            text="There are no LoRA cards in the library yet."
            action="Find an adapter"
            onClick={find && (() => find("lora"))}
          />
        )}
        {parts("LoRA adapter").map(source)}
      </>
    );
  }
  if (block.id === "host" && !attach)
    return about(
      block.label,
      `Once it’s in your library, you can attach it to a text model from its page.`,
    );
  if (block.id === "host")
    return (
      <>
        {about(
          block.label,
          family === "draft"
            ? "Text models that speculate with this draft. Each loads it the next time it’s deployed."
            : "Text models that load this adapter. Each loads it the next time it’s deployed.",
        )}
        {life.attachedTo.map((c) => (
          <div className="source" key={c.id}>
            <div className="stack tight grow">
              <button
                type="button"
                className="link strong"
                onClick={() => open?.(c)}
              >
                {c.name}
              </button>
              <span className="code muted wrap">{c.repo}</span>
            </div>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => attach?.(c, false)}
            >
              Detach
            </Button>
          </div>
        ))}
        <Attach
          targets={catalog.cards.filter(
            (c) => familyOf(c.family) === "llm" && !life.attachedTo.includes(c),
          )}
          draft={family === "draft"}
          busy={busy}
          catalog={catalog}
          attach={(c) => attach?.(c, true)}
        />
      </>
    );
  if (block.id === "other")
    return about(
      block.label,
      `${amount ? amount + " in" : "In"} the ${box} that MindCluster doesn’t recognize. It downloads with the rest.`,
    );
  return about(
    block.label,
    `${amount ? amount + " inside" : "Inside"} the ${box}, so it downloads and loads with the ${shape.main.label.toLowerCase()}. It can’t be swapped on its own.`,
  );
}

function EmptyNote({
  text,
  action,
  onClick,
}: {
  text: string;
  action: string;
  onClick?: () => void;
}) {
  return (
    <div className="row">
      <span className="muted">{text}</span>
      {onClick && (
        <Button size="sm" onClick={onClick}>
          {action}
        </Button>
      )}
    </div>
  );
}

function Attach({
  targets,
  draft,
  busy,
  catalog,
  attach,
}: {
  targets: ModelCard[];
  draft: boolean;
  busy?: boolean;
  catalog: Catalog;
  attach: (c: ModelCard) => void;
}) {
  const [choice, pick] = useState("");
  const target = targets.find((c) => c.id === choice);
  const name = (id?: string) =>
    catalog.cards.find((c) => c.id === id)?.name ?? id;
  if (!targets.length)
    return (
      <p className="muted">
        {draft
          ? "Every text model already uses it, or there are none yet."
          : "Every text model already loads it, or there are none yet."}
      </p>
    );
  return (
    <div className="row">
      <select
        className="in card-attach"
        aria-label="Card to attach to"
        value={choice}
        onChange={(e) => pick(e.target.value)}
      >
        <option value="">Choose a card</option>
        {targets.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
            {draft && c.draft ? ` (replaces ${name(c.draft)})` : ""}
          </option>
        ))}
      </select>
      <Button
        disabled={busy || !target}
        onClick={() => target && attach(target)}
      >
        Attach
      </Button>
    </div>
  );
}
