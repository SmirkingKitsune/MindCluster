import { useEffect, useState } from "react";
import { call, called, reason, type App, type Data } from "./data";
import { Button, Confirm, Copy, Field, Section, State, Working } from "./ui";

type Model = Data & { id: string; endpoints: string[]; availability: string };
type Endpoint = {
  id: string;
  target: string;
  model: string;
  ready: boolean;
  routes: string[];
  machines: { id: string; name: string; state: string }[];
};
type Probe = {
  url: string;
  ok: boolean;
  status: number;
  ms: number;
  machine: string;
  error: string;
};
type Style = "openai" | "anthropic";

const messages = (route: string) => route.startsWith("/v1/messages");
// The kinds of app there are, by the API they were written for. Each wants its base
// address written its own way.
const STYLES: Record<
  Style,
  {
    title: string;
    about: string;
    base: string;
    test: string;
    takes: (route: string) => boolean;
    setup: (base: string, model: string) => string;
  }
> = {
  openai: {
    title: "Apps made for OpenAI",
    about: "The base URL ends in /v1.",
    base: "/v1",
    test: "/v1/chat/completions",
    takes: (route) => !messages(route),
    setup: (base, model) =>
      `export OPENAI_BASE_URL='${base}'\nexport OPENAI_API_KEY='YOUR_KEY'\n# Model name: ${model}`,
  },
  anthropic: {
    title: "Apps made for Anthropic’s Claude",
    about:
      "The base URL has nothing after it: the app adds /v1/messages itself.",
    base: "",
    test: "/v1/messages",
    takes: messages,
    setup: (base, model) =>
      `export ANTHROPIC_BASE_URL='${base}'\nexport ANTHROPIC_API_KEY='YOUR_KEY'\n# Model name: ${model}`,
  },
};

/** One kind of address, with what to copy and a test that uses it for real. */
function Address({
  style,
  origin,
  network,
  endpoint,
  model,
  routes,
}: {
  style: Style;
  origin: string;
  network: boolean;
  endpoint: string;
  // What an app would call the model.
  model: string;
  routes: string[];
}) {
  const kind = STYLES[style];
  const base = origin + (endpoint ? "/e/" + endpoint : "") + kind.base;
  const [busy, wait] = useState(false);
  const [result, show] = useState<Probe>();
  const [error, warn] = useState("");
  // An answer is about the address and model it was asked with.
  useEffect(() => {
    show(undefined);
    warn("");
  }, [base, model]);
  const usable = routes.filter(kind.takes);
  const testable = usable.includes(kind.test);
  async function test() {
    wait(true);
    show(undefined);
    warn("");
    try {
      show(await call("probe", { style, network, endpoint, model }));
    } catch (e) {
      warn(reason(e));
    } finally {
      wait(false);
    }
  }
  return (
    <section className="stack" aria-label={kind.title}>
      <div className="stack tight">
        <h3 className="label">{kind.title}</h3>
        <div className="copybox">
          <span className="code wrap" data-testid={"base-" + style}>
            {base}
          </span>
          <Copy text={base} />
          <Button size="sm" disabled={!testable || busy} onClick={test}>
            Test
          </Button>
        </div>
        <span className="muted">{kind.about}</span>
      </div>
      {!model ? null : usable.length ? (
        <span className="muted wrap">
          Routes for {model}: <span className="code">{usable.join(", ")}</span>
        </span>
      ) : (
        <span className="warn">
          {style === "anthropic"
            ? `${model} doesn’t work with these apps. They need a text generation model.`
            : `${model} has no routes for these apps.`}
        </span>
      )}
      {busy && <Working>Waiting for {model} to answer</Working>}
      {result && (
        <span role="status" className={"wrap" + (result.ok ? "" : " bad")}>
          {result.ok
            ? `It works. ${result.machine || "The model"} answered in ${result.ms < 100 ? "under 0.1" : (result.ms / 1000).toFixed(1)} s.`
            : result.error}
        </span>
      )}
      {error && (
        <span role="alert" className="bad wrap">
          {error}
        </span>
      )}
      {model && usable.length > 0 && (
        <details>
          <summary>Settings to copy</summary>
          <div className="stack tight">
            <pre className="card-code">{kind.setup(base, model)}</pre>
            <div>
              <Copy text={kind.setup(base, model)} label="Copy settings" />
            </div>
          </div>
        </details>
      )}
    </section>
  );
}

/** The machines that have a model, and how it is on each. */
function Machines({ rows }: { rows: { id: string; state: string }[] }) {
  if (!rows.length) return <span className="muted">No machine has it</span>;
  return (
    <div className="stack tight">
      {rows.map(({ id, state }) => (
        <div className="row" key={id}>
          <span className="code">{called(id)}</span>
          {state === "offline" ? (
            <span className="warn">Offline</span>
          ) : (
            <State value={state} />
          )}
        </div>
      ))}
    </div>
  );
}

