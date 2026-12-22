import { useState } from "react";
import {
  PROFILES,
  familyOf,
  gib,
  gpuList,
  holds,
  omniFamily,
  specialFamily,
  list,
  short,
  sum,
  word,
  type App,
  type Card,
  type Data,
  type Preset,
  type ModelCard,
} from "./data";
import { toolkitFix } from "./cluster";
import {
  PlacementReview,
  type Candidate,
  type Placement,
  type Tuning,
} from "./placement";
import { Button, Field, Section, Working } from "./ui";

const COMMIT = /^[0-9a-f]{40}$/;
// What a GPU's worker is doing, for states that hold it without serving.
const DOING: Record<string, string> = {
  provisioning: "setting up",
  updating: "updating",
  starting: "starting",
};

export function Deploy({
  run,
  go,
  peers,
  online,
  status,
  preset,
}: App & { preset: Preset }) {
  const old = preset.worker;
  const back = () =>
    preset.cardId
      ? go("Card", { cardId: preset.cardId, cardTab: "Deployment" })
      : go("Models");
  const card: ModelCard | undefined = preset.card ?? old?.card;
  const special = !!card && specialFamily(card.family);
  const omni = !!card && omniFamily(card.family);
  const [profile, choose] = useState<string>(
    card ? "card" : (old?.profile ?? "qwen3"),
  );
  const label = card?.name ?? PROFILES[profile].name;
  const [spot, pick] = useState<{ node: string; gpus: number[] }>(() => {
    if (old) return { node: old.node, gpus: old.gpus };
    if (preset.node) return { node: preset.node, gpus: preset.gpus ?? [] };
    const open = online.flatMap((p) =>
      p.cards.filter((c) => !c.worker).map((c) => ({ node: p.id, c })),
    );
    open.sort((a, b) => b.c.free - a.c.free);
    return open.length
      ? { node: open[0].node, gpus: [open[0].c.index] }
      : { node: status.id, gpus: [] };
  });
  const [typed, name] = useState<string | null>(old?.id ?? null);
  const [typedPort, listen] = useState<string | null>(
    old ? String(old.port) : null,
  );
  const [runtime, backend] = useState<string>(old?.runtime ?? "native");
  const [version, release] = useState<string>(
    old?.sglang_version ?? (omni ? "0.3.0" : "1.0.0"),
  );
  const [install, method] = useState<string>(old?.install ?? "auto");
  const [image, tag] = useState<string>(
    old?.image ?? "lmsysorg/sglang:latest-cu130",
  );
  const [revision, pin] = useState<string>(
    card?.revision ?? old?.revision ?? "main",
  );
  const [source, from] = useState("");
  const [split, span] = useState(false);
  const [meet, rendezvous] = useState("");
  const [stages, pipeline] = useState("1");
  const [pinned, protect] = useState<boolean>(old?.pinned ?? false);
  const [copying, copy] = useState(false);
  const [sent, send] = useState<{ node: string; id: string; at: number }>();

  const [tuning, tune] = useState<Tuning>(old?.tuning ?? { preset: "latency" });
  const [review, setReview] = useState<{ key: string; value: Placement }>();
  const [checking, setChecking] = useState(false);

  const { node } = spot;
  const peer = online.find((p) => p.id === node);
  const here = peer?.workers ?? [];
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
    .find((w) => w.id === alias && w.node !== node && holds(w));
  const clash =
    twin &&
    (card
      ? twin.card?.repo !== card.repo ||
        familyOf(twin.card?.family ?? "") !== familyOf(card.family)
      : twin.profile && twin.profile !== profile);
  let port = 30000;
  while (here.some((w) => w.id !== alias && w.port === port)) port++;
  const portText = typedPort ?? String(same?.port ?? port);

  // Replacing a worker frees the GPUs it is using now.
  const taken = (c: Card) => !!c.worker && c.worker.id !== alias;
  const cards = (peer?.cards ?? []).filter(
    (c) => spot.gpus.includes(c.index) && !taken(c),
  );
  const gpus = cards.map((c) => c.index);
  const room = (c: Card) => (c.worker?.id === alias ? c.total : c.free);
  const known = cards.every((c) => c.total > 0);
  const free =
    (sum(cards, room) / 1024) * (split ? Math.max(1, online.length) : 1);
  const need = PROFILES[profile]?.gib ?? 0;
  const fits = !known || free >= need;
  const sources = online.filter(
    (p) => p.id !== node && p.workers.some((w) => w.id === alias),
  );
  const toolkit = runtime === "native" && peer?.hardware?.native?.error;

  // Why no GPU can be chosen, when none is free on any online peer.
  const open = online.some((p) =>
    p.cards.some((c) => (p.id === node ? !taken(c) : !c.worker)),
  );
  const coming = online
    .flatMap((p) => p.workers)
    .find((w) => holds(w) && DOING[w.state]);
  const where = (w: { node: string; gpus: number[] }) =>
    gpuList(w.gpus) + (online.length > 1 ? ` on ${short(w.node)}` : "");
  const settingUp = peer?.workers.find((w) => DOING[w.state]);

  const reviewKey = JSON.stringify([runtime, install, tuning]);
  const placement = review?.key === reviewKey ? review.value : undefined;
  const checked =
    [placement?.selected, placement?.recommendation].find(
      (choice) =>
        choice &&
        choice.node === node &&
        JSON.stringify(choice.gpus) === JSON.stringify(gpus),
    ) ?? undefined;

  async function checkPlacement() {
    setChecking(true);
    setReview(undefined);
    try {
      const value = await run("plan", {
        card,
        alias,
        ...tuning,
        runtime,
        install,
        node,
        gpus,
      });
      if (value) setReview({ key: reviewKey, value });
    } finally {
      setChecking(false);
    }
  }
  function applyPlacement(choice: Candidate) {
    if (node !== choice.node) listen(null);
    pick({ node: choice.node, gpus: choice.gpus });
  }

  const problem = clash
    ? "Choose an alias that is not serving a different model."
    : !peer
      ? `${short(node)} is offline. Choose a GPU on another peer.`
      : !online.some((p) => p.cards.length)
        ? "No peer has an NVIDIA GPU. Check the NVIDIA driver on the machine that should run the model."
        : !gpus.length
          ? open
            ? "Choose at least one free GPU."
            : coming
              ? `No GPU is free. ${where(coming)} ${coming.gpus.length === 1 ? "is" : "are"} still ${DOING[coming.state]} ${coming.id}. Once it’s ready, you can stop it under Models to use ${coming.gpus.length === 1 ? "that GPU" : "those GPUs"} for another model.`
              : "No GPU is free. Stop a model under Models to free its GPU, or deploy with a running model’s name to replace it."
          : !fits
            ? `${label} needs about ${need} GiB, and ${gpus.length === 1 && !split ? "this GPU has" : "these GPUs have"} ${free.toFixed(1)} GiB free. Choose more GPUs or a smaller model.`
            : peer.busy
              ? settingUp
                ? `${short(node)} is still ${DOING[settingUp.state]} ${settingUp.id}. Wait for it to finish.`
                : `${short(node)} is busy with another change. Wait for it to finish.`
              : toolkit
                ? `${toolkitFix(toolkit)} Or choose Docker under Runtime settings.`
                : !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(alias)
                  ? "The name can use letters, numbers, dots, dashes and underscores."
                  : split && !COMMIT.test(revision)
                    ? "Splitting a model needs an exact model revision: the full 40-character commit."
                    : split &&
                        runtime === "docker" &&
                        !/@sha256:[a-f0-9]{64}$/.test(image)
                      ? "Splitting a model needs an image pinned by its sha256 digest."
                      : split && !/^[a-zA-Z0-9.-]+:[0-9]{1,5}$/.test(meet)
                        ? "Splitting a model needs a meeting address, such as 192.168.1.20:50000."
                        : card && !checked
                          ? "Check compatibility for these GPUs before deploying."
                          : checked?.errors.join(" ") || "";

  const toggle = (id: string, index: number) =>
    pick((s) => {
      if (s.node !== id) return { node: id, gpus: [index] };
      const has = s.gpus.includes(index);
      return {
        node: id,
        gpus: has
          ? s.gpus.filter((g) => g !== index)
          : [...s.gpus, index].sort((a, b) => a - b),
      };
    });

  async function deploy() {
    const spec: Data = {
      action: "deploy",
      profile,
      ...(card ? { card: placement?.card ?? card, tuning } : {}),
      id: alias,
      port: Number(portText),
      gpus,
      revision,
      pinned,
      ...(runtime === "native"
        ? { runtime, install, sglang_version: version }
        : { runtime, image }),
    };
    copy(!!source);
    const done = split
      ? await run("group", {
          ...spec,
          members: [node, ...online.map((p) => p.id).filter((k) => k !== node)],
          pp: Number(stages),
          rendezvous: meet,
        })
      : (!source || (await run("transfer", { node: source, id: alias }))) &&
        (await run("worker", { ...spec, node, import: !!source }));
    copy(false);
    if (done) send({ node, id: alias, at: Date.now() });
  }

  const live =
    sent &&
    online
      .find((p) => p.id === sent.node)
      ?.workers.find((w) => w.id === sent.id);
  // A remote peer's status can lag briefly behind the request it accepted.
  const settled =
    live &&
    (live.state === "ready" ||
      (live.state === "failed" && Date.now() - sent.at > 3000));
  const going = copying || (sent && !settled);

  return (
    <div className="page">
      <h1 className="title">{old ? "Change " + old.id : "Deploy model"}</h1>
      <fieldset className="stack gap" disabled={!!going}>
        <Section title="Model">
          {card ? (
            <div className="stack wrap">
              <strong>{card.name}</strong>
              <span className="code">
                {card.repo} · {card.revision}
              </span>
              <span>
                {card.quantization} · {card.implementation}
              </span>
              {Object.values(card.parts ?? {}).map((part) => (
                <span key={part.id}>
                  {part.family} · {part.repo} · {part.revision}
                </span>
              ))}
              {card.tokenizer && (
                <span>
                  Tokenizer · {card.tokenizer.repo} · {card.tokenizer.revision}
                </span>
              )}
            </div>
          ) : (
            <div className="two">
              {Object.entries(PROFILES).map(([key, p]) => (
                <label className="pick" key={key}>
                  <input
                    type="radio"
                    name="profile"
                    checked={profile === key}
                    onChange={() => choose(key)}
                  />
                  <span className="stack tight">
                    <span className="strong">{p.name}</span>
                    <span className="muted">{p.about}</span>
                    <span className="numeric muted">
                      {p.gib} GiB of weights
                    </span>
                  </span>
                </label>
              ))}
            </div>
          )}
          <Button onClick={() => go("Library")}>Model library</Button>
        </Section>

        {card && (
          <PlacementReview
            card={card}
            tuning={tuning}
            change={tune}
            placement={placement}
            checked={checked}
            pending={checking}
            check={checkPlacement}
            apply={applyPlacement}
          />
        )}
        {!card && runtime === "native" && (
          <details>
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
        <label className="row">
          <input
            type="checkbox"
            checked={pinned}
            onChange={(e) => protect(e.target.checked)}
          />
          Exclude this worker from eviction suggestions
        </label>
        <Section
          title="GPUs"
          note="Choose two on the same peer to split a model between them."
        >
          <div className="stack wide">
            {online
              .filter((p) => p.cards.length)
              .map((p) => (
                <div className="stack" key={p.id}>
                  <div>
                    <span className="code strong">{short(p.id)}</span>{" "}
                    {p.local && <span className="muted">This machine</span>}
                  </div>
                  <div className="two">
                    {p.cards.map((c) => {
                      const held = p.id === node ? taken(c) : !!c.worker;
                      return (
                        <label className="pick" key={c.index}>
                          <input
                            type="checkbox"
                            disabled={held}
                            checked={p.id === node && gpus.includes(c.index)}
                            onChange={() => toggle(p.id, c.index)}
                          />
                          <span className="stack tight">
                            <span>
                              GPU {c.index}{" "}
                              {c.worker
                                ? `is ${DOING[c.worker.state] ?? "running"} ${c.worker.id}`
                                : "is available"}
                            </span>
                            <span className="numeric muted">
                              {c.name}
                              {!held &&
                                c.total > 0 &&
                                `, ${gib(p.id === node ? room(c) : c.free)} GiB`}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            {!online.some((p) => p.cards.length) && (
              <p className="muted">No GPUs found on any online peer.</p>
            )}
          </div>
        </Section>

        <Section title={<label htmlFor="alias">Name apps will use</label>}>
          <div className="stack wide">
            <div className="stack tight">
              <input
                id="alias"
                className="in code"
                style={{ maxWidth: 320 }}
                value={typed ?? alias}
                onChange={(e) => name(e.target.value)}
              />
              <span className={clash ? "warn" : "muted"}>
                {clash
                  ? `${alias} on ${short(twin.node)} is a different model. Apps would get either one, so choose another name.`
                  : same && !sent
                    ? `${short(node)} already has a ${alias}. Deploying replaces it, once it has no active requests.`
                    : twin
                      ? `Peers that share a name share its requests, so this adds to ${alias} on ${short(twin.node)}.`
                      : !card && typed === null && alias !== profile
                        ? `${short(node)} already has a ${profile}, so this copy needs its own name.`
                        : "Apps ask for the model by this name."}
              </span>
            </div>
            <details>
              <summary>
                Runtime settings{" "}
                <span className="muted">
                  {runtime === "native"
                    ? (omni ? "SGLang Omni " : "SGLang ") + version
                    : "Docker"}
                  , port {portText}
                </span>
              </summary>
              <div className="two roomy">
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
                    <Field
                      label={omni ? "SGLang Omni version" : "SGLang version"}
                    >
                      <input
                        className="in code"
                        value={version}
                        onChange={(e) => release(e.target.value)}
                      />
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
                            {short(p.id)}
                          </option>
                        ))}
                    </select>
                  </Field>
                )}
              </div>
              {!card && peers.length > 1 && online.length > 1 && (
                <div className="stack" style={{ paddingTop: 16 }}>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={split}
                      onChange={(e) => span(e.target.checked)}
                    />
                    Split the model across{" "}
                    {online.length === 2
                      ? "both"
                      : "all " + word(online.length)}{" "}
                    online peers
                  </label>
                  {split && (
                    <>
                      <p className="muted">
                        Every peer needs the same kind of GPU at the same
                        numbers. {short(node)} leads the group.
                      </p>
                      <div className="two" style={{ gap: 16 }}>
                        <Field label={"Meeting address on " + short(node)}>
                          <input
                            className="in code"
                            placeholder="192.168.1.20:50000"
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
                      </div>
                    </>
                  )}
                </div>
              )}
            </details>
          </div>
        </Section>
      </fieldset>

      <div className="bar">
        {going ? (
          <>
            <div className="grow">
              <Working>
                {copying
                  ? `Copying weights from ${short(source)}`
                  : `Provisioning ${sent!.id}: installing SGLang, downloading the weights and loading the model`}
              </Working>
            </div>
            {!copying && (
              <Button onClick={back}>
                {preset.cardId ? "View deployment" : "Follow it in Models"}
              </Button>
            )}
          </>
        ) : live?.state === "ready" ? (
          <>
            <div className="prose grow">{sent!.id} is ready for requests.</div>
            <Button onClick={back}>
              {preset.cardId ? "View deployment" : "See it in Models"}
            </Button>
            {live.chat_capable !== false && (
              <Button
                variant="primary"
                onClick={() => go("Conversations", { worker: live })}
              >
                Try it
              </Button>
            )}
          </>
        ) : (
          <>
            <div
              role="status"
              className={
                "prose grow wrap" +
                (live?.error ? " bad" : problem ? " warn" : "")
              }
            >
              {live?.error
                ? `${live.error.replace(/\.?$/, ".")} Change the settings or deploy again.`
                : problem ||
                  (split
                    ? `${label} across ${list(online.map((p) => short(p.id)))}, ${gpuList(gpus)} on each.`
                    : `${label} on ${short(node)}, ${gpuList(gpus)}.`)}
            </div>
            <Button variant="ghost" onClick={back}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!!problem} onClick={deploy}>
              Deploy model
            </Button>
          </>
        )}
      </div>
    </div>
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
            "Enter a full model commit under Runtime settings to compare placements.",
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
                {layouts[best.layout]} · {best.source}
              </strong>
              {best.placements.map((p: Data) => (
                <span key={p.node} className="numeric">
                  {short(p.node)} · GPU {p.gpu}
                  {p.required_mib ? ` · ${gib(p.required_mib)} GiB budget` : ""}
                  {p.action === "reuse"
                    ? ` · Reuse ${p.id}`
                    : p.action === "evict_first"
                      ? ` · Would need to stop ${p.id}`
                      : ""}
                </span>
              ))}
              {best.benchmark && (
                <span className="muted">
                  Benchmark · {best.benchmark.rate}{" "}
                  {best.benchmark.unit.startsWith("visible")
                    ? "visible tokens/s"
                    : "output tokens/s"}{" "}
                  · {Math.round(best.benchmark.ttft_ms)} ms to first text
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
