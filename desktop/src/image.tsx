import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ArrowUp,
  ImagePlus,
  Link2,
  Link2Off,
  Minus,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { call, poll, reason, type App } from "./data";
import { Button, Field, Working } from "./ui";
import { STUDIOS } from "./studios";
import {
  ModelPicker,
  Planned,
  SeedField,
  StudioHead,
  brief,
  seedFrom,
  useChosen,
  type ImageOptions,
  type Model,
} from "./studio-kit";
import { clock } from "./wave";
import "./image.css";

const studio = STUDIOS.find((s) => s.id === "image")!;
const CREATE = "/v1/images/generations";
const EDIT = "/v1/images/edits";
// Pipelines work in steps of 16 pixels, and the gateway's replies stay small
// enough at these sizes and counts.
const STEP = 16;
const SMALLEST = 256;
const LARGEST = 2048;
const COUNTS = [1, 2, 3, 4];
// Besides the image being changed. Some models take only one image in all.
const REFERENCES = 3;
const ASPECTS: [string, number][] = [
  ["1:1", 1],
  ["4:3", 4 / 3],
  ["3:4", 3 / 4],
  ["3:2", 3 / 2],
  ["2:3", 2 / 3],
  ["16:9", 16 / 9],
  ["9:16", 9 / 16],
];
// Room around the frame when it fits the canvas: its size label sits above it.
const ROOM = { side: 32, top: 40, bottom: 28 };

// An image the studio holds: its bytes for an edit, a URL to show, its size.
type Picture = {
  url: string;
  bytes: Uint8Array;
  type: string;
  width: number;
  height: number;
};
// A made image and how it was made, or an image brought in to edit.
type Take = Picture & {
  id: string;
  made: "create" | "edit" | "brought";
  // What was asked for, or for an image brought in, where it came from.
  prompt: string;
  model?: string;
  negative?: string;
  // The size asked for. An edit that kept its image's size has none.
  size?: [number, number];
  steps?: number;
  guidance?: number;
  trueCfg?: number;
  seed?: number;
  // Which of the images one request made, from 1.
  variant?: number;
  count?: number;
  seconds?: number;
  // The take an edit changed.
  parent?: string;
  // Where an image brought in came from.
  origin?: string;
};
// What a Create or Edit form holds, so a take's settings can go back into it.
type Settings = {
  model: string;
  negative: string;
  steps: string;
  guidance: string;
  trueCfg: string;
  seed: string;
  count: number;
};

let made = 0;
const nextId = () => String(++made);
const snap = (n: number) =>
  Math.min(LARGEST, Math.max(SMALLEST, Math.round(n / STEP) * STEP));
// The size of an aspect at a model's own area.
function sized(ratio: number, options?: ImageOptions | null): [number, number] {
  const area = (options?.width || 1024) * (options?.height || 1024);
  const width = Math.sqrt(area * ratio);
  return [snap(width), snap(width / ratio)];
}
// An image's own shape at no more than a model's area, as an edit of it alone
// comes out. Given more images, the server follows the last one's shape, so an
// edit with references asks for this size.
function kept(image: Picture, options?: ImageOptions | null): [number, number] {
  const area = (options?.width || 1024) * (options?.height || 1024);
  const scale = Math.min(1, Math.sqrt(area / (image.width * image.height)));
  const fit = (n: number) =>
    Math.min(
      LARGEST,
      Math.max(SMALLEST, Math.floor((n * scale) / STEP) * STEP),
    );
  return [fit(image.width), fit(image.height)];
}
const pixels = ([w, h]: [number, number]) => `${w} × ${h}`;
const number = (text: string) =>
  text.trim() && Number.isFinite(Number(text)) ? Number(text) : undefined;
const extension = (type: string) =>
  type === "image/jpeg" ? ".jpg" : type === "image/webp" ? ".webp" : ".png";
// A file name from the start of what was asked for.
const fileName = (take: Take) =>
  (take.prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/-$/, "") || "image") +
  (take.count && take.count > 1 ? `-${take.variant}` : "") +
  extension(take.type);

async function picture(bytes: Uint8Array, type: string): Promise<Picture> {
  const blob = new Blob([bytes as BlobPart], { type });
  const bitmap = await createImageBitmap(blob);
  const { width, height } = bitmap;
  bitmap.close();
  return { url: URL.createObjectURL(blob), bytes, type, width, height };
}

async function png(blob: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvas.convertToBlob({ type: "image/png" });
}

// A file or pasted image as models read it: PNG, JPEG and WebP stay as they
// are, anything else the window can show becomes PNG.
async function bring(file: Blob): Promise<Picture> {
  const kept = ["image/png", "image/jpeg", "image/webp"].includes(file.type);
  const blob = kept ? file : await png(file);
  return picture(new Uint8Array(await blob.arrayBuffer()), blob.type);
}

// What a take's status line says about how it was made.
function recipe(take: Take) {
  if (take.made === "brought") return take.origin ?? "";
  return [
    take.model,
    take.seed !== undefined && `seed ${take.seed}`,
    take.count && take.count > 1 && `${take.variant} of ${take.count}`,
    take.seconds !== undefined && `${take.seconds.toFixed(1)} s`,
  ]
    .filter(Boolean)
    .join(", ");
}

