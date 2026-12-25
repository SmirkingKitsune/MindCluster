"""A conversation lease survives a change of leader. The new leader refuses the
conversation while another peer holds it, and reads the last holder's writes first."""

import hashlib
import ssl
import threading

from common import *

LIVENESS, DELAY = 1500, 5000
LONG = "first " + "x" * 4000
options = dict(extract=False, peer_timeout_ms=LIVENESS, fake_delay_ms=DELAY)


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def held(node, key, leader, asker):
    """Ask `node` about a lease on `key`, as the peer `asker` on behalf of `leader`."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE  # local test daemon with a self-signed certificate
    ctx.load_cert_chain(asker.root / "cert.pem", asker.root / "key.pem")
    req = urllib.request.Request(
        f"https://127.0.0.1:{node.cfg['peer_port']}/held",
        json.dumps({"key": key, "leader": leader.id}).encode(),
        {
            "Authorization": "Bearer " + (node.root / "peer.key").read_text(),
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, context=ctx, timeout=5) as r:
        return json.load(r)


def ready(node, members, coordinator):
    s = node.admin("status")
    return (
        all(s["peers"].get(m.id, {}).get("online") for m in members)
        and s["coordinator"] == coordinator.id
    )


class Turn(threading.Thread):
    """A conversation turn through one node, with the time it ended."""

    def __init__(self, node, key, cid, text):
        super().__init__(daemon=True)
        self.node, self.key, self.cid, self.text = node, key, cid, text
        self.result = self.error = self.ended = None
        self.start()

    def run(self):
        try:
            self.result = self.node.call(
                "/v1/responses",
                {"model": "test-model", "conversation": self.cid, "input": self.text},
                key=self.key,
            )
        except Exception as e:
            self.error = e
        self.ended = time.monotonic()


def check(first, second):
    first.join(30)
    second.join(30)
    assert first.error is None and second.error is None, (first.error, second.error)
    # Each turn waits DELAY in the model. The second can only start once the first ends.
    gap = second.ended - first.ended
    assert gap > DELAY / 1000 * 0.8, (
        f"two peers wrote the conversation at once ({gap:.1f} s apart)"
    )
    # The model reports the size of everything it was sent. The second turn's input
    # holds the first turn's long message unless its peer missed that write.
    tokens = second.result["usage"]["input_tokens"]
    assert tokens > len(LONG) / 4, (
        f"the second turn missed the first ({tokens} input tokens)"
    )


# 1. A peer with a lower ID comes back while another peer holds a lease from the
# leader before it. It leads from then on, and must not grant the same conversation.
a, b, c = sorted([Node(**options) for _ in range(3)], key=lambda n: n.id)
b.admin("pair", a.admin("invite"))
c.admin("pair", a.admin("invite"))
wait(lambda: all(ready(n, (a, b, c), a) for n in (a, b, c)))
key = c.key
a.stop()
wait(lambda: all(ready(n, (b, c), b) for n in (b, c)))
cid = c.call("/v1/conversations", {}, key=key)["id"]
lease = sha(key) + ":" + sha("u") + cid
first = Turn(c, key, cid, LONG)
wait(
    lambda: held(c, lease, b, b)["held"] and held(b, lease, b, c)["held"],
    timeout=DELAY / 1000,
)
a.start()
wait(lambda: all(ready(n, (a, b, c), a) for n in (a, b, c)), timeout=DELAY / 1000)
assert first.ended is None, "the first turn ended before the leader changed"
second = Turn(a, key, cid, "second")
first.join(30)
# The holder wrote under the old leader. It tells the new leader to read its writes,
# until heartbeats have copied them.
assert held(c, lease, a, a) == {"held": False, "wrote": True}
assert held(c, lease, b, b) == {"held": False, "wrote": False}
check(first, second)
wait(lambda: not held(c, lease, a, a)["wrote"], timeout=LIVENESS / 1000 * 3)
path = f"/v1/conversations/{cid}/items?order=asc"
wait(
    lambda: (
        [i["content"][0]["text"] for i in a.call(path, key=key)["data"][::2]]
        == [LONG, "second"]
    )
)
for n in (a, b, c):
    n.stop()


# 2. The leader restarts while a follower holds a lease, and forgets it. Only the
# follower serves the model, so the first turn keeps running.
leader, follower = sorted([Node(**options), Node(**options)], key=lambda n: n.id)
leader.stop()
leader.cfg["fake_model"] = "other"
leader.start()
follower.admin("pair", leader.admin("invite"))
wait(lambda: ready(leader, (follower,), leader) and ready(follower, (leader,), leader))
key = follower.key
cid = follower.call("/v1/conversations", {}, key=key)["id"]
lease = sha(key) + ":" + sha("u") + cid
first = Turn(follower, key, cid, LONG)
wait(lambda: held(follower, lease, leader, leader)["held"], timeout=DELAY / 1000)
leader.stop()
leader.start()
wait(lambda: ready(leader, (follower,), leader), timeout=DELAY / 1000)
assert first.ended is None, "the first turn ended before the leader restarted"
second = Turn(leader, key, cid, "second")
check(first, second)
for n in (leader, follower):
    n.stop()


# 3. The next holder reads the last one's writes even when many other changes came
# before them, whichever of the two leads.
options["fake_delay_ms"] = 0
leader, follower = sorted([Node(**options), Node(**options)], key=lambda n: n.id)
follower.admin("pair", leader.admin("invite"))
wait(lambda: ready(leader, (follower,), leader) and ready(follower, (leader,), leader))
key = follower.key
for one, other in ((follower, leader), (leader, follower)):
    cid = one.call("/v1/conversations", {}, key=key)["id"]
    wait(lambda: other.call("/v1/conversations/" + cid, key=key))
    backlog(one)
    for node, text in ((one, LONG), (other, "second")):
        reply = node.call(
            "/v1/responses",
            {"model": "test-model", "conversation": cid, "input": text},
            key=key,
        )
    tokens = reply["usage"]["input_tokens"]
    assert tokens > len(LONG) / 4, (
        f"the next turn missed the last one ({tokens} input tokens)"
    )
