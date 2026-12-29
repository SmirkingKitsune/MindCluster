// Deploy a model: its files, the machines it could run on, the settings that matter,
// and what it would take of the chosen GPU's memory. Whether it fits is checked after
// each change.
import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Circle,
  CircleCheck,
  CircleMinus,
  LoaderCircle,
  Minus,
  Plus,
  TriangleAlert,
} from "lucide-react";
import {
  PROFILES,
  STATES,
  call,
  familyOf,
  gib,
  gpuList,
  holds,
  list,
  omniFamily,
  plural,
  reason,
  called,
  engineOf,
  blames,
  fellOn,
  specialFamily,
  sum,
  type App,
  type Card,
  type Data,
  type ModelCard,
  type Peer,
  type Preset,
  type Worker,
} from "./data";
import { toolkitFix } from "./cluster";
import { Flow, pictureOf, useLayout } from "./flow";
import { kindOf, shapeOf, type FileState } from "./flow-model";
import { gigabytes, lifeOf, type Catalog } from "./lifecycle";
import { Budget, Meter, holding, memory, type Segment } from "./memory-bar";
import { NodeMap, barWidth, chip } from "./nodemap";
import {
  filled,
  machines,
  namesOf,
  needs,
  sameSpot,
  spotName,
  usePlan,
  type Candidate,
  type Spot,
  type Tuning,
} from "./placement";
import { Button, Field, Working, useSetup } from "./ui";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const COMMIT = /^[0-9a-f]{40}$/;
// What a GPU's worker is doing, for states that hold it without serving.
const DOING: Record<string, string> = {
  provisioning: "setting up",
  waiting: "waiting to load",
  updating: "updating",
  starting: "starting",
};
// Machines need the same kind of GPU to share a model.
const make = (peer: Peer, card: Card) =>
  `${peer.hardware?.arch ?? ""} ${card.name}`;
