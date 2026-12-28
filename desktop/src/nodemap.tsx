// The cluster's machines: this one, a line to each of the others, and their GPUs with
// memory drawn to one scale. Cluster shows it, and Deploy picks a GPU on it.
import { type ReactNode } from "react";
import { EthernetPort, Unlink, Zap } from "lucide-react";
import { lastSeen, called, type Card, type Peer } from "./data";

/** A GPU's name without the words every one of them shares. */
export const chip = (name = "") => name.replace(/^NVIDIA (GeForce )?/, "");
/** How wide to draw a GPU's memory, so that GPUs compare across machines. */
export const barWidth = (peers: Peer[], total: number) =>
  Math.max(
    17,
    (70 * total) /
      Math.max(1, ...peers.flatMap((p) => p.cards.map((c) => c.total))),
  ) + "%";

const fast = (peer: Peer) => !!peer.hardware?.rdma_ports?.length;

function Wire({ from, to }: { from: Peer; to: Peer }) {
  const rdma = fast(from) && fast(to);
  const [Icon, words] = !to.online
    ? [Unlink, "Offline"]
    : rdma
      ? [Zap, "RDMA"]
      : [EthernetPort, "Network"];
  return (
    <div
      className={"node-link" + (!to.online ? " away" : rdma ? " fast" : "")}
      title={
        to.online && rdma
          ? "Both machines have active RDMA ports. The time is how long the other takes to answer."
          : to.online
            ? "How long the other machine takes to answer."
            : undefined
      }
    >
      <span className="node-link-text">
        <Icon size={14} aria-hidden="true" />
        {words}
      </span>
      <i />
      <span className="numeric muted">
        {!to.online
          ? lastSeen(to.last_seen)
          : to.reply_ms != null
            ? `${to.reply_ms < 10 ? to.reply_ms.toFixed(1) : Math.round(to.reply_ms)} ms`
            : ""}
      </span>
    </div>
  );
}

export function NodeMap({
  peers,
  coordinator,
  gpu,
  more,
}: {
  // This machine first.
  peers: Peer[];
  coordinator?: string;
  gpu: (card: Card, peer: Peer) => ReactNode;
  more?: (peer: Peer) => ReactNode;
}) {
  const [me, ...others] = peers;
  const node = (peer: Peer) => (
    <section
      className={"node" + (peer.online ? "" : " away")}
      aria-label={"Peer " + called(peer.id)}
    >
      <div className="node-head">
        <h3 className="code strong" title={"ID " + peer.id}>
          {called(peer.id)}
        </h3>
        <span className="muted">
          {[
            peer.local && "This machine",
            others.length > 0 &&
              peer.online &&
              peer.id === coordinator &&
              "coordinator",
          ]
            .filter(Boolean)
            .join(", ")}
        </span>
      </div>
      {peer.cards.map((card) => (
        <div key={card.index} className="node-slot">
          {gpu(card, peer)}
        </div>
      ))}
      {peer.online && !peer.cards.length && (
        <p className="muted">
          No NVIDIA GPU found. This peer can still take requests and pass them
          on.
        </p>
      )}
      {more?.(peer)}
    </section>
  );
  if (!me) return null;
  return (
    <div className={"map" + (others.length ? "" : " lone")}>
      {node(me)}
      {others.map((peer, i) => (
        <div key={peer.id} className="map-peer">
          {i > 0 && (
            <i
              className={
                "elbow" +
                (i < others.length - 1 ? " on" : "") +
                (peer.online ? "" : " away")
              }
            />
          )}
          <Wire from={me} to={peer} />
          {node(peer)}
        </div>
      ))}
    </div>
  );
}
