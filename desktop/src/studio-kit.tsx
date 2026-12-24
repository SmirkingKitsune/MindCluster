// What every studio shares: its header and branches, the model picker, the
// planned panel, the take an output panel shows, and seeds.
import { useEffect, useId, useState } from "react";
import { ArrowLeft, ArrowUpRight, Dices } from "lucide-react";
import type { App } from "./data";
import { Button, Field, Working } from "./ui";
import { branchKey, type Branch, type Studio } from "./studios";
import "./studio.css";

// What a speech model takes, read from its pipeline at launch. kind: "music" for
// a model that makes songs. fields: the request fields it accepts, null for all.
// voices: the voices it names; empty when it speaks only in its default voice or
// an uploaded one; null when it names none.
export type Speech = {
  kind?: string;
  fields: string[] | null;
  voices: string[] | null;
};
// What an image model runs and its own defaults, read from its pipeline at
// launch. tasks: T2I makes an image from text, I2I changes one, TI2I does either.
// The rest are null where the pipeline sets none.
export type ImageOptions = {
  tasks: string[];
  steps: number | null;
  guidance: number | null;
  true_cfg: number | null;
  width: number | null;
  height: number | null;
};
export type Model = {
  id: string;
  endpoints: string[];
  availability: string;
  speech?: Speech;
  image_options?: ImageOptions;
};

// A list item's name: the start of what was said.
export const brief = (text: string) =>
  text.length > 80 ? text.slice(0, 79).trimEnd() + "…" : text;

// Models make the same take for the same seed, so studios pick a new one unless
// asked to repeat a take. Kept within what JSON numbers carry exactly.
export const randomSeed = () => Math.floor(Math.random() * 2 ** 31);

// The seed a request sends: the one given, else a new one.
export function seedFrom(text: string) {
  const seed = text.trim() ? Number(text) : randomSeed();
  if (!(Number.isSafeInteger(seed) && seed >= 0))
    throw Error("The seed must be a whole number of 0 or more.");
  return seed;
}

// The studio's name and what it does, then its branches, named as on Home, with
// what each takes in and makes.
export function StudioHead({
  studio,
  branch,
  choose,
  go,
}: {
  studio: Studio;
  branch: string;
  choose: (id: string) => void;
  go: App["go"];
}) {
  return (
    <>
      <header className="studio-head stack tight">
        <Button
          variant="ghost"
          className="studio-back"
          onClick={() => go("Home")}
        >
          <ArrowLeft size={15} />
          Studios
        </Button>
        <h1 className="display">{studio.label}</h1>
        <p className="muted">{studio.about}</p>
      </header>
      <nav className="studio-branches" aria-label={`${studio.label} branches`}>
        {studio.branches.map((b) => (
          <button
            key={b.id}
            type="button"
            className="studio-branch"
            aria-current={b.id === branch ? "page" : undefined}
            aria-describedby={`${studio.id}-${b.id}-flow`}
            onClick={() => choose(b.id)}
          >
            <span className="studio-branch-name">{b.label}</span>
            <span
              className="studio-branch-flow"
              id={`${studio.id}-${b.id}-flow`}
              aria-hidden="true"
            >
              {b.view ? (
                <>
                  {b.input} <span className="studio-arrow">→</span> {b.output}
                </>
              ) : (
                <>Planned</>
              )}
            </span>
          </button>
        ))}
      </nav>
    </>
  );
}

export function Planned({
  studio,
  branch,
  go,
}: {
  studio: Studio;
  branch: Branch;
  go: App["go"];
}) {
  return (
    <section className="studio-planned stack">
      <h2 className="title">{branch.label} is planned</h2>
      <p>{branch.about}</p>
      <div>
        <Button
          onClick={() => go("Library", { family: branchKey(studio, branch) })}
        >
          Model cards
          <ArrowUpRight size={15} />
        </Button>
      </div>
    </section>
  );
}

// The models the gateway serves on an endpoint that also fit, ready ones first.
export function useModels(
  models: Model[] | undefined,
  endpoint: string,
  fits: (m: Model) => boolean = () => true,
) {
  const fit = (models ?? []).filter(
    (m) => m.endpoints.includes(endpoint) && fits(m),
  );
  const rank = (m: Model) => (m.availability === "ready" ? 0 : 1);
  return fit.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

// Chooses among those models, keeping the choice while it's still served. With
// none, says what to deploy and opens the library filtered to the branch.
export function ModelPicker({
  models,
  endpoint,
  fits,
  value,
  set,
  empty,
  library,
  go,
}: {
  models: Model[] | undefined;
  endpoint: string;
  fits?: (m: Model) => boolean;
  value: string;
  set: (id: string) => void;
  // What to say when no model fits, and the branch key to filter the library by.
  empty: string;
  library: string;
  go: App["go"];
}) {
  const fit = useModels(models, endpoint, fits);
  const chosen = fit.some((m) => m.id === value) ? value : (fit[0]?.id ?? "");
  useEffect(() => {
    if (chosen !== value) set(chosen);
  }, [chosen, value]);
  if (!models) return <Working>Finding models</Working>;
  if (!fit.length)
    return (
      <div className="studio-empty stack">
        <p>{empty}</p>
        <div>
          <Button onClick={() => go("Library", { family: library })}>
            Model cards
            <ArrowUpRight size={15} />
          </Button>
        </div>
      </div>
    );
  return (
    <Field label="Model">
      <select
        className="in"
        value={chosen}
        onChange={(e) => set(e.target.value)}
      >
        {fit.map((m) => (
          <option key={m.id} value={m.id}>
            {m.id}
            {m.availability === "sleeping"
              ? " (asleep, wakes when used)"
              : m.availability === "loading"
                ? " (loading)"
                : ""}
          </option>
        ))}
      </select>
    </Field>
  );
}

// The take an output panel shows: the chosen one, else the newest.
export function useChosen<T extends { id: string }>(takes: T[]) {
  const [chosen, choose] = useState("");
  const current = takes.find((t) => t.id === chosen) ?? takes[0];
  return [current, choose] as const;
}

// A seed to repeat a take, with a button that picks one.
export function SeedField({
  value,
  set,
  note,
}: {
  value: string;
  set: (seed: string) => void;
  note: string;
}) {
  const noted = useId();
  return (
    <div className="stack tight">
      <div className="studio-seed-row">
        <Field label="Seed">
          <input
            className="in studio-seed"
            type="number"
            min="0"
            step="1"
            value={value}
            placeholder="New each time"
            aria-describedby={noted}
            onChange={(e) => set(e.target.value)}
          />
        </Field>
        <Button
          aria-label="Pick a seed"
          title="Pick a seed"
          onClick={() => set(String(randomSeed()))}
        >
          <Dices size={15} />
        </Button>
      </div>
      <span className="studio-note muted" id={noted}>
        {note}
      </span>
    </div>
  );
}