export function ImageStudio({
  go,
  active,
  branch: wanted,
  visit,
}: Pick<App, "go"> & { active: boolean; branch?: string; visit: number }) {
  const [branch, setBranch] = useState(wanted ?? "create");
  const [models, setModels] = useState<Model[]>();
  const [created, setCreated] = useState<Take[]>([]);
  const [edited, setEdited] = useState<Take[]>([]);
  const [sent, setSent] = useState("");
  const [seen, see] = useState(visit);
  if (visit !== seen) {
    see(visit);
    if (wanted) setBranch(wanted);
  }
  useEffect(() => {
    if (!active) return;
    return poll(
      () => call("models").then((list) => setModels(list?.data ?? [])),
      5000,
    );
  }, [active]);
  const open = studio.branches.find((b) => b.id === branch)!;
  // Each branch holds its own takes, so each frees its own images.
  const drop = (set: (update: (all: Take[]) => Take[]) => void, gone: Take) => {
    URL.revokeObjectURL(gone.url);
    set((all) => all.filter((t) => t !== gone));
  };

  return (
    <div className="page studio image">
      <StudioHead studio={studio} branch={branch} choose={setBranch} go={go} />
      <div className="image-branch" hidden={branch !== "create"}>
        <Create
          models={models}
          go={go}
          shown={active && branch === "create"}
          takes={created}
          add={(takes) => setCreated((all) => [...takes, ...all])}
          remove={(take) => drop(setCreated, take)}
          edit={async (take) => {
            // Edit keeps its own copy, so each branch can let go of its own.
            const copy = await picture(take.bytes, take.type);
            const id = nextId();
            setEdited((all) => [
              {
                ...take,
                ...copy,
                id,
                made: "brought",
                origin: `From Create, ${recipe(take)}`,
              },
              ...all,
            ]);
            setSent(id);
            setBranch("edit");
          }}
        />
      </div>
      <div className="image-branch" hidden={branch !== "edit"}>
        <Edit
          models={models}
          go={go}
          shown={active && branch === "edit"}
          takes={edited}
          sent={sent}
          add={(takes) => setEdited((all) => [...takes, ...all])}
          remove={(take) => drop(setEdited, take)}
        />
      </div>
      {!open.view && <Planned studio={studio} branch={open} go={go} />}
    </div>
  );
}

// The settings both forms share, and their fields under More.
function useSettings() {
  const [model, setModel] = useState("");
  const [negative, setNegative] = useState("");
  const [steps, setSteps] = useState("");
  const [guidance, setGuidance] = useState("");
  const [trueCfg, setTrueCfg] = useState("");
  const [seed, setSeed] = useState("");
  const [count, setCount] = useState(1);
  const [more, setMore] = useState(false);
  const settings: Settings = {
    model,
    negative,
    steps,
    guidance,
    trueCfg,
    seed,
    count,
  };
  // Puts a take's settings back, opening More when any of them is there.
  function reuse(take: Take, models: Model[] | undefined) {
    if (take.model && models?.some((m) => m.id === take.model))
      setModel(take.model);
    setNegative(take.negative ?? "");
    setSteps(take.steps === undefined ? "" : String(take.steps));
    setGuidance(take.guidance === undefined ? "" : String(take.guidance));
    setTrueCfg(take.trueCfg === undefined ? "" : String(take.trueCfg));
    setSeed(take.seed === undefined ? "" : String(take.seed));
    setCount(take.count ?? 1);
    if (take.negative || take.steps || take.guidance || take.seed !== undefined)
      setMore(true);
  }
  // What a request sends from them, and what the take records.
  function request() {
    const seeded = seedFrom(seed);
    const asked = {
      negative: negative.trim() || undefined,
      steps: number(steps),
      guidance: number(guidance),
      trueCfg: number(trueCfg),
      seed: seeded,
      count,
    };
    if (asked.steps !== undefined && !(asked.steps >= 1 && asked.steps <= 200))
      throw Error("Steps must be between 1 and 200.");
    return {
      asked,
      fields: {
        model,
        negative_prompt: asked.negative,
        num_inference_steps: asked.steps,
        guidance_scale: asked.guidance,
        true_cfg_scale: asked.trueCfg,
        seed: seeded,
        n: count,
      },
    };
  }
  return {
    settings,
    setModel,
    reuse,
    request,
    fields: (options: ImageOptions | null | undefined) => (
      <SettingsFields
        settings={settings}
        options={options}
        more={more}
        setMore={setMore}
        set={{
          setNegative,
          setSteps,
          setGuidance,
          setTrueCfg,
          setSeed,
          setCount,
        }}
      />
    ),
  };
}

