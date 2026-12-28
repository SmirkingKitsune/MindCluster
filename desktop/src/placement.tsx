// Where a model can go, as the daemon answers it, and what it would take there.
import { useEffect, useState } from "react";
import {
  call,
  gpuList,
  list,
  reason,
  called,
  sum,
  type Data,
  type ModelCard,
  type Peer,
  type Worker,
} from "./data";
import type { Segment } from "./memory-bar";

const MIB = 1024 ** 2;
export type Tuning = {
  preset: string;
  context_length?: number;
  concurrency?: number;
};
type Budget = {
  weights: number;
  adapters: number;
  draft: number;
  // The cache, or null when the model's config doesn't say what it takes.
  kv: number | null;
  required: number;
  // The least any launch needs: the checkpoint as it's stored.
  minimum: number;
  // Every file it loads, and what a machine without any of them downloads.
  loaded: number;
  download: number;
  complete: boolean;
};
export type Candidate = Budget & {
  node: string;
  // Every machine of a split model, the one that takes its requests first. The figures
  // are then for one of them, and `fetches` is what each has left to download.
  members?: string[];
  fetches?: Record<string, number>;
  gpus: number[];
  held_by: string[];
  errors: string[];
  warnings: string[];
  // Why the launch would refuse for lack of memory.
  short: string;
  fits: "yes" | "maybe" | "no";
  available: number;
  memory_pool: string;
  // What this machine has left to download.
  remaining: number;
  // What it took here with these settings, and how long its last start was, in ms.
  measured?: number;
  startup_ms?: number;
};
export type Placement = {
  card: ModelCard;
  settings: Tuning;
  budget: Budget & { members?: string[] };
  candidates: Candidate[];
  selected: Candidate | null;
  recommendation: Candidate | null;
  // How many requests it runs at once by itself, or 0 when that can't be set.
  usual_requests: number;
};
/** GPUs on one machine, or the same ones on each of `members`. */
export type Spot = { node: string; gpus: number[]; members?: string[] };
export const machines = ({ node, members }: Spot) => members ?? [node];
export const sameSpot = (a: Spot, b: Spot) =>
  a.node === b.node &&
  a.gpus.join() === b.gpus.join() &&
  machines(a).toSorted().join() === machines(b).toSorted().join();
export const namesOf = (spot: Spot) => list(machines(spot).map(called));
export const spotName = (spot: Spot) =>
  namesOf(spot) +
  (spot.gpus.length ? ", " + gpuList(spot.gpus) : "") +
  (spot.gpus.length && spot.members ? " on each" : "");

/** Where this model can go, asked again shortly after each change to `request`, or to
 * `watch`: what else could change the answer. Undefined asks nothing. */
export function usePlan(request?: Data, watch = "") {
  const [state, set] = useState<{
    key: string;
    plan?: Placement;
    error?: string;
  }>();
  const [tries, again] = useState(0);
  const key = request ? JSON.stringify(request) + watch + tries : "";
  useEffect(() => {
    if (!request) return;
    let stale = false;
    const timer = setTimeout(
      () => {
        call("plan", request)
          .then((plan) => !stale && set({ key, plan }))
          .catch((e) => !stale && set({ key, error: reason(e) }));
      },
      state ? 350 : 0,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [key]);
  const now = state?.key === key ? state : undefined;
  return {
    // The answer to an earlier request stands in until the next arrives.
    plan: state?.plan,
    current: !!now?.plan,
    pending: !!request && !now,
    error: now?.error ?? "",
    retry: () => again((n) => n + 1),
  };
}

/** What a model takes on the GPUs of `place`, all of them on one machine together. */
export function needs(place: Candidate) {
  const each = place.memory_pool === "per GPU" ? place.gpus.length || 1 : 1;
  return place.measured || place.required * each;
}

/** A GPU's memory if this model went there: its parts, then what else is in use. */
export function filled(place: Candidate, peer: Peer, replaced?: Worker) {
  const cards = peer.cards.filter((c) => place.gpus.includes(c.index));
  const total = sum(cards, (c) => c.total) * MIB;
  const used = Math.max(0, total - sum(cards, (c) => c.free) * MIB);
  // Replacing a worker frees what it holds.
  const freed = replaced?.gpus.some((g) => place.gpus.includes(g))
    ? Math.min(used, (replaced.performance?.peak_mib ?? 0) * MIB)
    : 0;
  const need = needs(place);
  const parts: Segment[] = [];
  if (place.measured) {
    const weights = Math.min(place.loaded, need);
    parts.push(
      { label: "Weights", bytes: weights, tone: "m1" },
      { label: "Cache and working memory", bytes: need - weights, tone: "m4" },
    );
  } else {
    const kv = place.kv ?? 0;
    const known = place.weights + place.draft + place.adapters + kv;
    parts.push(
      { label: "Weights", bytes: place.weights, tone: "m1" },
      {
        label:
          place.draft && place.adapters
            ? "Draft and adapters"
            : place.draft
              ? "Draft model"
              : "Adapters",
        bytes: place.draft + place.adapters,
        tone: "m2",
      },
      { label: "Cache", bytes: kv, tone: "m3" },
      {
        label: "Working memory",
        bytes: Math.max(0, need - known),
        tone: "m4",
        guess: true,
      },
    );
  }
  return {
    total,
    need,
    segments: [
      ...parts,
      { label: "Other programs", bytes: used - freed, tone: "other" } as const,
    ],
  };
}
