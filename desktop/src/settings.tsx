import { useEffect, useRef, useState } from "react";
import {
  call,
  called,
  lastSeen,
  list,
  plural,
  reason,
  short,
  type App,
  type Data,
  type Peer,
  type User,
} from "./data";
import { toolkitFix } from "./cluster";
import { Markdown } from "./markdown";
import { Button, Confirm, Copy, Field, Section, Working } from "./ui";

const LOCAL = /\/\/(127\.|localhost)/;

function Pair({ run, status }: App) {
  const [invite, make] = useState<{ text: string; until: number }>();
  const [now, clock] = useState(Date.now());
  const [incoming, paste] = useState("");
  const [joined, join] = useState<{ id: string; name?: string }>();
  useEffect(() => {
    if (!invite) return;
    const timer = setInterval(() => clock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [invite]);
  const left = invite ? Math.max(0, Math.ceil((invite.until - now) / 1000)) : 0;
  let offer: Data | undefined;
  try {
    const q = JSON.parse(incoming);
    if (q?.id && q.url && q.invite && q.pin) offer = q;
  } catch {}
  return (
    <Section
      title="Pair a peer"
      note="Only pair machines you control. Every peer gets all saved chats, memories and application access."
    >
      <div className="stack gap">
        <div className="stack">
          <h3 className="label">Invite another machine to this cluster</h3>
          {left > 0 ? (
            <>
              <div className="copybox">
                <span className="code cut" data-testid="invitation">
                  {invite!.text}
                </span>
                <Copy text={invite!.text} />
              </div>
              <div className="muted">
                Paste it into Settings on the other machine. It works once and
                expires in{" "}
                <span className="numeric">
                  {Math.floor(left / 60)} min {left % 60} s
                </span>
                .
              </div>
            </>
          ) : (
            <div className="row">
              <Button
                onClick={async () => {
                  const r = await run("invite");
                  if (!r) return;
                  clock(Date.now());
                  make({
                    text: JSON.stringify(r),
                    until: Date.now() + 300000,
                  });
                }}
              >
                Create invitation
              </Button>
              {invite && (
                <span className="muted">That invitation expired.</span>
              )}
            </div>
          )}
          {LOCAL.test(status.endpoint) && (
            <div className="warn">
              Other machines can’t reach this one yet. Set its address under
              This machine before you invite them.
            </div>
          )}
        </div>
        <div className="stack">
          <label className="label" htmlFor="join">
            Or join another cluster
          </label>
          <div className="row">
            <div className="grow">
              <input
                id="join"
                className="in code"
                placeholder="Paste an invitation"
                value={incoming}
                onChange={(e) => {
                  paste(e.target.value);
                  join(undefined);
                }}
              />
            </div>
            <Button
              disabled={!offer}
              onClick={async () => {
                const r = await run("pair", offer);
                if (!r) return;
                join(r);
                paste("");
              }}
            >
              Join cluster
            </Button>
          </div>
          {offer && (
            <div>
              This joins the cluster of{" "}
              <span className="code strong">
                {offer.name || short(offer.id)}
              </span>
              .
            </div>
          )}
          {incoming.trim() && !offer && (
            <div className="bad">
              That isn’t a complete invitation. Copy the whole line from the
              other machine.
            </div>
          )}
          {joined && (
            <div role="status">
              Paired with{" "}
              <span className="code strong">
                {joined.name || short(joined.id)}
              </span>
              .
            </div>
          )}
        </div>
      </div>
    </Section>
  );
}

function Members({ run, peers }: App) {
  const [target, ask] = useState<Peer>();
  const others = peers.filter((p) => !p.local);
  if (!others.length) return null;
  return (
    <Section
      title="Paired machines"
      note="Remove a machine you no longer use or trust. It keeps what it already has, but gets nothing new and can’t sync or pair again."
    >
      <div className="stack wide">
        <table>
          <thead>
            <tr>
              <th>Machine</th>
              <th>ID</th>
              <th>Connection</th>
              <td />
            </tr>
          </thead>
          <tbody>
            {others.map((peer) => (
              <tr key={peer.id}>
                <th scope="row" className="code strong">
                  {peer.name || "Unnamed"}
                </th>
                <td className="code muted">{short(peer.id)}</td>
                <td className={peer.online ? "muted" : "warn"}>
                  {peer.online
                    ? "Online"
                    : "Offline, " + lastSeen(peer.last_seen)}
                </td>
                <td style={{ textAlign: "right" }}>
                  <Button
                    variant="danger"
                    aria-label={"Remove " + called(peer.id)}
                    onClick={() => ask(peer)}
                  >
                    Remove
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {target && (
        <Confirm
          title={`Remove ${called(target.id)} from the cluster?`}
          keep="Keep machine"
          action="Remove machine"
          onClose={() => ask(undefined)}
          onConfirm={async () => {
            await run("unpair", { id: target.id });
            ask(undefined);
          }}
        >
          Every peer stops sending it data and refuses its requests once they
          hear of the removal. It keeps the chats, memories and keys it already
          has, so wipe it if it might be compromised. To pair the machine again,
          first delete key.pem and cert.pem from its data folder. Upgrade every
          peer first: after a removal, older versions can’t sync with this one.
        </Confirm>
      )}
    </Section>
  );
}

function limitText(limits?: Data) {
  const parts = [];
  if (limits?.concurrency) parts.push(`${limits.concurrency} at once`);
  if (limits?.requests_per_minute)
    parts.push(`${limits.requests_per_minute} a minute`);
  return parts.length ? parts.join(", ") : "No limit";
}

function Limits({
  app,
  run,
  several,
  onClose,
}: {
  app: Data;
  run: App["run"];
  several: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  const [most, setMost] = useState(String(app.limits?.concurrency ?? ""));
  const [rate, setRate] = useState(
    String(app.limits?.requests_per_minute ?? ""),
  );
  const [failed, fail] = useState(false);
  return (
    <dialog ref={ref} aria-label={`Limits for ${app.name}`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          const limits = {
            concurrency: most ? Number(most) : null,
            requests_per_minute: rate ? Number(rate) : null,
          };
          if (await run("limits", { id: app.id, limits })) onClose();
          else fail(true);
        }}
      >
        <h2 className="title">Limits for {app.name}</h2>
        <p className="muted">
          Leave a field empty for no limit. Requests over a limit get a 429
          reply.
          {several &&
            " Each machine counts the requests it receives, so the key can use this much on every machine."}
        </p>
        <Field label="Requests at once">
          <input
            className="in"
            type="number"
            min={1}
            max={1024}
            step={1}
            value={most}
            onChange={(e) => setMost(e.target.value)}
          />
        </Field>
        <Field label="Requests a minute">
          <input
            className="in"
            type="number"
            min={1}
            max={100000}
            step={1}
            value={rate}
            onChange={(e) => setRate(e.target.value)}
          />
        </Field>
        {failed && (
          <p className="bad" role="alert">
            The limits weren’t saved.
          </p>
        )}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary">
            Save limits
          </Button>
        </div>
      </form>
    </dialog>
  );
}

// The people who share the cluster. Each has chats, memories, files and agents of their
// own, on whichever machine they use.
function Users({ run, tick, status }: App) {
  const [rows, set] = useState<Data[]>([]);
  const [name, type] = useState("");
  const [renaming, rename] = useState<Data>();
  const [target, ask] = useState<Data>();
  useEffect(() => {
    call("users")
      .then(set)
      .catch(() => {});
  }, [tick, JSON.stringify(status.users)]);
  const has = (u: Data) =>
    list([
      plural(u.chats, "chat"),
      u.memories === 1 ? "1 memory" : `${u.memories} memories`,
      plural(u.agents, "agent"),
    ]);
  // A desktop without a user goes to the next one made here.
  const claims = !status.user;
  return (
    <Section
      title="Users"
      note="Each user has their own chats, memory, files and agents, and an application key gives an app one user’s. There are no passwords: anyone who can open this app can switch users."
    >
      <div className="stack wide">
        {rows.length > 0 && (
          <table>
            <thead>
              <tr>
                <th style={{ width: "28%" }}>User</th>
                <th style={{ width: "40%" }}>Has</th>
                <th style={{ width: "10%" }}>Keys</th>
                <td style={{ width: "22%" }} />
              </tr>
            </thead>
            <tbody>
              {rows.map((u) => (
                <tr key={u.id}>
                  <th scope="row" className="wrap">
                    {u.name}
                    {u.id === status.user && (
                      <span className="muted"> · this desktop</span>
                    )}
                  </th>
                  <td>{has(u)}</td>
                  <td className="numeric">{u.keys.length}</td>
                  <td className="end">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={"Rename " + u.name}
                      onClick={() => rename(u)}
                    >
                      Rename
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={"Delete " + u.name}
                      onClick={() => ask(u)}
                    >
                      Delete
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <form
          className="row"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await run("users", { action: "create", name: name.trim() }))
              type("");
          }}
        >
          <input
            className="in grow"
            aria-label="New user’s name"
            placeholder="Name"
            maxLength={64}
            value={name}
            onChange={(e) => type(e.target.value)}
          />
          <Button type="submit" disabled={!name.trim()}>
            Add user
          </Button>
        </form>
        {claims && (
          <span className="muted">
            {rows.length
              ? "This desktop has no user, so a new one gets it, with the chats and memory saved on it."
              : "The first user gets this desktop, with the chats, memory and agents already here."}
          </span>
        )}
      </div>
      {renaming && (
        <Rename user={renaming} run={run} onClose={() => rename(undefined)} />
      )}
      {target && (
        <Confirm
          title={`Delete ${target.name}?`}
          keep="Keep user"
          action="Delete user"
          onClose={() => ask(undefined)}
          onConfirm={async () => {
            await run("users", { action: "delete", id: target.id });
            ask(undefined);
          }}
        >
          This deletes {has(target)} on every machine, and it can’t be undone.
          {target.keys.length > 0 &&
            rows.length > 1 &&
            ` ${target.keys.length === 1 ? "Their key stops" : `Their ${target.keys.length} keys stop`} working until you choose another user for ${target.keys.length === 1 ? "it" : "them"}.`}
        </Confirm>
      )}
    </Section>
  );
}

/** Asked before a key with saved chats of its own starts showing a user's. */
export function Handover({
  app,
  name,
  user,
  here,
  onClose,
  onConfirm,
}: {
  app: Data;
  name: string;
  user: User;
  // It's this desktop's own key.
  here?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Confirm
      title={`Use ${user.name}’s chats for ${name}?`}
      keep="Leave it"
      action={`Use ${user.name}’s`}
      onClose={onClose}
      onConfirm={onConfirm}
    >
      It has {plural(app.own_chats, "saved chat")} of its own. They aren’t
      deleted or added to {user.name}’s, but you won’t see them unless you
      choose No user for this key in Settings.
      {here &&
        " To keep them in view, add a user in Settings instead: a new user gets this desktop’s chats."}
    </Confirm>
  );
}

function Rename({
  user,
  run,
  onClose,
}: {
  user: Data;
  run: App["run"];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  const [name, type] = useState<string>(user.name);
  const [failed, fail] = useState(false);
  return (
    <dialog ref={ref} aria-label={`Rename ${user.name}`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          const change = { action: "rename", id: user.id, name: name.trim() };
          if (await run("users", change)) onClose();
          else fail(true);
        }}
      >
        <h2 className="title">Rename {user.name}</h2>
        <Field label="Name">
          <input
            className="in"
            maxLength={64}
            value={name}
            onChange={(e) => type(e.target.value)}
          />
        </Field>
        {failed && (
          <p className="bad" role="alert">
            The name wasn’t saved. Another user may have it.
          </p>
        )}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!name.trim()}>
            Save name
          </Button>
        </div>
      </form>
    </dialog>
  );
}

function Keys({ run, tick, peers, status }: App) {
  const [apps, set] = useState<Data[]>([]);
  const [name, type] = useState("");
  const [saves, allow] = useState(false);
  const [issued, reveal] = useState<{ name: string; key: string }>();
  const [target, ask] = useState<Data>();
  const [limiting, limit] = useState<Data>();
  const users: User[] = status.users ?? [];
  const [whose, own] = useState("");
  // A key whose own chats would go out of sight, and the user chosen for it.
  const [moving, move] = useState<{ key: Data; user: User }>();
  const assign = (key: Data, account: string) =>
    run("users", { action: "assign", key: key.id, account });
  // Every machine's app has a key called Desktop.
  const label = (a: Data) => {
    const peer = peers.find((p) => p.application === a.id);
    return peer ? `${a.name} on ${called(peer.id)}` : a.name;
  };
  useEffect(() => {
    call("applications")
      .then(set)
      .catch(() => {});
  }, [tick]);
  const away = peers.filter((p) => !p.online).map((p) => called(p.id));
  return (
    <Section
      title="Application keys"
      note={
        users.length
          ? "Give each app its own key, and choose whose chats and memory it uses. A key without a user has its own."
          : "Give each app its own key. Apps can’t see each other’s chats or memories."
      }
    >
      <div className="stack wide">
        <table>
          <thead>
            <tr>
              <th style={{ width: "24%" }}>Application</th>
              <th style={{ width: "14%" }}>{users.length ? "User" : "ID"}</th>
              <th style={{ width: "22%" }}>Saving</th>
              <th style={{ width: "20%" }}>Limits</th>
              <td style={{ width: "20%" }} />
            </tr>
          </thead>
          <tbody>
            {apps.map((a) => (
              <tr key={a.id}>
                <th scope="row" className="wrap">
                  {label(a)}
                </th>
                {users.length ? (
                  <td>
                    <select
                      className="in"
                      aria-label={"User for " + label(a)}
                      value={users.some((u) => u.id === a.user) ? a.user : ""}
                      onChange={(e) => {
                        const user = users.find((u) => u.id === e.target.value);
                        if (user && !a.user && a.own_chats)
                          move({ key: a, user });
                        else assign(a, user?.id ?? "");
                      }}
                    >
                      <option value="">
                        {a.user && !users.some((u) => u.id === a.user)
                          ? "Deleted user"
                          : "No user"}
                      </option>
                      {users.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name}
                        </option>
                      ))}
                    </select>
                  </td>
                ) : (
                  <td className="code muted">{short(a.id)}</td>
                )}
                <td>{a.state ? "Chats and memory" : "Nothing is saved"}</td>
                <td>{limitText(a.limits)}</td>
                <td className="end">
                  {a.name === "Desktop" ? (
                    <span className="muted">
                      {!status.application || a.id === status.application
                        ? "This app"
                        : "A paired machine’s app"}
                    </span>
                  ) : (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={"Limits for " + a.name}
                        onClick={() => limit(a)}
                      >
                        Limits
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={"Revoke " + a.name}
                        onClick={() => ask(a)}
                      >
                        Revoke
                      </Button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <form
          className="row"
          style={{ columnGap: 16 }}
          onSubmit={async (e) => {
            e.preventDefault();
            const title = name.trim();
            if (!title) return;
            const r = await run("issue", {
              name: title,
              state: saves,
              ...(whose ? { account: whose } : {}),
            });
            if (!r) return;
            reveal({ name: title, key: r.key });
            type("");
            allow(false);
          }}
        >
          <div style={{ flex: "1 1 180px" }}>
            <input
              className="in"
              aria-label="Application name"
              placeholder="Application name"
              maxLength={128}
              value={name}
              onChange={(e) => type(e.target.value)}
            />
          </div>
          {users.length > 0 && (
            <select
              className="in"
              style={{ flex: "0 1 140px" }}
              aria-label="User for the new key"
              value={whose}
              onChange={(e) => own(e.target.value)}
            >
              <option value="">No user</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={saves}
              onChange={(e) => allow(e.target.checked)}
            />
            Let it save chats and memory
          </label>
          <Button type="submit" disabled={!name.trim()}>
            Issue key
          </Button>
        </form>
        {issued && (
          <div className="stack">
            <div>Copy the key for {issued.name} now. It’s shown only once.</div>
            <div className="copybox">
              <span className="code wrap" data-testid="key">
                {issued.key}
              </span>
              <Copy text={issued.key} />
            </div>
          </div>
        )}
      </div>
      {limiting && (
        <Limits
          app={limiting}
          run={run}
          several={peers.length > 1}
          onClose={() => limit(undefined)}
        />
      )}
      {moving && (
        <Handover
          app={moving.key}
          name={label(moving.key)}
          user={moving.user}
          onClose={() => move(undefined)}
          onConfirm={async () => {
            await assign(moving.key, moving.user.id);
            move(undefined);
          }}
        />
      )}
      {target && (
        <Confirm
          title={`Revoke the key for ${target.name}?`}
          keep="Keep key"
          action="Revoke key"
          onClose={() => ask(undefined)}
          onConfirm={async () => {
            await run("revoke", { id: target.id });
            ask(undefined);
          }}
        >
          This machine refuses the key straight away.
          {peers.length > 1 && " Other peers refuse it after their next sync"}
          {away.length > 0 &&
            `, so ${list(away)} will accept it until ${away.length === 1 ? "it reconnects" : "they reconnect"}`}
          {peers.length > 1 && "."}
        </Confirm>
      )}
    </Section>
  );
}

function Machine({
  run,
  status,
  theme,
  paint,
}: App & { theme: string; paint: (theme: string) => void }) {
  const [url, address] = useState<string>(status.endpoint);
  const [learn, extract] = useState<boolean>(status.options.extract);
  // Daemons before 0.6.1 never look, and don't say.
  const looks = status.options.engine_check_ms > 0;
  const [releases, look] = useState<boolean>(looks);
  const [managed, know] = useState(true);
  const [saving, wait] = useState(false);
  useEffect(() => {
    call("daemon").then((d) => know(d.managed));
  }, [status]);
  const shaped = /^https:\/\/[a-z0-9.-]+:[0-9]+$/i.test(url);
  const same =
    url === status.endpoint &&
    learn === status.options.extract &&
    releases === looks;
  return (
    <Section
      title="This machine"
      note={
        managed
          ? `Peers know it as ${called(status.id)}. Saving restarts the local daemon. Deployed models keep running.`
          : "This daemon wasn’t started by the app. Change its JSON configuration and restart it there."
      }
    >
      <div className="stack wide">
        <div className="stack tight">
          <label className="label" htmlFor="address">
            Address other peers use
          </label>
          <input
            id="address"
            className="in code"
            value={url}
            readOnly={!managed}
            onChange={(e) => address(e.target.value.trim())}
          />
          <span
            className={!shaped ? "bad" : LOCAL.test(url) ? "warn" : "muted"}
          >
            {!shaped
              ? "Use an HTTPS address with a port, such as https://192.168.1.20:9092."
              : LOCAL.test(url)
                ? "Other machines can’t reach this address, so they can’t pair with this one."
                : "Use a fixed address on a network you trust."}
          </span>
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={learn}
            disabled={!managed}
            onChange={(e) => extract(e.target.checked)}
          />
          Learn memories from saved chats
        </label>
        <div className="stack tight">
          <label className="check">
            <input
              type="checkbox"
              checked={releases}
              disabled={!managed}
              onChange={(e) => look(e.target.checked)}
            />
            Look for a newer SGLang once a day
          </label>
          <span className="muted">
            Asks PyPI, the Python package index, for its list of SGLang
            releases. Nothing about this machine or its models is sent.
          </span>
        </div>
        {managed && (
          <div className="row">
            <Button
              disabled={!shaped || same || saving}
              onClick={async () => {
                wait(true);
                await run("configure", {
                  advertise: url,
                  peer_bind: LOCAL.test(url) ? "127.0.0.1" : "0.0.0.0",
                  extract: learn,
                  releases,
                });
                wait(false);
              }}
            >
              {saving ? "Restarting" : "Save and restart"}
            </Button>
          </div>
        )}
        <div style={{ maxWidth: 240 }}>
          <Field label="Theme">
            <select
              className="in"
              value={theme}
              onChange={(e) => paint(e.target.value)}
            >
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </Field>
        </div>
      </div>
    </Section>
  );
}

// Start at boot: the daemon as a systemd user service, so this machine keeps
// serving with the window closed and comes back after a restart.
type Token = {
  source: "settings" | "environment" | null;
  ending?: string;
  account?: string | null;
};

// The token this peer's daemon uses to search, read and download from Hugging
// Face. It's sent to the daemon once and never shown again.
function HuggingFace() {
  const [token, setToken] = useState<Token>();
  const [typed, type] = useState("");
  const [busy, wait] = useState(false);
  const [problem, setProblem] = useState("");
  const [removing, confirmRemove] = useState(false);
  useEffect(() => {
    call("huggingface", { action: "token" })
      .then(setToken)
      .catch((e) => setProblem(reason(e)));
  }, []);
  async function send(body: Record<string, string>) {
    wait(true);
    setProblem("");
    try {
      setToken(await call("huggingface", body));
      type("");
    } catch (e) {
      setProblem(reason(e));
    } finally {
      wait(false);
    }
  }
  return (
    <Section
      title="Hugging Face"
      note="Gated and private repositories need an access token with read access. Create one at huggingface.co/settings/tokens. This peer’s daemon uses it to search, inspect and download, and other peers need their own."
    >
      <div className="stack wide">
        <p className={token?.source ? undefined : "muted"}>
          {!token
            ? problem
              ? "Couldn’t read which token the daemon uses."
              : "Checking the daemon’s token…"
            : token.source === "settings"
              ? `Using the token saved here, ending in ${token.ending}${
                  token.account ? `, for ${token.account}` : ""
                }.`
              : token.source === "environment"
                ? "Using HF_TOKEN from the daemon’s environment. A token saved here takes its place."
                : "No token. Public repositories work without one."}
        </p>
        <form
          className="stack tight"
          style={{ maxWidth: 520 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (typed.trim())
              send({ action: "save-token", token: typed.trim() });
          }}
        >
          <label className="label" htmlFor="hf-token">
            {token?.source === "settings"
              ? "Replace the token"
              : "Access token"}
          </label>
          <div className="row">
            <input
              id="hf-token"
              className="in code grow"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="hf_…"
              value={typed}
              aria-invalid={!!problem}
              onChange={(e) => type(e.target.value)}
            />
            <Button type="submit" disabled={!typed.trim() || busy}>
              {busy ? "Checking" : "Save token"}
            </Button>
          </div>
          <span
            className={problem ? "bad" : "muted"}
            role={problem ? "alert" : undefined}
          >
            {problem || "Saving checks the token with Hugging Face first."}
          </span>
        </form>
        {token?.source === "settings" && (
          <div className="row">
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => confirmRemove(true)}
            >
              Remove token
            </Button>
          </div>
        )}
      </div>
      {removing && (
        <Confirm
          title="Remove the Hugging Face token?"
          action="Remove token"
          keep="Keep it"
          onClose={() => confirmRemove(false)}
          onConfirm={async () => {
            confirmRemove(false);
            await send({ action: "remove-token" });
          }}
        >
          The daemon goes back to its own HF_TOKEN, if it has one. Gated and
          private repositories stop working otherwise.
        </Confirm>
      )}
    </Section>
  );
}

function Startup({ run }: App) {
  const [unit, know] = useState<Data>();
  // The state asked for while the daemon switches over.
  const [wanted, want] = useState<boolean>();
  useEffect(() => {
    call("service")
      .then(know)
      .catch(() => {});
  }, []);
  if (!unit) return null;
  const outside = unit.installed && !unit.ours;
  const on = !!unit.enabled;
  return (
    <Section
      title="Start at boot"
      note={
        !unit.available
          ? "Needs systemd’s user service manager, which isn’t running here."
          : outside
            ? `The service is set up outside the app, in ${unit.path}. Change it there.`
            : on
              ? `The daemon runs as the systemd user service ${unit.unit}. ${
                  unit.linger
                    ? "It starts when this computer boots, before anyone logs in,"
                    : "It starts when you log in"
                } and keeps running when you close the app.`
              : "Run the daemon as a systemd user service, so it starts when this computer boots and keeps running when you close the app. Deployed models keep running while it switches over."
      }
    >
      <div className="stack wide">
        <div className="row" style={{ columnGap: 16 }}>
          <label className="check">
            <input
              type="checkbox"
              checked={wanted ?? on}
              disabled={!unit.available || outside || wanted !== undefined}
              onChange={async (e) => {
                const enable = e.target.checked;
                want(enable);
                const next = await run("service", { enable });
                know(next ?? (await call("service").catch(() => unit)));
                want(undefined);
              }}
            />
            Start the daemon at boot
          </label>
          {wanted !== undefined && (
            <Working>
              {wanted ? "Handing over to systemd" : "Handing back to the app"}
            </Working>
          )}
        </div>
        {on && !outside && !unit.linger && (
          <div className="stack tight">
            <span className="muted">
              To start it at boot, before anyone logs in, let your account keep
              services running without a login:
            </span>
            <div className="copybox">
              <span className="code wrap">loginctl enable-linger</span>
              <Copy text="loginctl enable-linger" />
            </div>
          </div>
        )}
        {on && !outside && (
          <span className="muted">
            It reads Hugging Face tokens, proxies and its PATH from{" "}
            <span className="code">{unit.env}</span>. Restart it after changing
            that file.
          </span>
        )}
      </div>
    </Section>
  );
}

// The app's icon in the desktop's top bar, and starting the app there at login.
function TopBar({ run }: App) {
  const [bar, know] = useState<Data>();
  useEffect(() => {
    call("topbar")
      .then(know)
      .catch(() => {});
  }, []);
  if (!bar) return null;
  // Show the change at once, and go back if it fails.
  const set = async (change: Data) => {
    know({ ...bar, ...change });
    know((await run("topbar", change)) ?? bar);
  };
  return (
    <Section
      title="Top bar"
      note={
        bar.hosted
          ? "MindCluster’s icon in the top bar shows whether the daemon is connected and if a model failed. Its menu opens this window and quits the app. The daemon keeps running when the app quits."
          : "This desktop isn’t showing app icons in its top bar. On Ubuntu, turn on the Ubuntu AppIndicators extension, then open MindCluster again."
      }
    >
      {bar.hosted && (
        <div className="stack wide">
          <label className="check">
            <input
              type="checkbox"
              checked={!!bar.close}
              onChange={(e) => set({ close: e.target.checked })}
            />
            Keep running in the top bar when you close the window
          </label>
          <div className="stack tight">
            <label className="check">
              <input
                type="checkbox"
                checked={!!bar.login}
                disabled={!!bar.outside}
                onChange={(e) => set({ login: e.target.checked })}
              />
              Show in the top bar when you log in
            </label>
            <span className="muted">
              {bar.outside
                ? `Set up outside the app, in ${bar.path}. Change it there.`
                : "Starts MindCluster at login with its window closed. Without Start at boot, that also starts the daemon."}
            </span>
          </div>
        </div>
      )}
    </Section>
  );
}

// What the main process is doing about an update while the window follows it.
const UPDATING = ["checking", "downloading", "authorizing", "installing"];
const megabytes = (n: number) =>
  n >= 10e6 ? `${Math.round(n / 1e6)} MB` : `${(n / 1e6).toFixed(1)} MB`;
function day(iso?: string) {
  const date = new Date(iso ?? "");
  return isNaN(+date)
    ? ""
    : date.toLocaleDateString(undefined, {
        day: "numeric",
        month: "long",
        year: "numeric",
      });
}

// Updates: GitHub is asked for a newer build only when you check. The main
// process downloads it, and the desktop's password dialog lets it install.
function Updates({ status }: App) {
  const [u, know] = useState<Data>();
  const [problem, setProblem] = useState("");
  const [restarting, setRestarting] = useState(false);
  const busy = !!u && UPDATING.includes(u.phase);
  // While it's busy, follow along twice a second.
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = () =>
      call("update")
        .then((next) => {
          if (!live) return;
          know(next);
          if (UPDATING.includes(next.phase)) timer = setTimeout(read, 500);
        })
        .catch(() => {});
    read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [busy]);
  if (!u) return null;
  async function act(action: string) {
    setProblem("");
    try {
      know(await call("update", { action }));
    } catch (e) {
      setProblem(reason(e));
    }
  }
  async function restart() {
    setProblem("");
    setRestarting(true);
    try {
      await call("update", { action: "restart" });
    } catch (e) {
      setProblem(reason(e));
      setRestarting(false);
    }
  }
  const found: Data | undefined = u.found;
  const latest: Data | undefined = found?.latest;
  // The app or the daemon still runs an earlier version than the one on disk.
  // Daemons before 0.5.0 don't report theirs.
  const appStale = u.installed !== u.running;
  const daemonStale = !!status.id && status.version !== u.installed;
  const fixable = appStale || (daemonStale && u.managed);
  const error = problem || u.error;
  return (
    <Section
      title="Updates"
      note="MindCluster asks GitHub for a newer build only when you check, and installs only a build signed with MindCluster’s release key."
    >
      <div className="stack wide">
        <p>
          MindCluster {u.running} for {u.platform}
          {u.packaged ? (
            <>
              , installed in <span className="code">{u.folder}</span>
            </>
          ) : (
            ", a development build"
          )}
          .
        </p>
        {(appStale || daemonStale) && (
          <div className="stack tight">
            <span className="warn">
              {appStale
                ? `MindCluster ${u.installed} is installed. Restart to use it.`
                : `The daemon is still running ${
                    status.version || "an earlier version"
                  }. Restart it to run ${u.installed}.`}
            </span>
            <span className="muted">
              {!u.managed
                ? "The daemon runs outside the app, so restart it where it runs."
                : "Restarting stops the daemon for a moment and opens MindCluster again. Deployed models keep running, but a deployment or download in progress stops."}
            </span>
            {fixable && (
              <div className="row">
                <Button
                  variant="primary"
                  disabled={restarting || busy}
                  onClick={restart}
                >
                  {restarting ? "Restarting" : "Restart MindCluster"}
                </Button>
              </div>
            )}
          </div>
        )}
        {u.phase === "downloading" && (
          <div className="stack tight" style={{ maxWidth: 420 }}>
            <div
              className="meter"
              role="progressbar"
              aria-label="Update download"
              aria-valuemin={0}
              aria-valuemax={u.total || 1}
              aria-valuenow={u.downloaded}
            >
              <i
                style={{
                  width: u.total ? (100 * u.downloaded) / u.total + "%" : "0%",
                }}
              />
            </div>
            <span className="numeric muted">
              Downloading MindCluster {latest?.version}
              {u.total > 0 &&
                `, ${megabytes(u.downloaded)} of ${megabytes(u.total)}`}
            </span>
          </div>
        )}
        {u.phase === "authorizing" && (
          <Working>Waiting for an administrator’s password</Working>
        )}
        {u.phase === "installing" && (
          <Working>{u.step || "Installing"}</Working>
        )}
        {u.phase === "manual" && (
          <div className="stack tight">
            <span className="warn">
              This desktop can’t ask for an administrator’s password, so install
              the update from a terminal:
            </span>
            <div className="copybox">
              <span className="code wrap">{u.command}</span>
              <Copy text={u.command} />
            </div>
          </div>
        )}
        {!busy && u.phase !== "manual" && found && (
          <div className="stack tight">
            {found.unsigned && (
              <span className="warn">
                MindCluster {found.unsigned} is newer, but it isn’t signed, so
                it can’t be installed.
              </span>
            )}
            {!latest ? (
              <span className="muted">
                No signed release has a build for {found.platform} yet.
              </span>
            ) : !found.newer ? (
              <span className="muted">
                {latest.version === found.installed
                  ? `This is the newest build for ${found.platform}.`
                  : `No release is newer. The newest build for ${found.platform} is ${latest.version}.`}
              </span>
            ) : (
              <>
                <span>
                  MindCluster {latest.version} is available, a{" "}
                  {megabytes(latest.size || 0)} download
                  {day(latest.published) &&
                    `, published ${day(latest.published)}`}
                  .
                </span>
                {latest.notes && (
                  <details>
                    <summary>What’s new</summary>
                    <Markdown text={latest.notes} />
                  </details>
                )}
              </>
            )}
          </div>
        )}
        {error && (
          <span className="bad wrap" role="alert">
            {error}
          </span>
        )}
        <div className="row">
          {u.phase === "checking" ? (
            <Working>Checking GitHub</Working>
          ) : (
            <Button disabled={busy} onClick={() => act("check")}>
              Check for updates
            </Button>
          )}
          {found?.newer && !busy && u.packaged && (
            <Button variant="primary" onClick={() => act("install")}>
              Download and install
            </Button>
          )}
        </div>
        {found?.newer && !u.packaged && (
          <span className="muted">
            A development build doesn’t install updates. Update the checkout and
            build it again.
          </span>
        )}
      </div>
    </Section>
  );
}

function Diagnostics({ status, online }: App) {
  return (
    <Section
      title="Diagnostics"
      note="What each peer needs before it can install SGLang."
    >
      <table>
        <thead>
          <tr>
            <th style={{ width: "24%" }}>Peer</th>
            <th style={{ width: "40%" }}>CUDA toolkit</th>
            <th style={{ width: "36%" }}>Source builds</th>
          </tr>
        </thead>
        <tbody>
          {online.map((p) => {
            const native = p.hardware?.native;
            const missing: string[] = native?.source_tools_missing ?? [];
            return (
              <tr key={p.id}>
                <th scope="row" className="code">
                  {called(p.id)}
                </th>
                <td>
                  {native?.cuda ? (
                    <span className="numeric">{native.cuda}</span>
                  ) : native?.error ? (
                    <span className="warn">{toolkitFix(native.error)}</span>
                  ) : (
                    <span className="muted">Checking</span>
                  )}
                </td>
                <td>
                  {!native ? (
                    <span className="muted">Checking</span>
                  ) : missing.length ? (
                    <span className="warn">Needs {list(missing)}</span>
                  ) : (
                    "Ready"
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div>
        <Copy
          ghost
          label="Copy full status as JSON"
          text={JSON.stringify(status, null, 2)}
        />
      </div>
    </Section>
  );
}

export function Settings(
  app: App & { theme: string; paint: (theme: string) => void },
) {
  return (
    <div className="page">
      <h1 className="title">Settings</h1>
      <Pair {...app} />
      <Members {...app} />
      <Users {...app} />
      <Keys {...app} />
      <Machine {...app} />
      <HuggingFace />
      <Startup {...app} />
      <TopBar {...app} />
      <Updates {...app} />
      <Diagnostics {...app} />
    </div>
  );
}