function SettingsFields({
  settings,
  options,
  more,
  setMore,
  set,
}: {
  settings: Settings;
  options: ImageOptions | null | undefined;
  more: boolean;
  setMore: (open: boolean) => void;
  set: Record<
    "setNegative" | "setSteps" | "setGuidance" | "setTrueCfg" | "setSeed",
    (value: string) => void
  > & { setCount: (n: number) => void };
}) {
  const noted = useId();
  const fallback = (value: number | null | undefined) =>
    value === null || value === undefined ? "Model default" : String(value);
  return (
    <>
      <div className="stack tight">
        <span className="field-label" id={noted + "-count"}>
          Images
        </span>
        <div
          className="image-segments"
          role="group"
          aria-labelledby={noted + "-count"}
        >
          {COUNTS.map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={settings.count === n}
              className="image-segment"
              onClick={() => set.setCount(n)}
            >
              {n}
            </button>
          ))}
        </div>
      </div>
      <details
        className="image-more"
        open={more}
        onToggle={(e) => setMore(e.currentTarget.open)}
      >
        <summary>More settings</summary>
        <div className="stack wide">
          <div className="image-fields">
            <Field label="Steps">
              <input
                className="in"
                type="number"
                min="1"
                max="200"
                step="1"
                value={settings.steps}
                placeholder={fallback(options?.steps)}
                onChange={(e) => set.setSteps(e.target.value)}
              />
            </Field>
            <Field label="Guidance">
              <input
                className="in"
                type="number"
                min="0"
                step="0.1"
                value={settings.guidance}
                placeholder={fallback(options?.guidance)}
                onChange={(e) => set.setGuidance(e.target.value)}
              />
            </Field>
            {options?.true_cfg != null && (
              <Field label="True CFG">
                <input
                  className="in"
                  type="number"
                  min="0"
                  step="0.1"
                  value={settings.trueCfg}
                  placeholder={String(options.true_cfg)}
                  onChange={(e) => set.setTrueCfg(e.target.value)}
                />
              </Field>
            )}
          </div>
          <div className="stack tight">
            <Field label="Avoid">
              <textarea
                className="in"
                rows={2}
                value={settings.negative}
                placeholder="Blurry, text, extra fingers, for example"
                aria-describedby={noted + "-avoid"}
                onChange={(e) => set.setNegative(e.target.value)}
              />
            </Field>
            <span className="studio-note muted" id={noted + "-avoid"}>
              Only models that use guidance read this.
            </span>
          </div>
          <SeedField
            value={settings.seed}
            set={set.setSeed}
            note="The same seed and settings make the same image."
          />
        </div>
      </details>
    </>
  );
}

// A run takes GPU time, so Enter in a settings field doesn't start one.
function keepEnter(e: KeyboardEvent<HTMLFormElement>) {
  if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT")
    e.preventDefault();
}

// A side of the size. What's typed stays as typed while the field has focus,
// and counts once it's in range; leaving the field snaps it to a size the
// pipeline takes.
function Dimension({
  value,
  set,
}: {
  value: number;
  set: (n: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      className="in"
      type="number"
      min={SMALLEST}
      max={LARGEST}
      step={STEP}
      value={draft ?? value}
      onFocus={() => setDraft(String(value))}
      onChange={(e) => {
        setDraft(e.target.value);
        const n = Number(e.target.value);
        if (n >= SMALLEST && n <= LARGEST) set(n);
      }}
      onBlur={() => {
        const n = Number(draft);
        if (draft?.trim() && n > 0 && n !== value) set(snap(n));
        setDraft(null);
      }}
    />
  );
}

// Ticks once a second while `busy`, for an elapsed time.
function useElapsed(busy: boolean) {
  const [started, setStarted] = useState(0);
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const at = Date.now();
    setStarted(at);
    setNow(at);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [busy]);
  return busy ? (now - started) / 1000 : 0;
}

