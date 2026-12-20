import type { ModelCard } from "./data";
import { short, gpuList, size } from "./data";
import { Button, Field, Section, Working } from "./ui";

export type Tuning = {
  preset: string;
  context_length?: number;
  concurrency?: number;
};

type Budget = {
  weights: number;
  adapters: number;
  draft: number;
  kv: number | null;
  overhead: number;
  required: number;
  download: number;
  complete: boolean;
};
export type Candidate = Budget & {
  node: string;
  gpus: number[];
  errors: string[];
  warnings: string[];
  available: number;
  memory_pool: string;
};
export type Placement = {
  card: ModelCard;
  settings: Tuning;
  budget: Budget;
  selected: Candidate | null;
  recommendation: Candidate | null;
  rejected: { node: string; errors: string[] }[];
};
export function PlacementReview({
  card,
  tuning,
  change,
  placement,
  checked,
  pending,
  check,
  apply,
}: {
  card: ModelCard;
  tuning: Tuning;
  change: (tuning: Tuning) => void;
  placement?: Placement;
  checked?: Candidate;
  pending: boolean;
  check: () => void;
  apply: (choice: Candidate) => void;
}) {
  const tunable = card.family === "llm" || card.family === "vlm";
  const best = placement?.recommendation;
  const budget = checked ?? placement?.budget;
  return (
    <Section title="Placement and memory">
      <div className="two">
        <Field label="Deployment preset">
          <select
            className="in"
            value={tuning.preset}
            onChange={(e) => change({ preset: e.target.value })}
          >
            <option value="throughput">Maximum throughput</option>
            <option value="latency">Minimum latency</option>
            <option value="memory">Memory efficiency</option>
          </select>
        </Field>
        {tunable && (
          <>
            <Field label="Context length (tokens)">
              <input
                className="in"
                type="number"
                min={256}
                max={1048576}
                value={tuning.context_length ?? ""}
                placeholder={String(
                  placement?.settings.context_length ?? "Preset default",
                )}
                onChange={(e) =>
                  change({
                    ...tuning,
                    context_length: e.target.value
                      ? Number(e.target.value)
                      : undefined,
                  })
                }
              />
            </Field>
            <Field label="Concurrent requests">
              <input
                className="in"
                type="number"
                min={1}
                max={256}
                value={tuning.concurrency ?? ""}
                placeholder={String(
                  placement?.settings.concurrency ?? "Preset default",
                )}
                onChange={(e) =>
                  change({
                    ...tuning,
                    concurrency: e.target.value
                      ? Number(e.target.value)
                      : undefined,
                  })
                }
              />
            </Field>
          </>
        )}
      </div>
      {!tunable && (
        <p className="muted">
          This pipeline manages its own context and cache. The preset ranks
          placements.
        </p>
      )}
      <div className="row">
        <Button disabled={pending} onClick={check}>
          Check compatibility
        </Button>
        {pending && (
          <Working>Reading checkpoint metadata and comparing peers</Working>
        )}
      </div>
      {placement && (
        <>
          <div className="stack tight" role="status">
            {best ? (
              <>
                <strong>Recommended placement</strong>
                <span>
                  {short(best.node)} · {gpuList(best.gpus)}
                </span>
              </>
            ) : (
              <strong>No compatible free placement</strong>
            )}
          </div>
          {best && (
            <div>
              <Button onClick={() => apply(best)}>
                Use recommended placement
              </Button>
            </div>
          )}
          {budget && (
            <dl className="provisioning-budget">
              <dt>Target weights</dt>
              <dd>{size(budget.weights)}</dd>
              <dt>KV cache across GPUs</dt>
              <dd>
                {budget.kv === null ? "Runtime-dependent" : size(budget.kv)}
              </dd>
              <dt>LoRA adapters</dt>
              <dd>{size(budget.adapters)}</dd>
              <dt>Draft weights</dt>
              <dd>{size(budget.draft)}</dd>
              <dt>Runtime headroom across GPUs</dt>
              <dd>{size(budget.overhead)}</dd>
              <dt>
                {budget.complete
                  ? "Estimated required memory"
                  : "Estimated memory before unmeasured allocations"}
              </dt>
              <dd>
                {size(budget.required)}
                {"memory_pool" in budget ? " " + budget.memory_pool : ""}
              </dd>
              <dt>Checkpoint download</dt>
              <dd>{size(budget.download)}</dd>
            </dl>
          )}
          {checked && (
            <div className="stack tight">
              <strong>Selected GPUs</strong>
              <span>
                {short(checked.node)} ·{" "}
                {checked.gpus.length ? gpuList(checked.gpus) : "Choose GPUs"}
              </span>
              {checked.available > 0 && (
                <span>
                  {size(checked.available)} free {checked.memory_pool}
                </span>
              )}
              {checked.errors.map((error) => (
                <span className="bad" key={error}>
                  {error}
                </span>
              ))}
              {checked.warnings.map((warning) => (
                <span className="warn" key={warning}>
                  {warning}
                </span>
              ))}
            </div>
          )}
          {!best &&
            !checked?.errors.length &&
            placement.rejected.slice(0, 5).map(({ node, errors }, index) => (
              <span className="muted" key={node + index}>
                {short(node)} · {errors.join(" ")}
              </span>
            ))}
        </>
      )}
    </Section>
  );
}
