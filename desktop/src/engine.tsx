// The SGLang each machine has, and updating it, on this machine or another.
import { useState } from "react";
import {
  ago,
  call,
  called,
  day,
  engineOf,
  holds,
  lastSeen,
  newer,
  reason,
  type App,
  type Data,
  type Peer,
  type Worker,
} from "./data";
import { machines, type Spot } from "./placement";
import { Button, Working } from "./ui";

const minutes = (since: number) =>
  Math.max(0, Math.floor((Date.now() - since) / 60000));

/** The models that still run an older SGLang than new deployments on their machines. */
function behind(online: Peer[]) {
  const found = new Map<string, { worker: Worker; version: string }>();
  for (const peer of online)
    for (const worker of peer.workers) {
      const { sglang_version: runs, engine, members } = worker;
      if (!worker.managed || !runs || engine === "omni" || !holds(worker))
        continue;
      const hosts = members
        ? online.filter((p) => machines(worker as Spot).includes(p.id))
        : [peer];
      const version = engineOf(hosts);
      // Every part of a split model is on the list of its own machine.
      const key = worker.group_id ?? peer.id + "/" + worker.id;
      if (newer(version, runs) && !found.has(key))
        found.set(key, { worker, version });
    }
  return [...found.values()];
}

function Standing({ peer }: { peer: Peer }) {
  const { engine } = peer;
  if (!peer.online)
    return <span className="muted">Offline, {lastSeen(peer.last_seen)}</span>;
  if (!engine)
    return (
      <span className="muted">
        Update MindCluster on it to manage its SGLang from here.
      </span>
    );
  if (engine.job?.state === "installing") {
    const so = minutes(engine.job.started_at);
    return (
      <Working>
        Installing {engine.job.version}
        {so > 0 && `, ${so} min so far`}
      </Working>
    );
  }
  if (engine.job?.state === "failed")
    return (
      <span className="bad wrap" role="alert">
        {engine.job.version} wasn’t installed. {engine.job.error}
      </span>
    );
  if (engine.update) return <>{engine.update} is available</>;
  if (!peer.cards.length) return <span className="muted">No GPU</span>;
  return (
    <span className="muted">
      {!engine.installed.length
        ? "Installs with its first model"
        : engine.unsupported
          ? "The newest this MindCluster can install"
          : "Up to date"}
    </span>
  );
}

export function Engines({ peers, online, status, go, run }: App) {
  const [problem, warn] = useState("");
  const [sent, send] = useState<string[]>([]);
  const mine: Data | undefined = peers.find((p) => p.local)?.engine;
  if (!mine) return null;
  const able = online.filter(
    (p) => p.engine?.update && p.engine.job?.state !== "installing",
  );
  async function install(targets: Peer[]) {
    warn("");
    send(targets.map((p) => p.id));
    // One machine that refuses doesn’t keep the others from updating.
    const refused = await Promise.all(
      targets.map((p) =>
        call("engine", {
          node: p.id,
          action: "install",
          version: p.engine.update,
        }).then(
          () => "",
          (e) => `${called(p.id)}: ${reason(e)}`,
        ),
      ),
    );
    warn(refused.filter(Boolean).join(" "));
    // Reads the status again, which now shows them installing it.
    await run("engine");
    send([]);
  }
  const old = behind(online);
  return (
    <section className="stack wide" aria-label="SGLang">
      <div className="stack tight">
        <div className="group-head">
          <h2 className="title">SGLang</h2>
          {able.length > 1 && (
            <Button
              size="sm"
              className="push"
              disabled={sent.length > 0}
              onClick={() => install(able)}
            >
              Update {able.length} machines
            </Button>
          )}
        </div>
        <p className="muted">
          New deployments use the version shown here. An update downloads
          several gigabytes, and running models keep theirs until you deploy
          them again.
        </p>
      </div>
      {problem && (
        <p className="bad wrap" role="alert">
          {problem}
        </p>
      )}
      <div className="table-box">
        <table>
          <thead>
            <tr>
              <th style={{ width: "28%" }}>Machine</th>
              <th style={{ width: "14%" }}>Version</th>
              <th>Status</th>
              <td />
            </tr>
          </thead>
          <tbody>
            {peers.map((p) => (
              <tr key={p.id} aria-label={"SGLang on " + called(p.id)}>
                <th scope="row" className="code strong">
                  {called(p.id)}
                </th>
                <td className="numeric">
                  {p.engine ? p.engine.version : "Unknown"}
                </td>
                <td>
                  <Standing peer={p} />
                </td>
                <td className="end">
                  {able.includes(p) && (
                    <Button
                      size="sm"
                      disabled={sent.includes(p.id)}
                      aria-label={`Update SGLang on ${called(p.id)}`}
                      onClick={() => install([p])}
                    >
                      {p.engine.job ? "Try again" : "Update"}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {old.map(({ worker, version }) => (
        <div key={worker.node + worker.id} className="row">
          <span>
            <span className="strong">{worker.id}</span> runs SGLang{" "}
            {worker.sglang_version}.
          </span>
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Deploy ${worker.id} with SGLang ${version}`}
            onClick={() =>
              go("Deploy", {
                worker,
                cardId: worker.card?.id,
                engine: version,
              })
            }
          >
            Deploy with {version}
          </Button>
        </div>
      ))}
      <div className="row muted">
        {mine.checking ? (
          <Working>Asking PyPI for the newest SGLang</Working>
        ) : (
          <>
            <span className="wrap">
              {mine.unsupported
                ? `SGLang ${mine.unsupported} was released${mine.published ? " on " + day(Date.parse(mine.published + "T12:00") / 1000) : ""}. MindCluster ${status.version} can’t install it yet, so look for a newer MindCluster in Settings.`
                : mine.latest
                  ? `The newest release is ${mine.latest}, checked ${ago(mine.checked_at)}.`
                  : "The newest release hasn’t been checked yet."}
              {mine.check_error && ` ${mine.check_error}.`}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => run("engine", { action: "check" })}
            >
              Check now
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