function Create({
  models,
  go,
  shown,
  takes,
  add,
  remove,
  edit,
}: {
  models: Model[] | undefined;
  go: App["go"];
  shown: boolean;
  takes: Take[];
  add: (takes: Take[]) => void;
  remove: (take: Take) => void;
  edit: (take: Take) => void;
}) {
  const form = useSettings();
  const { model } = form.settings;
  const options = models?.find((m) => m.id === model)?.image_options;
  const [prompt, setPrompt] = useState("");
  const [aspect, setAspect] = useState<string | null>("1:1");
  const [custom, setCustom] = useState<[number, number]>([1024, 1024]);
  const [locked, setLocked] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [current, choose] = useChosen(takes);
  const elapsed = useElapsed(busy);
  const ratio = ASPECTS.find(([name]) => name === aspect)?.[1];
  // The size the frame shows and the request asks for.
  const size: [number, number] = ratio
    ? sized(ratio, options)
    : [snap(custom[0]), snap(custom[1])];
  // Before anything is made, and while making, the frame is the size asked for.
  const showing = busy || !current ? undefined : current;
  const ready = !!model && !!prompt.trim() && !busy;

  function resize(side: 0 | 1, value: number) {
    const next: [number, number] = [...size];
    next[side] = value;
    if (locked) {
      const kept = size[0] / size[1];
      next[1 - side] = side === 0 ? value / kept : value * kept;
    }
    setCustom(next);
    setAspect(null);
  }

  async function create(event?: FormEvent) {
    event?.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError("");
    try {
      const { asked, fields } = form.request();
      const said = prompt.trim();
      const started = performance.now();
      const reply = await call("image", {
        ...fields,
        prompt: said,
        width: size[0],
        height: size[1],
      });
      const seconds = (performance.now() - started) / 1000;
      const images: { data: Uint8Array; type: string }[] = reply.images;
      if (!images.length) throw Error("The model sent back no image.");
      const made = await Promise.all(
        images.map(async (image, i) => ({
          ...(await picture(image.data, image.type)),
          id: nextId(),
          made: "create" as const,
          prompt: said,
          model,
          negative: asked.negative,
          size,
          steps: asked.steps,
          guidance: asked.guidance,
          trueCfg: asked.trueCfg,
          seed: asked.seed,
          variant: i + 1,
          count: images.length,
          seconds,
        })),
      );
      add(made);
      choose(made[0].id);
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="image-work">
      <form
        className="image-rail"
        noValidate
        onSubmit={create}
        onKeyDown={keepEnter}
      >
        <div className="image-rail-body stack wide">
          <ModelPicker
            models={models}
            endpoint={CREATE}
            value={model}
            set={form.setModel}
            empty="No deployed model can create images yet. Deploy an image model, such as FLUX.2 Klein, to use Create."
            library="image/create"
            go={go}
          />
          <Field label="Prompt">
            <textarea
              className="in prose image-prompt"
              rows={6}
              value={prompt}
              placeholder="A lighthouse on a basalt cliff at dusk, long exposure, for example"
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) create();
              }}
            />
          </Field>
          <div className="stack tight">
            <span className="field-label" id="image-size-label">
              Size
            </span>
            <div
              className="image-aspects"
              role="group"
              aria-labelledby="image-size-label"
            >
              {ASPECTS.map(([name]) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={aspect === name}
                  className="image-aspect"
                  onClick={() => setAspect(name)}
                >
                  {name}
                </button>
              ))}
            </div>
            <div className="image-dimensions">
              <Field label="Width">
                <Dimension value={size[0]} set={(n) => resize(0, n)} />
              </Field>
              <button
                type="button"
                className="image-lock"
                aria-pressed={locked}
                aria-label="Keep the shape"
                title="Keep the shape"
                onClick={() => setLocked(!locked)}
              >
                {locked ? <Link2 size={15} /> : <Link2Off size={15} />}
              </button>
              <Field label="Height">
                <Dimension value={size[1]} set={(n) => resize(1, n)} />
              </Field>
            </div>
          </div>
          {form.fields(options)}
        </div>
        <div className="image-rail-foot">
          {error && (
            <p className="bad" role="alert">
              {error}
            </p>
          )}
          <div className="row">
            <Button type="submit" variant="primary" disabled={!ready}>
              {busy ? "Creating" : "Create"}
            </Button>
            {busy ? (
              <Working>Waiting for the model</Working>
            ) : (
              <span className="studio-note muted">
                <kbd>Ctrl</kbd> <kbd>Enter</kbd>
              </span>
            )}
          </div>
        </div>
      </form>
      <Stage
        take={showing}
        frame={showing ? [showing.width, showing.height] : size}
        busy={busy}
        working={`Creating ${form.settings.count === 1 ? "an image" : `${form.settings.count} images`}`}
        elapsed={elapsed}
        shown={shown}
        empty={
          <p>
            Describe a picture and choose Create. The frame is the size you’ll
            get. Images stay here until you close MindCluster.
          </p>
        }
        actions={
          current && (
            <>
              <Button size="sm" onClick={() => edit(current)} disabled={busy}>
                Send to Edit
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setPrompt(current.prompt);
                  if (current.size) {
                    setCustom(current.size);
                    setAspect(
                      ASPECTS.find(
                        ([, r]) =>
                          pixels(sized(r, options)) === pixels(current.size!),
                      )?.[0] ?? null,
                    );
                  }
                  form.reuse(current, models);
                }}
              >
                Reuse settings
              </Button>
            </>
          )
        }
        remove={current && !busy ? () => remove(current) : undefined}
      />
      <Takes takes={takes} current={current} choose={choose} />
    </div>
  );
}