function Named({
  run,
  models,
  rows,
  reload,
}: {
  run: App["run"];
  models: Model[];
  rows: Endpoint[];
  reload: () => Promise<unknown>;
}) {
  const [name, type] = useState("");
  const [target, aim] = useState("");
  const [removing, ask] = useState<Endpoint>();
  const chosen = target || models[0]?.id || "";
  const taken = rows.some((row) => row.id === name);
  const shaped = /^[a-z0-9][a-z0-9-]{0,47}$/.test(name);
  const save = async (data: Data) => {
    const saved = await run("endpoints", { action: "save", ...data });
    await reload();
    return saved;
  };
  return (
    <Section
      title="Named endpoints"
      note="An address of its own for one model. Point it at a different model whenever you like: the apps that use it stay as they are."
    >
      <div className="stack wide">
        {rows.length > 0 && (
          <table>
            <thead>
              <tr>
                <th style={{ width: "26%" }}>Address</th>
                <th style={{ width: "34%" }}>Goes to</th>
                <th style={{ width: "28%" }}>Answered by</th>
                <td style={{ width: "12%" }} />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <th scope="row" className="code wrap">
                    /e/{row.id}
                  </th>
                  <td>
                    <select
                      className="in"
                      aria-label={"Model for " + row.id}
                      value={row.target}
                      onChange={(e) =>
                        save({ name: row.id, target: e.target.value })
                      }
                    >
                      {!models.some((m) => m.id === row.target) && (
                        <option value={row.target}>{row.target}</option>
                      )}
                      {models.map((m) => (
                        <option key={m.id}>{m.id}</option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <Machines rows={row.machines} />
                  </td>
                  <td className="end">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={"Remove " + row.id}
                      onClick={() => ask(row)}
                    >
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {models.length ? (
          <form
            className="row"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await save({ name, target: chosen })) type("");
            }}
          >
            <input
              className="in code grow"
              aria-label="Endpoint name"
              placeholder="Name, such as coding"
              value={name}
              onChange={(e) => type(e.target.value.trim().toLowerCase())}
            />
            <select
              className="in grow"
              aria-label="Endpoint model"
              value={chosen}
              onChange={(e) => aim(e.target.value)}
            >
              {models.map((m) => (
                <option key={m.id}>{m.id}</option>
              ))}
            </select>
            <Button type="submit" disabled={!shaped || taken}>
              Create endpoint
            </Button>
          </form>
        ) : (
          <p className="muted">Deploy a model to give it an endpoint.</p>
        )}
        {name && !shaped && (
          <span className="bad">
            Use lowercase letters, digits and hyphens, up to 48.
          </span>
        )}
        {taken && (
          <span className="bad">
            There’s already an endpoint called {name}. Change its model above.
          </span>
        )}
      </div>
      {removing && (
        <Confirm
          title={`Remove the endpoint ${removing.id}?`}
          keep="Keep endpoint"
          action="Remove endpoint"
          onClose={() => ask(undefined)}
          onConfirm={async () => {
            await run("endpoints", { action: "delete", name: removing.id });
            await reload();
            ask(undefined);
          }}
        >
          Apps that use /e/{removing.id} stop working. {removing.target} keeps
          running, and other addresses still reach it.
        </Confirm>
      )}
    </Section>
  );
}

function Network({ run, status }: App) {
  const now: Data | null = status.options.network;
  const saved = now?.address ?? "";
  const [found, know] = useState<{ name: string; address: string }[]>([]);
  const [managed, manage] = useState(true);
  const [address, choose] = useState(saved);
  const [saving, wait] = useState(false);
  useEffect(() => {
    call("addresses")
      .then(know)
      .catch(() => {});
    call("daemon")
      .then((d) => manage(d.managed))
      .catch(() => {});
  }, []);
  useEffect(() => choose(saved), [saved]);
  return (
    <Section
      title="Apps on other machines"
      note={
        managed
          ? "Off unless you turn it on. Saving restarts the local daemon. Deployed models keep running."
          : "This daemon wasn’t started by the app. Set api_address in its JSON configuration and restart it there."
      }
    >
      <div className="stack wide">
        <Field label="Take requests from other machines at">
          <select
            className="in"
            value={address}
            disabled={!managed}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">Off, only apps on this machine</option>
            {saved && !found.some((f) => f.address === saved) && (
              <option value={saved}>{saved}, not connected</option>
            )}
            {found.map((f) => (
              <option key={f.address} value={f.address}>
                {f.address} on {f.name}
              </option>
            ))}
          </select>
        </Field>
        {address && (
          <span className="warn">
            This address is plain HTTP, so keys and chats cross that network
            unencrypted. Use it only on a private network you trust, such as
            Tailscale or your home network.
          </span>
        )}
        {now && (
          <span className={now.listening ? "muted" : "bad"} role="status">
            {now.listening
              ? `Taking requests at http://${now.address}:${now.port}. Every request needs an application key, and the cluster can’t be managed from there.`
              : `Not reachable at ${now.address}. ${now.error ?? ""}`}
          </span>
        )}
        {managed && (
          <div className="row">
            <Button
              disabled={address === saved || saving}
              onClick={async () => {
                wait(true);
                await run("configure", { api_address: address });
                wait(false);
              }}
            >
              {saving ? "Restarting" : "Save and restart"}
            </Button>
          </div>
        )}
      </div>
    </Section>
  );
}

export function Connect(app: App) {
  const { status, workers, tick, go, run } = app;
  const [models, fill] = useState<Model[]>();
  const [rows, set] = useState<Endpoint[]>([]);
  const [aliases, name] = useState<{ id: string; target: string }[]>([]);
  const [error, warn] = useState("");
  const [away, move] = useState(false);
  const [endpoint, enter] = useState("");
  const [picked, pick] = useState("");
  const load = () =>
    Promise.all([
      call("models").then((r) => fill(r.data)),
      call("endpoints").then(set),
      call("aliases", { action: "list" }).then(name),
    ])
      .then(() => warn(""))
      .catch((e) => warn(reason(e)));
  // Again when a model comes or goes.
  const deployed = workers.map((w) => w.node + w.id + w.state).join();
  useEffect(() => {
    load();
  }, [tick, deployed]);

  const network: Data | null = status.options.network;
  const outside = away && !!network?.listening;
  const origin = outside
    ? `http://${network!.address}:${network!.port}`
    : `http://127.0.0.1:${status.options.port}`;
  const custom = rows.find((row) => row.id === endpoint);
  const every = models ?? [];
  const model = every.find((m) => m.id === picked) ?? every[0];
  // An alias or adapter answers wherever its model does.
  const target = aliases.find((a) => a.id === model?.id)?.target ?? model?.id;
  const holders = workers.filter(
    (w) => w.id === target?.split(":")[0] && !w.rank,
  );
  const machines = custom
    ? custom.machines
    : holders.map((w) => ({ id: w.node, state: w.state }));
  return (
    <div className="page">
      <div className="stack tight">
        <h1 className="title">Connect</h1>
        <p className="prose muted">
          Use the cluster’s models from other apps. An app needs an address, a
          model name and an application key.
        </p>
      </div>
      {error && (
        <p role="alert" className="bad">
          {error}
        </p>
      )}
      <Section
        title="Addresses"
        note="This machine takes the request and hands it to a machine that has the model."
      >
        <div className="stack gap">
          <div className="two" style={{ gap: 16 }}>
            <Field label="The app runs on">
              <select
                className="in"
                value={outside ? "network" : ""}
                onChange={(e) => move(!!e.target.value)}
              >
                <option value="">This machine</option>
                <option value="network" disabled={!network?.listening}>
                  Another machine{network?.listening ? "" : ", turned off"}
                </option>
              </select>
            </Field>
            <Field label="Endpoint">
              <select
                className="in"
                value={custom?.id ?? ""}
                onChange={(e) => enter(e.target.value)}
              >
                <option value="">Every model</option>
                {rows.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.id}
                  </option>
                ))}
              </select>
            </Field>
            {!custom && (
              <Field label="Model">
                <select
                  className="in"
                  value={model?.id ?? ""}
                  disabled={!every.length}
                  onChange={(e) => pick(e.target.value)}
                >
                  {!every.length && <option value="">None running</option>}
                  {every.map((m) => (
                    <option key={m.id}>{m.id}</option>
                  ))}
                </select>
              </Field>
            )}
          </div>
          {models && !every.length && (
            <div className="row">
              <span className="muted">
                No model is running, so there’s nothing to connect to yet.
              </span>
              <Button size="sm" onClick={() => go("Models")}>
                Open Models
              </Button>
            </div>
          )}
          {(custom || model) && (
            <div className="stack tight" data-testid="destination">
              <span>
                {custom ? (
                  <>
                    Requests go to <strong>{custom.model}</strong>, whatever
                    model the app names. Answered by:
                  </>
                ) : (
                  <>
                    <strong>{model!.id}</strong>
                    {target !== model!.id && ` is ${target}, and`} is answered
                    by:
                  </>
                )}
              </span>
              <Machines rows={machines} />
            </div>
          )}
          {(Object.keys(STYLES) as Style[]).map((style) => (
            <Address
              key={style}
              style={style}
              origin={origin}
              network={outside}
              endpoint={custom?.id ?? ""}
              model={custom?.id ?? model?.id ?? ""}
              routes={custom?.routes ?? model?.endpoints ?? []}
            />
          ))}
          <div className="row">
            <span className="muted">
              Each app should have a key of its own.
            </span>
            <Button size="sm" variant="ghost" onClick={() => go("Settings")}>
              Issue a key in Settings
            </Button>
          </div>
        </div>
      </Section>
      <Named run={run} models={every} rows={rows} reload={load} />
      <Network {...app} />
    </div>
  );
}