const took = (ms?: number) =>
  ms
    ? ` The last start took ${ms < 90000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60000)} minutes`}.`
    : "";

/** Reads the model's card, then shows the page. A built-in model has none. */
export function Deploy(app: App & { preset: Preset }) {
  const { preset, go } = app;
  const { cardId, worker } = preset;
  const [card, setCard] = useState<ModelCard>();
  const [listed, setCatalog] = useState<Catalog>();
  const [error, warn] = useState("");
  useEffect(() => {
    let stale = false;
    async function read() {
      try {
        const catalog: Catalog = await call("cards");
        // A worker whose card was deleted keeps the copy it was deployed with.
        const id = cardId ?? worker?.card?.id;
        const found = catalog.cards.some((c) => c.id === id)
          ? await call("cards", { action: "resolve", id })
          : worker?.card;
        if (stale) return;
        if (cardId && !found) warn("This model isn’t in the library any more.");
        setCard(found);
        setCatalog(catalog);
      } catch (e) {
        if (!stale) warn(reason(e));
      }
    }
    read();
    return () => {
      stale = true;
    };
  }, []);
  if (error || !listed)
    return (
      <div className="page mc">
        <Button
          variant="ghost"
          className="mc-back"
          onClick={() => go("Models")}
        >
          <ArrowLeft size={15} />
          Models
        </Button>
        {error ? (
          <p className="bad wrap" role="alert">
            {error}
          </p>
        ) : (
          <Working>Opening the model</Working>
        )}
      </div>
    );
  return <Form {...app} card={card} listed={listed} />;
}

function Form({
  run,
  go,
  peers,
  online,
  status,
  preset,
  card,
  listed,
}: App & { preset: Preset; card?: ModelCard; listed: Catalog }) {
  const old = preset.worker;
  const special = !!card && specialFamily(card.family);
  const omni = !!card && omniFamily(card.family);
  const catalog = useLayout(card, listed)!;
  const [profile, choose] = useState<string>(
    card ? "card" : (preset.profile ?? old?.profile ?? "qwen3"),
  );
  const label = card?.name ?? PROFILES[profile].name;
  const kind = kindOf(card?.family);
  const [picked, pick] = useState<Spot | undefined>(
    old
      ? {
          node: machines(old as Spot)[0],
          gpus: old.gpus,
          members: old.members,
        }
      : preset.node
        ? { node: preset.node, gpus: preset.gpus ?? [] }
        : undefined,
  );
  const [typed, name] = useState<string | null>(old?.id ?? null);
  const [typedPort, listen] = useState<string | null>(
    old ? String(old.port) : null,
  );
  const [runtime, backend] = useState<string>(old?.runtime ?? "native");
  const [typedVersion, release] = useState<string | undefined>(
    preset.engine ?? old?.sglang_version,
  );
  const [install, method] = useState<string>(old?.install ?? "auto");
  const [image, tag] = useState<string>(
    old?.image ?? "lmsysorg/sglang:latest-cu130",
  );
  const [revision, pin] = useState<string>(
    card?.revision ?? old?.revision ?? "main",
  );
  const [source, from] = useState("");
  const [meet, rendezvous] = useState("");
  const [stages, pipeline] = useState(String(old?.pp ?? 1));
  const [pinned, protect] = useState<boolean>(old?.pinned ?? false);
  const [copying, copy] = useState(false);
  const [sent, send] = useState<
    Spot & { id: string; at: number; group?: string }
  >();
  // The memory it was sent with. What's free changes while it loads.
  const [budgeted, keep] = useState<Record<string, Bar | undefined>>({});
  const [tuning, tune] = useState<Tuning>(old?.tuning ?? { preset: "latency" });

  // Until the first answer says where it fits best, the GPU with the most free memory.
  const open = online.flatMap((p) =>
    p.cards.filter((c) => !c.worker).map((c) => ({ node: p.id, c })),
  );
  open.sort((a, b) => b.c.free - a.c.free);
  const spot = picked ?? {
    node: open[0]?.node ?? (status.id as string),
    gpus: open.length ? [open[0].c.index] : [],
  };
  const { node } = spot;
  // The machines it would run on. The first one takes the requests.
  const members = machines(spot);
  const split = members.length > 1;
  const away = members.find((id) => !online.some((p) => p.id === id));
  const hosts = members.flatMap((id) => online.find((p) => p.id === id) ?? []);
  const peer = away ? undefined : hosts[0];
  const version = typedVersion ?? (omni ? "0.3.0" : engineOf(hosts));
  // The ones that install that SGLang before anything else.
  const lacking = omni
    ? []
    : hosts.filter(
        (p) =>
          p.engine &&
          !p.engine.installed.some(
            (e: Data) =>
              e.version === version &&
              e.engine ===
                (card?.family === "diffusion-media" ? "diffusion" : "sglang"),
          ),
      );
  const here = hosts.flatMap((p) => p.workers);
  const suggest = () => {
    const base = card?.id ?? profile;
    const taken = here.filter(holds).map((w) => w.id);
    let n = 1;
    while (taken.includes(n === 1 ? base : `${base}-${n}`)) n++;
    return n === 1 ? base : `${base}-${n}`;
  };
  const alias = (typed ?? suggest()).trim();
  const same = here.find((w) => w.id === alias && holds(w));
  const twin = online
    .flatMap((p) => p.workers)
    .find((w) => w.id === alias && !members.includes(w.node) && holds(w));
  const clash =
    twin &&
    (card
      ? twin.card?.repo !== card.repo ||
        familyOf(twin.card?.family ?? "") !== familyOf(card.family)
      : twin.profile && twin.profile !== profile);
  let port = 30000;
  while (here.some((w) => w.id !== alias && w.port === port)) port++;
  const portText = typedPort ?? String(same?.port ?? port);

  // Replacing a worker frees the GPUs it is using now. A split model replaces none.
  const taken = (p: Peer, c: Card) =>
    !!c.worker &&
    (split
      ? !sent?.group || c.worker.group_id !== sent.group
      : p.id !== node || c.worker.id !== alias);
  const gpus = spot.gpus.filter((g) =>
    hosts.every((p) => p.cards.some((c) => c.index === g && !taken(p, c))),
  );
  const cardsOf = (p: Peer) => p.cards.filter((c) => gpus.includes(c.index));
  const cards = hosts.flatMap(cardsOf);
  const chosen: Spot = split ? { node, gpus, members } : { node, gpus };
  const names = namesOf(chosen);
  const room = (c: Card) => (c.worker?.id === alias ? c.total : c.free);
  // The machine with the least room decides whether a split model fits.
  const roomOf = (p: Peer) => sum(cardsOf(p), room);
  const tight = hosts.toSorted((a, b) => roomOf(a) - roomOf(b))[0];
  // Other machines that could hold a part of it.
  const first = peer?.cards.find((c) => spot.gpus.includes(c.index));
  const pattern = first ?? peer?.cards[0];
  const matches = (p: Peer, c: Card) =>
    !!pattern && make(p, c) === make(peer!, pattern);
  const twins = special
    ? []
    : online.filter((p) => p.id !== node && p.cards.some((c) => matches(p, c)));

  // What was sent has a part on each of its machines.
  const parts = sent
    ? machines(sent).map((id) =>
        online
          .find((p) => p.id === id)
          ?.workers.find(
            (w) =>
              w.id === sent.id && (!sent.group || w.group_id === sent.group),
          ),
      )
    : [];
  const live = parts[0];
  // Every part stops when one fails. The others only say which one it was.
  const failures = parts.filter((w) => w?.state === "failed" && w.error);
  const culprit = failures.find((w) => !blames(w!)) ?? failures[0];
  // A remote peer's status can lag briefly behind the request it accepted.
  const settled =
    live &&
    (live.state === "ready" ||
      (["failed", "stopped"].includes(live.state) &&
        Date.now() - sent!.at > 3000));
  const going = copying || (sent && !settled);
  const ready = live?.state === "ready";
  const pp = Number(stages) || 1;

  const { plan, current, pending, error, retry } = usePlan(
    // Checked again once a launch fails, for another try.
    card && !going && !ready
      ? {
          card,
          alias,
          ...tuning,
          runtime,
          install,
          ...(runtime === "native" ? { sglang_version: version } : { image }),
          node,
          gpus,
          ...(split ? { members, pp } : {}),
        }
      : undefined,
    // Anything that changes what is free.
    JSON.stringify(
      online.map((p) => [
        p.id,
        !!p.busy,
        p.workers.map((w) => [w.id, w.state, w.gpus]),
      ]),
    ),
  );
  const best = plan?.recommendation ?? undefined;
  useEffect(() => {
    if (!picked && best)
      pick({ node: best.node, gpus: best.gpus, members: best.members });
  }, [!!best]);
  const place = [plan?.selected, ...(plan?.candidates ?? [])].find(
    (c): c is Candidate => !!c && sameSpot(c, chosen),
  );
  // Settings the plan filled in. A change shows its old figures until the next answer.
  const settings = plan?.settings;

  // A built-in model has no plan, only the size of its weights.
  const known = cards.every((c) => c.total > 0);
  const free = ((tight ? roomOf(tight) : 0) / 1024) * members.length;
  const weights = PROFILES[profile]?.gib ?? 0;
  const enough = !known || free >= weights;
  const sources = online.filter(
    (p) => p.id !== node && p.workers.some((w) => w.id === alias),
  );
  const broken =
    runtime === "native" && hosts.find((p) => p.hardware?.native?.error);
  const working = hosts.find((p) => p.busy);
  const coming = online
    .flatMap((p) => p.workers)
    .find((w) => holds(w) && DOING[w.state]);
  const settingUp = working?.workers.find((w) => DOING[w.state]);
  const available = online.some((p) => p.cards.some((c) => !taken(p, c)));
  // What keeps the chosen GPUs of a split from being free on every machine.
  const blocker = split
    ? hosts
        .flatMap((p) => p.cards)
        .find((c) => c.worker && spot.gpus.includes(c.index))?.worker
    : undefined;

  // What stops it, whatever the plan says, as [a heading, what to do].
  const problem: [string, string] | undefined = clash
    ? [
        "Choose another name",
        `${alias} is a different model on ${called(twin.node)}.`,
      ]
    : !peer
      ? [
          `${called(away)} is offline`,
          split
            ? "Choose another machine, or wait for it to return."
            : "Choose a GPU on another machine.",
        ]
      : !online.some((p) => p.cards.length)
        ? [
            "No machine has an NVIDIA GPU",
            "Check the NVIDIA driver on the machine that should run the model.",
          ]
        : !gpus.length
          ? blocker
            ? [
                `${spotName({ node: blocker.node, gpus: blocker.gpus })} is in use`,
                `Each machine of a split model needs a free GPU with the same number. Stop ${blocker.id} under Models first.`,
              ]
            : available
              ? ["Choose a free GPU", "Pick one on the map."]
              : coming
                ? [
                    "No GPU is free",
                    `${spotName({ node: coming.node, gpus: coming.gpus })} is still ${DOING[coming.state]} ${coming.id}. Once it’s ready, you can stop it under Models to use ${coming.gpus.length === 1 ? "that GPU" : "those GPUs"} for another model.`,
                  ]
                : [
                    "No GPU is free",
                    "Stop a model under Models to free its GPU, or deploy with a running model’s name to replace it.",
                  ]
          : !card && !enough
            ? [
                `Too big for ${split ? names : spotName(chosen)}`,
                `${label} needs about ${weights} GiB, and ${cards.length === 1 ? "this GPU has" : "these GPUs have"} ${free.toFixed(1)} GiB free. Choose more GPUs or a smaller model.`,
              ]
            : working
              ? [
                  `${called(working.id)} is busy`,
                  settingUp
                    ? `It’s still ${DOING[settingUp.state]} ${settingUp.id}. Wait for it to finish.`
                    : "Wait for another change on it to finish.",
                ]
              : broken
                ? [
                    `${called(broken.id)} can’t run it natively`,
                    `${toolkitFix(broken.hardware.native.error)} Or choose Docker under More settings.`,
                  ]
                : !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(alias)
                  ? [
                      "Change the name",
                      "It can use letters, numbers, dots, dashes and underscores.",
                    ]
                  : split && !card && !COMMIT.test(revision)
                    ? [
                        "Splitting a model needs an exact revision",
                        "Enter the full 40-character commit under More settings.",
                      ]
                    : split &&
                        runtime === "docker" &&
                        !/@sha256:[a-f0-9]{64}$/.test(image)
                      ? [
                          "Splitting a model needs an exact image",
                          "Pin the container image by its sha256 digest.",
                        ]
                      : split &&
                          meet &&
                          !/^[a-zA-Z0-9.-]+:[0-9]{1,5}$/.test(meet)
                        ? [
                            "Change the meeting address",
                            "It looks like 192.168.1.20:50000. Leave it empty to have one chosen.",
                          ]
                        : undefined;

  // Only this machine's own download can be measured from here.
  const own = parts.find((w) => w?.node === status.id) ?? live;
  const setup = useSetup(
    going ? own : undefined,
    !!going && own?.node === status.id,
  );
  const remaining = place?.remaining ?? (same ? 0 : weights * GIB);
  // Each machine of a split model downloads its own copy.
  const fetches = members
    .map((id): [string, number] => [id, place?.fetches?.[id] ?? remaining])
    .filter(([, bytes]) => bytes > 0);
  // The machines that have all of it and let others copy it.
  const holders = online
    .filter(
      (p) =>
        p.lends &&
        plan?.candidates.some(
          (c) => c.node === p.id && !c.members && !c.remaining,
        ),
    )
    .map((p) => called(p.id));
  const copied = holders.length
    ? ` ${list(holders)} ${holders.length > 1 ? "have" : "has"} the files, so they come from there unless Hugging Face is faster.`
    : "";
  const download = !fetches.length
    ? ""
    : (!split
        ? `Downloads ${gigabytes(remaining)} first.`
        : fetches.length === members.length &&
            fetches.every(([, bytes]) => bytes === remaining)
          ? `Each machine downloads ${gigabytes(remaining)} first.`
          : `${list(fetches.map(([id, bytes]) => `${called(id)} downloads ${gigabytes(bytes)}`))} first.`) +
      copied;
  // The machines whose part isn't ready to load yet. None loads before the others.
  const behind = sent
    ? machines(sent).filter(
        (_, i) => !parts[i] || parts[i].state === "provisioning",
      )
    : [];

  /** The one thing to know now: whether it fits, or how the deployment is going. */
  const verdict = (): {
    tone: "ok" | "bad" | "maybe" | "wait";
    title: string;
    text: ReactNode;
  } => {
    if (copying)
      return {
        tone: "wait",
        title: `Copying weights from ${called(source)}`,
        text: "Then it starts here.",
      };
    if (going && sent!.members) {
      const all = namesOf(sent!);
      const waiting = sent!.members.filter((id) => !behind.includes(id));
      const mine = own && own.node === status.id ? `${called(own.node)}: ` : "";
      return {
        tone: "wait",
        title: !behind.length
          ? `Loading on ${all}`
          : waiting.length
            ? `Waiting for ${list(behind.map(called))}`
            : `Provisioning on ${all}`,
        text: !behind.length
          ? `Each machine loads its share.${took(place?.startup_ms)}`
          : `${waiting.length ? `${list(waiting.map(called))} ${waiting.length > 1 ? "are" : "is"} ready to load. ` : ""}${behind.includes(own?.node ?? node) ? mine + setup.text : "They load together once every machine has its files."}`,
      };
    }
    if (going)
      return {
        tone: "wait",
        title: `${live ? STATES[live.state]?.[0] : "Starting"} on ${spotName(sent!)}`,
        text: setup.text + took(place?.startup_ms),
      };
    if (ready)
      return {
        tone: "ok",
        title: `${sent!.id} is ready on ${namesOf(sent!)}`,
        text: "It’s taking requests now.",
      };
    if (culprit)
      return {
        tone: "bad",
        title: fellOn(culprit),
        text: `${culprit.error.replace(/\.?$/, ".")} Change the settings or deploy again.`,
      };
    if (problem) return { tone: "bad", title: problem[0], text: problem[1] };
    const on = split ? `across ${names}` : `on ${spotName(chosen)}`;
    if (!card)
      return {
        tone: "ok",
        title: `Fits ${on}`,
        text: `${download}${same ? ` It replaces the running ${alias}.` : ""}`,
      };
    if (error)
      return {
        tone: "bad",
        title: "It can’t be deployed yet",
        text: error,
      };
    if (!place)
      return {
        tone: "wait",
        title: "Checking whether it fits",
        text: "Reading the model’s files and each machine’s free memory.",
      };
    if (place.errors.length)
      return {
        tone: "bad",
        title: `It can’t run ${on}`,
        text: place.errors.join(" "),
      };
    const need = `${split ? "Each machine" : "It"} needs about ${memory(needs(place))}, and ${memory(place.available)} is free${split ? ` on ${called(tight.id)}` : place.memory_pool === "per GPU" && gpus.length > 1 ? " on each GPU" : ""}.`;
    if (place.short || place.fits === "no")
      return {
        tone: "bad",
        title: `Not enough memory ${on}`,
        text: place.short || need,
      };
    return place.fits === "yes"
      ? {
          tone: "ok",
          title: `Fits ${on}`,
          text:
            (download || "Everything is downloaded.") + took(place.startup_ms),
        }
      : {
          tone: "maybe",
          title: `It may not fit ${on}`,
          text: `${need} ${download}`,
        };
  };
  const now = verdict();
  const blocked =
    !!problem ||
    (!!card && (!current || !place || place.fits === "no" || !!error));
  // Somewhere it would fit, when the chosen GPU won't do.
  const better =
    card && !going && !ready && best && now.tone === "bad" && !clash
      ? best
      : undefined;
  const move = (to: Spot) => {
    if (to.node !== node) listen(null);
    send(undefined);
    pick({ node: to.node, gpus: to.gpus, members: to.members });
  };
  /** The same GPUs on several machines. This one takes the requests if it's among them. */
  const spread = (ids: string[], gpus: number[]) => {
    const all = ids.toSorted((a, b) => +(b === status.id) - +(a === status.id));
    move({ node: all[0], gpus, members: all.length > 1 ? all : undefined });
  };
  const divide = (on: boolean) => {
    if (!on) return move({ node, gpus: spot.gpus });
    // Where it would fit, else the matching machine with the most free memory.
    const offer = plan?.candidates.find(
      (c) => c.fits !== "no" && c.members?.includes(node),
    );
    if (offer) return move(offer);
    const free = (p: Peer) => sum(p.cards, (c) => (c.worker ? 0 : c.free));
    const other = twins.toSorted((a, b) => free(b) - free(a))[0];
    spread([node, other.id], gpus.length ? gpus : [pattern!.index]);
  };
  const toggle = (id: string, index: number) => {
    const has = spot.gpus.includes(index);
    const flipped = has
      ? spot.gpus.filter((g) => g !== index)
      : [...gpus, index].sort((a, b) => a - b);
    if (split && !members.includes(id))
      spread([...members, id], has ? spot.gpus : [index]);
    else if (split && has && spot.gpus.length === 1)
      spread(
        members.filter((m) => m !== id),
        spot.gpus,
      );
    else if (split) spread(members, flipped);
    // Voice, music and omni models run on one GPU.
    else if (id !== node || omni) move({ node: id, gpus: [index] });
    else move({ node: id, gpus: flipped });
  };

  async function deploy() {
    const spec: Data = {
      action: "deploy",
      profile,
      ...(card ? { card: plan!.card, tuning: plan!.settings } : {}),
      id: alias,
      port: Number(portText),
      gpus,
      revision,
      pinned,
      ...(runtime === "native"
        ? { runtime, install, sglang_version: version }
        : { runtime, image }),
    };
    keep(Object.fromEntries(hosts.map((p) => [p.id, barOf(p)])));
    // Its own name and port, now that this machine is about to have a worker by it.
    name(alias);
    listen(portText);
    copy(!!source);
    const done = split
      ? await run("group", {
          ...spec,
          members,
          pp,
          ...(meet ? { rendezvous: meet } : {}),
        })
      : (!source || (await run("transfer", { node: source, id: alias }))) &&
        (await run("worker", { ...spec, node, import: !!source }));
    copy(false);
    if (done)
      send({
        ...chosen,
        id: alias,
        at: Date.now(),
        group: split ? done.id : undefined,
      });
  }

  const back = (part?: string) =>
    preset.cardId
      ? go("Card", { cardId: preset.cardId, part, deployments: !!sent })
      : !card && profile in PROFILES
        ? go("Card", { profile, part, deployments: !!sent })
        : go("Models");

  // The files as they are on the machine that would run them.
  const loading =
    !!going &&
    (sent?.members
      ? !behind.length
      : live?.state === "starting" || setup.arrived);
  const state: FileState | undefined = ready
    ? "have"
    : loading
      ? "load"
      : going && remaining > 0
        ? "part"
        : undefined;
  const saved = card && (catalog.cards.find((c) => c.id === card.id) ?? card);
  // The library lists what's downloaded here. Another machine fetches its own copy.
  const there =
    node === status.id ? catalog : { ...catalog, downloads: [], cache: {} };
  const size = place ?? plan?.budget;
  const shape = saved
    ? pictureOf(saved, there, lifeOf(saved, there, []), {
        bytes: size && size.loaded * (size.members?.length ?? 1),
        state: state ?? (place?.remaining === 0 ? "have" : undefined),
        got: setup.got ?? 0,
      })
    : shapeOf(
        { family: "llm", repo: "" },
        {
          bytes: weights * GIB,
          state: state ?? (same ? "have" : "get"),
          got: setup.got ?? 0,
        },
      );

  const barOf = (p?: Peer): Bar | undefined =>
    sent
      ? budgeted[p?.id ?? node]
      : p && gpus.length > 0 && known
        ? card
          ? place && filled(place, p, split ? undefined : same)
          : builtIn(cardsOf(p), weights / members.length, same)
        : undefined;
  // The fullest of its machines, which decides whether it fits.
  const bar = barOf(tight);
  const limit = settings?.concurrency ?? plan?.usual_requests ?? 0;
  const requests = tuning.concurrency ?? limit;
  const adjustable = card && (card.family === "llm" || limit > 0);
  const setRequests = (n?: number) =>
    tune({
      ...tuning,
      concurrency:
        n === undefined || Number.isNaN(n)
          ? undefined
          : Math.min(256, Math.max(1, Math.round(n))),
    });

  return (
    <div className="page mc deploy" data-type={kind}>
      <header className="row mc-head">
        <Button
          variant="ghost"
          className="lt-btn-icon"
          aria-label="Back"
          onClick={() => back()}
        >
          <ArrowLeft size={16} />
        </Button>
        <h1 className="display grow">
          {old ? "Change " + old.id : "Deploy " + label}
        </h1>
      </header>
      <div className="flow-set">
        <Flow shape={shape} small pick={(id) => back(id)} />
      </div>

      <section className="stack" aria-label="Where it runs">
        <NodeMap
          peers={peers}
          coordinator={status.coordinator}
          gpu={(c, p) => (
            <Pick
              card={c}
              peer={p}
              peers={peers}
              catalog={catalog}
              on={members.includes(p.id) && gpus.includes(c.index)}
              held={taken(p, c)}
              disabled={!!going}
              kind={kind}
              place={
                split
                  ? members.includes(p.id) && gpus.includes(c.index)
                    ? place
                    : undefined
                  : plan?.candidates.find((x) =>
                      sameSpot(x, { node: p.id, gpus: [c.index] }),
                    )
              }
              unlike={split && !matches(p, c)}
              shown={
                members.includes(p.id) && gpus.includes(c.index)
                  ? share(barOf(p)?.segments, gpus.length)
                  : undefined
              }
              need={card ? undefined : weights / members.length}
              pick={() => toggle(p.id, c.index)}
            />
          )}
        />
        {(split || twins.length > 0) && (
          <div className="stack tight">
            <label className="check">
              <input
                type="checkbox"
                checked={split}
                disabled={!!going}
                onChange={(e) => divide(e.target.checked)}
              />
              {split
                ? `Split the model across ${names}`
                : twins.length === 1
                  ? `Split the model across ${list([node, twins[0].id].map(called))}`
                  : "Split the model across machines"}
            </label>
            <p className="muted">
              {split
                ? `Each machine downloads the whole model and loads its share. ${called(node)} takes the requests.${
                    twins.length > 1
                      ? " Pick a GPU on another machine to add it, or a chosen one to leave it out."
                      : ""
                  }`
                : "For a model that’s too big for one machine."}
            </p>
          </div>
        )}
        {!omni && !split && online.some((p) => p.cards.length > 1) && (
          <p className="muted">
            Pick two or more GPUs on one machine to split the model between
            them.
          </p>
        )}
      </section>

      <fieldset className="stack gap" disabled={!!going}>
        <div className="how" role="group" aria-label="Settings">
          {card ? (
            <Field label="Goal">
              <select
                className="in"
                value={tuning.preset}
                onChange={(e) => tune({ preset: e.target.value })}
              >
                <option value="throughput">Maximum throughput</option>
                <option value="latency">Minimum latency</option>
                <option value="memory">Memory efficiency</option>
              </select>
            </Field>
          ) : (
            <Field label="Model">
              <select
                className="in"
                value={profile}
                disabled={!!old}
                onChange={(e) => choose(e.target.value)}
              >
                {Object.entries(PROFILES).map(([key, p]) => (
                  <option key={key} value={key}>
                    {p.name}, {p.gib} GiB
                  </option>
                ))}
              </select>
            </Field>
          )}
          {adjustable ? (
            <div className="stack tight">
              <label className="field" htmlFor="requests">
                Requests at once
              </label>
              <div className="stepper">
                <button
                  type="button"
                  aria-label="One fewer"
                  disabled={requests <= 1}
                  onClick={() => setRequests(requests - 1)}
                >
                  <Minus size={16} />
                </button>
                <input
                  id="requests"
                  className="numeric"
                  inputMode="numeric"
                  value={tuning.concurrency ?? (limit || "")}
                  onChange={(e) => setRequests(parseInt(e.target.value, 10))}
                />
                <button
                  type="button"
                  aria-label="One more"
                  disabled={!requests || requests >= 256}
                  onClick={() => setRequests(requests + 1)}
                >
                  <Plus size={16} />
                </button>
                <span className="muted">
                  {settings?.context_length
                    ? `Each one can use ${settings.context_length.toLocaleString()} tokens.`
                    : plan?.usual_requests
                      ? `This model’s own limit is ${plan.usual_requests}.`
                      : ""}
                </span>
              </div>
            </div>
          ) : (
            <div className="stack tight">
              <span className="field">Requests at once</span>
              <span className="muted how-fixed">Set by the model</span>
            </div>
          )}
          <div className="stack tight">
            <Field label="Name apps will use">
              <input
                className="in code"
                value={typed ?? alias}
                onChange={(e) => name(e.target.value)}
              />
            </Field>
            <span className={"how-note " + (clash ? "warn" : "muted")}>
              {clash
                ? `${alias} on ${called(twin.node)} is a different model. Apps would get either one.`
                : same && !sent
                  ? `${called(same.node)} already has a ${alias}. Deploying replaces it, once it has no active requests.`
                  : twin
                    ? `Peers that share a name share its requests, so this adds to ${alias} on ${called(twin.node)}.`
                    : ""}
            </span>
          </div>
        </div>

        {(place?.warnings.length ?? 0) > 0 && (
          <ul className="stack tight" aria-label="Good to know">
            {place!.warnings.map((text) => (
              <li key={text} className="warn wrap">
                {text}
              </li>
            ))}
          </ul>
        )}

        <details className="fold">
          <summary>
            More settings{" "}
            <span className="muted">
              {runtime === "native"
                ? (omni ? "SGLang Omni " : "SGLang ") + version
                : "Docker"}
              , port {portText}
            </span>
          </summary>
          <div className="two roomy">
            {card?.family === "llm" && (
              <Field label="Context length (tokens)">
                <input
                  className="in"
                  type="number"
                  min={256}
                  max={1048576}
                  value={tuning.context_length ?? ""}
                  placeholder={String(settings?.context_length ?? "")}
                  onChange={(e) =>
                    tune({
                      ...tuning,
                      context_length: e.target.value
                        ? Number(e.target.value)
                        : undefined,
                    })
                  }
                />
              </Field>
            )}
            <Field label="Runtime">
              <select
                className="in"
                value={runtime}
                disabled={special}
                onChange={(e) => backend(e.target.value)}
              >
                <option value="native">Native (uv)</option>
                <option value="docker">Docker</option>
              </select>
            </Field>
            {runtime === "native" ? (
              <>
                <Field label={omni ? "SGLang Omni version" : "SGLang version"}>
                  <input
                    className="in code"
                    value={version}
                    onChange={(e) => release(e.target.value.trim())}
                  />
                  {lacking.length > 0 && (
                    <span className="muted">
                      {list(lacking.map((p) => called(p.id)))} will install it
                      first, a download of several gigabytes.
                    </span>
                  )}
                </Field>
                {!special && (
                  <Field label="Installation">
                    <select
                      className="in"
                      value={install}
                      onChange={(e) => method(e.target.value)}
                    >
                      <option value="auto">Automatic, prefer wheel</option>
                      <option value="wheel">Wheel only</option>
                      <option value="source">Build from source</option>
                    </select>
                  </Field>
                )}
              </>
            ) : (
              <Field label="Container image">
                <input
                  className="in code"
                  value={image}
                  onChange={(e) => tag(e.target.value)}
                />
              </Field>
            )}
            <Field label="Worker port">
              <input
                className="in code"
                inputMode="numeric"
                value={portText}
                onChange={(e) => listen(e.target.value)}
              />
            </Field>
            <Field label="Model revision">
              <input
                className="in code"
                value={revision}
                readOnly={!!card}
                onChange={(e) => pin(e.target.value.trim())}
              />
            </Field>
            {split && (
              <>
                <Field label={"Meeting address on " + called(node)}>
                  <input
                    className="in code"
                    placeholder="Automatic"
                    value={meet}
                    onChange={(e) => rendezvous(e.target.value.trim())}
                  />
                </Field>
                <Field label="Pipeline stages">
                  <input
                    className="in code"
                    inputMode="numeric"
                    value={stages}
                    onChange={(e) => pipeline(e.target.value)}
                  />
                </Field>
              </>
            )}
            {!card && !split && (
              <Field label="Download weights from">
                <select
                  className="in"
                  value={source}
                  onChange={(e) => from(e.target.value)}
                >
                  <option value="">Hugging Face</option>
                  {node === status.id &&
                    sources.map((p) => (
                      <option key={p.id} value={p.id}>
                        {called(p.id)}
                      </option>
                    ))}
                </select>
              </Field>
            )}
          </div>
          <label className="check mc-gap">
            <input
              type="checkbox"
              checked={pinned}
              onChange={(e) => protect(e.target.checked)}
            />
            Never unload this one to make room for another
          </label>
          {!card && runtime === "native" && (
            <details className="mc-gap">
              <summary>Compare placements</summary>
              <Advice
                key={JSON.stringify([profile, revision, version])}
                profile={profile}
                revision={revision}
                version={version}
                pin={pin}
                run={run}
              />
            </details>
          )}
        </details>
      </fieldset>

      <div className="deploy-bar">
        {bar && (
          <section className="deploy-memory" aria-label="Memory">
            <div className="group-head">
              <h2 className="heading">
                Memory on {split ? "each machine" : spotName(chosen)}
              </h2>
              <span className="muted push">
                {card
                  ? `Needs ${memory(bar.need)}${split ? " on each" : ""}, ${place?.measured ? `measured on ${split ? "these machines" : "this machine"}` : "an estimate until its first run"}`
                  : `About ${weights / members.length} GiB of weights, and a cache sized from what’s left`}
                {card && !place?.measured && !place?.complete
                  ? ". Its cache isn’t known, so it isn’t counted"
                  : ""}
              </span>
            </div>
            <Budget
              segments={bar.segments}
              total={bar.total}
              where={split ? called(tight.id) : spotName(chosen)}
            />
          </section>
        )}
        <div className={"verdict " + now.tone} role="status">
          {now.tone === "ok" ? (
            <CircleCheck aria-hidden="true" />
          ) : now.tone === "wait" ? (
            <LoaderCircle className="lt-spin" aria-hidden="true" />
          ) : (
            <TriangleAlert aria-hidden="true" />
          )}
          <div className="stack tight">
            <span className="heading">{now.title}</span>
            <span className="muted wrap">{now.text}</span>
          </div>
        </div>
        {(going || ready) && !copying && (
          <Steps
            first={remaining > 0 ? "Download" : "Set up"}
            at={ready ? 3 : loading ? 1 : 0}
          />
        )}
        <div className="row deploy-acts">
          {going ? (
            !copying && (
              <Button onClick={() => back()}>
                Keep going in the background
              </Button>
            )
          ) : ready ? (
            <>
              <Button onClick={() => back()}>View deployment</Button>
              {live.chat_capable !== false && (
                <Button
                  variant="primary"
                  onClick={() => go("Chat", { worker: live })}
                >
                  Try it
                </Button>
              )}
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => back()}>
                Cancel
              </Button>
              {error && !problem && (
                <Button onClick={retry} disabled={pending}>
                  Check again
                </Button>
              )}
              {better && !sameSpot(better, chosen) && (
                <Button onClick={() => move(better)}>
                  {better.members
                    ? `Split across ${namesOf(better)}`
                    : `Use ${spotName(better)}`}
                </Button>
              )}
              <Button variant="primary" disabled={blocked} onClick={deploy}>
                {culprit ? "Deploy again" : same ? "Replace" : "Deploy"}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

type Bar = { total: number; need: number; segments: Segment[] };
/** One GPU's part of a bar for several. */
const share = (segments: Segment[] | undefined, among: number) =>
  segments?.map((s) => ({ ...s, bytes: s.bytes / among }));

/** A built-in model's memory: its weights are known, and its cache takes what's left. */
function builtIn(cards: Card[], weights: number, replaced?: Worker) {
  const mib = 1024 ** 2;
  const total = sum(cards, (c) => c.total) * mib;
  const used = Math.max(0, total - sum(cards, (c) => c.free) * mib);
  const freed = Math.min(used, (replaced?.performance?.peak_mib ?? 0) * mib);
  const segments: Segment[] = [
    { label: "Weights", bytes: weights * GIB, tone: "m1", guess: true },
    { label: "Other programs", bytes: used - freed, tone: "other" },
  ];
  return { total, need: weights * GIB, segments };
}

/** A GPU on the map: what holds it, and whether the model fits. */
function Pick({
  card,
  peer,
  peers,
  catalog,
  on,
  held,
  unlike,
  disabled,
  kind,
  place,
  shown,
  need,
  pick,
}: {
  card: Card;
  peer: Peer;
  peers: Peer[];
  catalog: Catalog;
  on: boolean;
  held: boolean;
  // Another kind of GPU than the ones the model is split between.
  unlike: boolean;
  disabled: boolean;
  kind: ReturnType<typeof kindOf>;
  place?: Candidate;
  // What would fill it with this model on it.
  shown?: Segment[];
  // A built-in model's weights, in GiB.
  need?: number;
  pick: () => void;
}) {
  const { worker, total } = card;
  // A split model's figures are for the machine with the least room, not this one.
  const available = place?.members ? card.free * MIB : (place?.available ?? 0);
  const spare = place && available - needs(place);
  const why = !peer.online
    ? "Offline"
    : held
      ? `In use by ${worker!.id}`
      : unlike
        ? "A different GPU"
        : place?.members
          ? place.errors.length
            ? ""
            : spare! >= 0
              ? `Its share fits, ${memory(spare!)} to spare`
              : place.fits === "maybe"
                ? "Its share may not fit"
                : `Not enough memory, ${memory(available)} free`
          : need !== undefined
            ? total && card.free / 1024 < need
              ? `Too small, ${gib(card.free)} GiB free`
              : "Fits"
            : !place
              ? ""
              : place.available < place.minimum
                ? `Too small, ${memory(place.available)} free`
                : place.errors.length
                  ? "Can’t run here"
                  : place.short
                    ? `Not enough memory, ${memory(place.available)} free`
                    : place.fits === "yes"
                      ? `Fits, ${memory(Math.max(0, spare!))} to spare`
                      : "May not fit";
  const fits = !held && /^(Fits|Its share fits)/.test(why);
  const Icon = fits ? CircleCheck : held ? CircleMinus : TriangleAlert;
  const segments = shown ?? holding(card, peer, catalog);
  const used = sum(segments, (s) => s.bytes);
  return (
    <button
      type="button"
      className="node-gpu pickable"
      aria-pressed={on}
      disabled={disabled || held || unlike || !peer.online}
      title={place?.errors.join(" ") || undefined}
      onClick={pick}
    >
      <span className="node-row">
        <span className="strong">GPU {card.index}</span>
        <span className="muted chip">{chip(card.name)}</span>
        {why && (
          <span className={"node-why" + (fits ? " ok" : "")}>
            <Icon size={14} aria-hidden="true" />
            {why}
          </span>
        )}
      </span>
      <span className="node-meter">
        <Meter
          segments={peer.online ? segments : []}
          total={Math.max(total * 1024 ** 2, used)}
          kind={shown ? kind : kindOf(worker?.card?.family ?? worker?.family)}
          width={barWidth(peers, total)}
        />
        <span className="numeric muted">
          {total > 0
            ? peer.online
              ? `${Math.round(used / GIB)} of ${Math.round(total / 1024)} GiB`
              : `${Math.round(total / 1024)} GiB`
            : ""}
        </span>
      </span>
    </button>
  );
}

function Steps({ first, at }: { first: string; at: number }) {
  return (
    <ol className="steps">
      {[first, "Load", "Ready"].map((label, i) => {
        const Icon = i < at ? CircleCheck : i === at ? LoaderCircle : Circle;
        return (
          <li
            key={label}
            className={"step" + (i < at ? " done" : i === at ? " now" : "")}
            aria-current={i === at ? "step" : undefined}
          >
            <Icon
              size={14}
              className={i === at ? "lt-spin" : undefined}
              aria-hidden="true"
            />
            {label}
          </li>
        );
      })}
    </ol>
  );
}

const layouts: Record<string, string> = {
  single: "One GPU",
  replicas: "Two independent replicas",
  tensor: "Tensor parallelism",
  pipeline: "Pipeline parallelism",
};

function Advice({
  profile,
  revision,
  version,
  pin,
  run,
}: {
  profile: string;
  revision: string;
  version: string;
  pin: (value: string) => void;
  run: App["run"];
}) {
  const [clients, setClients] = useState(profile === "gpt-oss" ? "4" : "8");
  const [shared, setShared] = useState(false);
  const [goal, setGoal] = useState("throughput");
  const [answer, setAnswer] = useState<Data | null>(null);
  const [pending, setPending] = useState(false);
  const exact = COMMIT.test(revision);
  async function compare() {
    setPending(true);
    setAnswer(null);
    if (!exact) {
      const catalog = (await run("profiles"))?.benchmarks?.models;
      if (catalog?.[profile]) pin(catalog[profile].revision);
      else
        setAnswer({
          message:
            "Enter a full model commit under More settings to compare placements.",
        });
    } else {
      setAnswer(
        await run("plan", {
          profile,
          revision,
          sglang_version: version,
          clients: Number(clients),
          goal,
          shared_prefix: shared,
        }),
      );
    }
    setPending(false);
  }
  const best = answer?.recommendation;
  return (
    <fieldset className="stack wide" disabled={pending}>
      <p className="muted">
        Check memory and compare one or two hosts. This leaves running workers
        in place.
      </p>
      {exact && (
        <>
          <div className="two">
            <Field label="Concurrent requests">
              <select
                className="in"
                value={clients}
                onChange={(e) => {
                  setClients(e.target.value);
                  setAnswer(null);
                }}
              >
                {[1, 2, 4, 8].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </Field>
            <Field label="Optimize for">
              <select
                className="in"
                value={goal}
                onChange={(e) => {
                  setGoal(e.target.value);
                  setAnswer(null);
                }}
              >
                <option value="throughput">Throughput</option>
                <option value="latency">First visible text</option>
              </select>
            </Field>
          </div>
          <label className="row">
            <input
              type="checkbox"
              checked={shared}
              onChange={(e) => {
                setShared(e.target.checked);
                setAnswer(null);
              }}
            />
            Requests share a prompt prefix
          </label>
        </>
      )}
      <div>
        <Button onClick={compare}>
          {pending
            ? "Checking…"
            : exact
              ? "Check placement"
              : "Use benchmark revision"}
        </Button>
      </div>
      {answer && (
        <div className="stack tight">
          {best ? (
            <>
              <strong>
                {layouts[best.layout]}, {best.source}
              </strong>
              {best.placements.map((p: Data) => (
                <span key={p.node} className="numeric">
                  {called(p.node)}, GPU {p.gpu}
                  {p.required_mib ? `, ${gib(p.required_mib)} GiB budget` : ""}
                  {p.action === "reuse"
                    ? `, Reuse ${p.id}`
                    : p.action === "evict_first"
                      ? `, Would need to stop ${p.id}`
                      : ""}
                </span>
              ))}
              {best.benchmark && (
                <span className="muted">
                  Benchmark, {best.benchmark.rate}{" "}
                  {best.benchmark.unit.startsWith("visible")
                    ? "visible tokens/s"
                    : "output tokens/s"}{" "}
                  , {Math.round(best.benchmark.ttft_ms)} ms to first text
                </span>
              )}
              {best.samples > 0 && (
                <span className="muted">
                  At least {best.samples} local samples per serving worker
                </span>
              )}
            </>
          ) : (
            <p className="muted">
              {answer.message ??
                "No eligible placement with a known memory budget. Check available GPUs and measured profiles."}
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}