function Edit({
  models,
  go,
  shown,
  takes,
  sent,
  add,
  remove,
}: {
  models: Model[] | undefined;
  go: App["go"];
  shown: boolean;
  takes: Take[];
  sent: string;
  add: (takes: Take[]) => void;
  remove: (take: Take) => void;
}) {
  const form = useSettings();
  const { model } = form.settings;
  const options = models?.find((m) => m.id === model)?.image_options;
  const [instruction, setInstruction] = useState("");
  const [references, setReferences] = useState<(Picture & { id: string })[]>(
    [],
  );
  const [size, setSize] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [current, choose] = useChosen(takes);
  const [compare, setCompare] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const extra = useRef<HTMLInputElement>(null);
  const elapsed = useElapsed(busy);
  const parent = current?.parent
    ? takes.find((t) => t.id === current.parent)
    : undefined;
  const ready = !!model && !!current && !!instruction.trim() && !busy;
  // Whatever arrives from Create opens on the canvas.
  useEffect(() => {
    if (sent) choose(sent);
  }, [sent]);
  useEffect(() => {
    if (!parent) setCompare(false);
  }, [parent]);

  async function load(files: ArrayLike<File> | undefined) {
    const images = Array.from(files ?? []).filter((f) =>
      f.type.startsWith("image/"),
    );
    if (!images.length) return;
    setError("");
    try {
      const brought = await Promise.all(
        images.map(async (file) => ({
          ...(await bring(file)),
          id: nextId(),
          made: "brought" as const,
          ...(file.name && file.name !== "image.png"
            ? { prompt: file.name, origin: "From a file" }
            : { prompt: "Pasted image", origin: "Pasted" }),
        })),
      );
      add(brought);
      choose(brought[0].id);
    } catch {
      setError("That image couldn’t be read. Choose a PNG, JPEG or WebP file.");
    }
  }

  async function refer(files: ArrayLike<File> | undefined) {
    const images = Array.from(files ?? []).filter((f) =>
      f.type.startsWith("image/"),
    );
    const room = REFERENCES - references.length;
    if (!images.length || room <= 0) return;
    try {
      const added = await Promise.all(
        images
          .slice(0, room)
          .map(async (file) => ({ ...(await bring(file)), id: nextId() })),
      );
      setReferences((all) => [...all, ...added]);
    } catch {
      setError("That image couldn’t be read. Choose a PNG, JPEG or WebP file.");
    }
  }

  // An image pasted anywhere while Edit is open becomes the image to change.
  useEffect(() => {
    if (!shown) return;
    const paste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []).filter((f) =>
        f.type.startsWith("image/"),
      );
      if (!files.length) return;
      e.preventDefault();
      load(files.slice(0, 1));
    };
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, [shown]);
  async function change(event?: FormEvent) {
    event?.preventDefault();
    if (!ready || !current) return;
    setBusy(true);
    setError("");
    setCompare(false);
    try {
      const { asked, fields } = form.request();
      const said = instruction.trim();
      const source = current;
      const asking = size
        ? (size.split("x").map(Number) as [number, number])
        : undefined;
      const sending =
        asking ?? (references.length ? kept(source, options) : undefined);
      const started = performance.now();
      const reply = await call("image-edit", {
        ...fields,
        prompt: said,
        size: sending && `${sending[0]}x${sending[1]}`,
        files: [source, ...references].map((p, i) => ({
          name: `image-${i + 1}${extension(p.type)}`,
          type: p.type,
          data: p.bytes,
        })),
      });
      const seconds = (performance.now() - started) / 1000;
      const images: { data: Uint8Array; type: string }[] = reply.images;
      if (!images.length) throw Error("The model sent back no image.");
      const made = await Promise.all(
        images.map(async (image, i) => ({
          ...(await picture(image.data, image.type)),
          id: nextId(),
          made: "edit" as const,
          prompt: said,
          model,
          negative: asked.negative,
          size: asking,
          steps: asked.steps,
          guidance: asked.guidance,
          trueCfg: asked.trueCfg,
          seed: asked.seed,
          variant: i + 1,
          count: images.length,
          seconds,
          parent: source.id,
        })),
      );
      add(made);
      choose(made[0].id);
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }

  const presets = ASPECTS.slice(0, 7).map(
    ([name, r]) => [name, sized(r, options)] as const,
  );
  return (
    <div className="image-work">
      <form
        className="image-rail"
        noValidate
        onSubmit={change}
        onKeyDown={keepEnter}
      >
        <div className="image-rail-body stack wide">
          <ModelPicker
            models={models}
            endpoint={EDIT}
            value={model}
            set={form.setModel}
            empty="No deployed model can edit images yet. Deploy an image editing model, such as Qwen Image Edit 2511 or FLUX.2 Klein, to use Edit."
            library="image/edit"
            go={go}
          />
          <div className="stack tight">
            <span className="field-label" id="image-references-label">
              References
            </span>
            <div
              className="image-references"
              role="group"
              aria-labelledby="image-references-label"
              aria-describedby="image-references-note"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                refer(e.dataTransfer.files);
              }}
            >
              {references.map((r, i) => (
                <div key={r.id} className="image-reference">
                  <img src={r.url} alt={`Reference ${i + 1}`} />
                  <button
                    type="button"
                    className="image-reference-remove"
                    aria-label={`Remove reference ${i + 1}`}
                    onClick={() => {
                      URL.revokeObjectURL(r.url);
                      setReferences((all) => all.filter((x) => x !== r));
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
              {references.length < REFERENCES && (
                <button
                  type="button"
                  className="image-reference-add"
                  aria-label="Add a reference image"
                  title="Add a reference image"
                  onClick={() => extra.current?.click()}
                >
                  <ImagePlus size={16} />
                </button>
              )}
            </div>
            <input
              ref={extra}
              type="file"
              accept="image/*"
              multiple
              hidden
              aria-label="Reference images"
              onChange={(e) => {
                refer(e.target.files ?? undefined);
                e.target.value = "";
              }}
            />
            <span className="studio-note muted" id="image-references-note">
              Other images the edit can draw on, such as a face or a product.
              Some models read only the image being changed.
            </span>
          </div>
          <Field label="Size">
            <select
              className="in"
              value={size}
              onChange={(e) => setSize(e.target.value)}
            >
              <option value="">Same as the image</option>
              {presets.map(([name, s]) => (
                <option key={name} value={`${s[0]}x${s[1]}`}>
                  {name}, {pixels(s)}
                </option>
              ))}
            </select>
          </Field>
          {form.fields(options)}
        </div>
        <input
          ref={picker}
          type="file"
          accept="image/*"
          hidden
          aria-label="Image to edit"
          onChange={(e) => {
            load(e.target.files ?? undefined);
            e.target.value = "";
          }}
        />
        {current && (
          <div className="image-rail-foot">
            <div className="row">
              <Button size="sm" onClick={() => picker.current?.click()}>
                <ImagePlus size={14} />
                Choose another image
              </Button>
              <span className="studio-note muted">or paste one</span>
            </div>
          </div>
        )}
      </form>
      <Stage
        take={current}
        frame={current ? [current.width, current.height] : undefined}
        before={compare ? parent : undefined}
        busy={busy}
        working="Editing"
        elapsed={elapsed}
        shown={shown}
        onFiles={(files) => load(Array.from(files).slice(0, 1))}
        empty={
          <div className="stack">
            <p>
              Drop an image here, paste one, or choose a file. Images you send
              from Create open here too.
            </p>
            <div>
              <Button size="sm" onClick={() => picker.current?.click()}>
                <ImagePlus size={14} />
                Choose an image
              </Button>
            </div>
          </div>
        }
        actions={
          current &&
          current.made === "edit" && (
            <Button
              size="sm"
              onClick={() => {
                setInstruction(current.prompt);
                setSize(
                  current.size ? `${current.size[0]}x${current.size[1]}` : "",
                );
                form.reuse(current, models);
                if (parent) choose(parent.id);
              }}
              disabled={busy}
            >
              Reuse settings
            </Button>
          )
        }
        tools={
          parent && (
            <button
              type="button"
              className="image-tool"
              aria-pressed={compare}
              onClick={() => setCompare(!compare)}
              disabled={busy}
            >
              Compare
            </button>
          )
        }
        remove={current && !busy ? () => remove(current) : undefined}
        bar={
          <form className="image-instruct" noValidate onSubmit={change}>
            <label className="image-instruct-field">
              <span className="image-hidden">Describe the edit</span>
              <textarea
                className="in"
                rows={1}
                value={instruction}
                placeholder={
                  current
                    ? "Describe the edit: make it dusk, put a cat on the sofa…"
                    : "Bring in an image first"
                }
                disabled={!current}
                onChange={(e) => setInstruction(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    change();
                  }
                }}
              />
            </label>
            <Button type="submit" variant="primary" disabled={!ready}>
              <ArrowUp size={15} />
              {busy ? "Editing" : "Edit"}
            </Button>
          </form>
        }
        error={error}
      />
      <Takes takes={takes} current={current} choose={choose} />
    </div>
  );
}

// The canvas and what sits around it: the open take's name and actions above,
// its zoom and how it was made below.
function Stage({
  take,
  frame,
  before,
  busy,
  working,
  elapsed,
  shown,
  empty,
  actions,
  tools,
  remove,
  bar,
  error,
  onFiles,
}: {
  take: Take | undefined;
  // The frame's size in pixels: the open image's, or the size asked for.
  frame: [number, number] | undefined;
  before?: Take;
  busy: boolean;
  working: string;
  elapsed: number;
  shown: boolean;
  empty: ReactNode;
  actions?: ReactNode;
  tools?: ReactNode;
  remove?: () => void;
  bar?: ReactNode;
  error?: string;
  onFiles?: (files: FileList) => void;
}) {
  const zoom = useZoom(frame, take?.id ?? "");
  const [over, setOver] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const scale = Math.round(zoom.scale * 100);

  async function copy(t: Take) {
    const blob = new Blob([t.bytes as BlobPart], { type: t.type });
    await navigator.clipboard.write([
      new ClipboardItem({
        "image/png": t.type === "image/png" ? blob : await png(blob),
      }),
    ]);
    setCopied(true);
  }

  return (
    <section
      className="image-stage"
      aria-label="Canvas"
      data-over={over}
      onDragOver={
        onFiles &&
        ((e) => {
          e.preventDefault();
          setOver(true);
        })
      }
      onDragLeave={onFiles && (() => setOver(false))}
      onDrop={
        onFiles &&
        ((e) => {
          e.preventDefault();
          setOver(false);
          onFiles(e.dataTransfer.files);
        })
      }
    >
      <header className="image-take-bar">
        {take ? (
          <>
            <p className="image-take-title" title={take.prompt}>
              {brief(take.prompt)}
            </p>
            <div className="row image-take-actions">
              <a
                className="lt-btn lt-btn-secondary lt-btn-sm"
                href={take.url}
                download={fileName(take)}
              >
                Save
              </a>
              <Button size="sm" onClick={() => copy(take)}>
                {copied ? "Copied" : "Copy image"}
              </Button>
              {actions}
              {remove && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="image-icon-button"
                  onClick={remove}
                  aria-label="Remove"
                  title="Remove"
                >
                  <Trash2 size={14} />
                </Button>
              )}
            </div>
          </>
        ) : (
          <p className="image-take-title muted">Canvas</p>
        )}
      </header>
      <Matte
        zoom={zoom}
        frame={frame}
        take={take}
        before={before}
        busy={busy}
        shown={shown}
      >
        {busy ? (
          <p className="image-working" role="status">
            {working}
            {/* Announced once, not every second. */}
            <span aria-hidden="true">{clock(elapsed)}</span>
          </p>
        ) : (
          !take && <div className="image-empty">{empty}</div>
        )}
      </Matte>
      {error && (
        <p className="bad image-error" role="alert">
          {error}
        </p>
      )}
      {bar}
      <footer className="image-status">
        <div className="image-zoom" role="group" aria-label="Zoom">
          <button
            type="button"
            className="image-tool"
            aria-pressed={zoom.fit}
            disabled={!frame}
            onClick={zoom.toFit}
            title="Fit (F)"
          >
            Fit
          </button>
          <button
            type="button"
            className="image-tool"
            aria-pressed={!zoom.fit && scale === 100}
            disabled={!frame}
            onClick={() => zoom.zoomTo(1)}
            title="Actual size (1)"
          >
            100%
          </button>
          <span className="image-divider" aria-hidden="true" />
          <button
            type="button"
            className="image-tool image-tool-icon"
            aria-label="Zoom out"
            title="Zoom out (−)"
            disabled={!frame}
            onClick={() => zoom.zoomTo(zoom.scale / 1.25)}
          >
            <Minus size={14} />
          </button>
          <output className="image-readout" aria-label="Zoom level">
            {frame ? `${scale}%` : ""}
          </output>
          <button
            type="button"
            className="image-tool image-tool-icon"
            aria-label="Zoom in"
            title="Zoom in (+)"
            disabled={!frame}
            onClick={() => zoom.zoomTo(zoom.scale * 1.25)}
          >
            <Plus size={14} />
          </button>
          {tools && (
            <>
              <span className="image-divider" aria-hidden="true" />
              {tools}
            </>
          )}
        </div>
        <p className="image-recipe">
          {take && !busy && <span>{recipe(take)}</span>}
          {frame && <span className="image-readout">{pixels(frame)}</span>}
        </p>
      </footer>
    </section>
  );
}

// Zoom and pan for the canvas. Fit shows the whole frame; any other scale is
// kept as chosen, around the point under the pointer.
function useZoom(frame: [number, number] | undefined, resetKey: string) {
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [fit, setFit] = useState(true);
  const [chosen, setChosen] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [w, h] = frame ?? [0, 0];
  const room = {
    w: Math.max(1, box.w - 2 * ROOM.side),
    h: Math.max(1, box.h - ROOM.top - ROOM.bottom),
  };
  const fitScale = w && h ? Math.min(room.w / w, room.h / h) : 1;
  const scale = fit ? fitScale : chosen;
  const observer = useRef<ResizeObserver | null>(null);
  const observe = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    if (!el) return;
    observer.current = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setBox((b) =>
        b.w === width && b.h === height ? b : { w: width, h: height },
      );
    });
    observer.current.observe(el);
  }, []);
  const toFit = () => {
    setFit(true);
    setOffset({ x: 0, y: 0 });
  };
  // Another image, or another size asked for, fits again.
  useEffect(toFit, [resetKey, w, h]);
  // `around` is a point relative to the frame's resting center.
  const zoomTo = (next: number, around = { x: 0, y: 0 }) => {
    const to = Math.min(8, Math.max(0.05, next));
    setOffset((o) => ({
      x: around.x - (around.x - o.x) * (to / scale),
      y: around.y - (around.y - o.y) * (to / scale),
    }));
    setChosen(to);
    setFit(false);
  };
  return { box, fit, scale, offset, setOffset, observe, toFit, zoomTo };
}

function Matte({
  zoom,
  frame,
  take,
  before,
  busy,
  shown,
  children,
}: {
  zoom: ReturnType<typeof useZoom>;
  frame: [number, number] | undefined;
  take: Take | undefined;
  before?: Take;
  busy: boolean;
  shown: boolean;
  children: ReactNode;
}) {
  const matte = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const { observe } = zoom;
  const attach = useCallback(
    (el: HTMLDivElement | null) => {
      matte.current = el;
      observe(el);
    },
    [observe],
  );
  const [wipe, setWipe] = useState(50);
  const { box, scale, offset } = zoom;
  const center = {
    x: box.w / 2,
    y: ROOM.top + (box.h - ROOM.top - ROOM.bottom) / 2,
  };
  const [w, h] = frame ?? [0, 0];
  const shownW = w * scale;
  const shownH = h * scale;
  const place = {
    left: center.x + offset.x - shownW / 2,
    top: center.y + offset.y - shownH / 2,
    width: shownW,
    height: shownH,
  };
  // The wheel zooms around the pointer. React's wheel listener can't stop the
  // page from scrolling, so this one is the window's own.
  const latest = useRef(zoom);
  latest.current = zoom;
  useEffect(() => {
    const el = matte.current;
    if (!el || !frame) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const z = latest.current;
      const r = el.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015));
      z.zoomTo(z.scale * factor, {
        x: e.clientX - r.left - center.x,
        y: e.clientY - r.top - center.y,
      });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [!!frame, center.x, center.y]);

  return (
    <div
      ref={attach}
      className="image-matte"
      tabIndex={frame ? 0 : -1}
      aria-label={
        frame
          ? "Image view. F fits, 1 shows actual size, plus and minus zoom, arrow keys move."
          : undefined
      }
      onKeyDown={(e) => {
        if (!frame || e.target !== e.currentTarget) return;
        const step = 48;
        const moves: Record<string, [number, number]> = {
          ArrowLeft: [step, 0],
          ArrowRight: [-step, 0],
          ArrowUp: [0, step],
          ArrowDown: [0, -step],
        };
        if (e.key === "f" || e.key === "F") zoom.toFit();
        else if (e.key === "1") zoom.zoomTo(1);
        else if (e.key === "+" || e.key === "=") zoom.zoomTo(scale * 1.25);
        else if (e.key === "-") zoom.zoomTo(scale / 1.25);
        else if (e.key in moves) {
          const [dx, dy] = moves[e.key];
          zoom.setOffset((o) => ({ x: o.x + dx, y: o.y + dy }));
        } else return;
        e.preventDefault();
      }}
      onPointerDown={(e) => {
        const target = e.target as HTMLElement;
        if (!frame || e.button !== 0) return;
        if (target.closest(".image-wipe, button, a, input, textarea")) return;
        drag.current = { x: e.clientX, y: e.clientY };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        const dx = e.clientX - drag.current.x;
        const dy = e.clientY - drag.current.y;
        drag.current = { x: e.clientX, y: e.clientY };
        zoom.setOffset((o) => ({ x: o.x + dx, y: o.y + dy }));
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
    >
      {frame && box.w > 0 && (
        <div
          className="image-frame"
          data-busy={busy}
          data-filled={!!take}
          style={place}
        >
          <span className="image-frame-size" aria-hidden="true">
            {pixels(frame)}
          </span>
          {take && (
            <img
              className="image-after"
              src={take.url}
              alt={take.prompt}
              draggable={false}
              data-sharp={scale >= 2}
              style={before ? { clipPath: `inset(0 0 0 ${wipe}%)` } : undefined}
            />
          )}
          {take && before && (
            <>
              <img
                className="image-before"
                src={before.url}
                alt={`Before: ${before.prompt}`}
                draggable={false}
                style={{ clipPath: `inset(0 ${100 - wipe}% 0 0)` }}
              />
              <span className="image-wipe-tag" data-side="before">
                Before
              </span>
              <span className="image-wipe-tag" data-side="after">
                After
              </span>
              <div
                className="image-wipe"
                role="slider"
                tabIndex={0}
                aria-label="Compare before and after"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(wipe)}
                aria-valuetext={`${Math.round(wipe)}% before`}
                style={{ left: `${wipe}%` }}
                onKeyDown={(e) => {
                  const moves: Record<string, number> = {
                    ArrowLeft: -5,
                    ArrowDown: -5,
                    ArrowRight: 5,
                    ArrowUp: 5,
                  };
                  if (e.key === "Home") setWipe(0);
                  else if (e.key === "End") setWipe(100);
                  else if (e.key in moves)
                    setWipe((x) =>
                      Math.min(100, Math.max(0, x + moves[e.key])),
                    );
                  else return;
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (!e.buttons) return;
                  const r = (
                    e.currentTarget.parentElement as HTMLElement
                  ).getBoundingClientRect();
                  setWipe(
                    Math.min(
                      100,
                      Math.max(0, ((e.clientX - r.left) / r.width) * 100),
                    ),
                  );
                }}
              >
                <span className="image-wipe-grip" aria-hidden="true" />
              </div>
            </>
          )}
          {!take && (
            <svg className="image-frame-line" aria-hidden="true">
              <rect />
            </svg>
          )}
          {take && busy && (
            <svg className="image-frame-line" aria-hidden="true">
              <rect />
            </svg>
          )}
        </div>
      )}
      <div className="image-overlay">{children}</div>
    </div>
  );
}

// Every image this branch holds, newest first. Choosing one opens it.
function Takes({
  takes,
  current,
  choose,
}: {
  takes: Take[];
  current: Take | undefined;
  choose: (id: string) => void;
}) {
  const heading = useId();
  return (
    <section className="image-takes" aria-labelledby={heading}>
      <h2 className="image-takes-title" id={heading}>
        Takes <span className="muted">{takes.length}</span>
      </h2>
      {takes.length > 0 && (
        <ul>
          {takes.map((take) => (
            <li key={take.id}>
              <button
                type="button"
                className="image-thumb"
                aria-current={take === current || undefined}
                aria-label={brief(take.prompt)}
                title={take.prompt}
                data-made={take.made}
                onClick={() => choose(take.id)}
              >
                <img src={take.url} alt="" draggable={false} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
