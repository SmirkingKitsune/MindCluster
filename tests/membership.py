"""Remove a peer: it stops receiving data, cannot sync or rejoin, and stops blocking policies."""
from common import *
import shutil
import ssl


def peers(node):
    return node.admin("status")["peers"]


def online(node, *others):
    view = peers(node)
    return all(o.id in view and view[o.id]["online"] for o in others)


def attempt(node, path, body, key):
    req = urllib.request.Request(node.url + path, json.dumps(body).encode(),
                                 {"Authorization": "Bearer " + key,
                                  "Content-Type": "application/json", "X-MindCluster-User": "u"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, json.load(e)


def peer_call(node, path, body, token, identity=None):
    """Call a peer endpoint directly, optionally presenting a node's certificate."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE  # local test daemon with a self-signed certificate
    if identity:
        ctx.load_cert_chain(identity / "cert.pem", identity / "key.pem")
    req = urllib.request.Request(f"https://127.0.0.1:{node.cfg['peer_port']}{path}",
                                 json.dumps(body).encode(),
                                 {"Authorization": "Bearer " + token,
                                  "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=5) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, json.load(e)


a, b, c, d = [Node(extract=False) for _ in range(4)]
for n in (b, c, d):
    n.admin("pair", a.admin("invite"))
wait(lambda: all(online(n, *(o for o in (a, b, c, d) if o is not n)) for n in (a, b, c, d)))
token = (a.root / "peer.key").read_text()
before = a.call("/v1/conversations", {})["id"]
wait(lambda: c.call("/v1/conversations/" + before, key=a.key)["id"] == before)

# A dead peer blocks new scaling policies until it is removed.
d.stop()
wait(lambda: not online(a, d))
policy = {"action": "save", "owner": a.id, "model": "test-model", "peers": [a.id],
          "min_replicas": 1, "max_replicas": 1}
status, error = attempt(a, "/admin/intelligence", policy, a.admin_key)
assert status == 503 and error["error"]["code"] == "unavailable", (status, error)
a.admin("unpair", {"id": d.id})
status, reply = attempt(a, "/admin/intelligence", policy, a.admin_key)
assert status != 503, (status, reply)

# Removing a peer reaches every other peer and survives their restarts.
a.admin("unpair", {"id": c.id})
for n in (a, b):
    wait(lambda n=n: c.id not in peers(n) and c.id in n.admin("status")["removed_peers"])
b.stop()
b.start()
assert c.id not in peers(b) and c.id in b.admin("status")["removed_peers"]
wait(lambda: online(a, b) and online(b, a))

# The removed peer is refused, with its certificate or with the shared token alone.
status, error = peer_call(a, "/sync", {"versions": {}}, token, c.root)
assert status == 403 and error["error"]["code"] == "peer_removed", (status, error)
status, _ = peer_call(a, "/sync", {"versions": {}}, token)
assert status == 401
status, _ = peer_call(a, "/sync", {"versions": {}}, token, b.root)
assert status == 200
# It drops the peers that refuse it, and no longer exchanges data in either direction.
wait(lambda: not peers(c).keys() & {a.id, b.id})
after = a.call("/v1/conversations", {})["id"]
mine = c.call("/v1/conversations", {})["id"]
wait(lambda: b.call("/v1/conversations/" + after, key=a.key)["id"] == after)
time.sleep(1)
c.call("/v1/conversations/" + after, key=a.key, status=404)
c.call("/v1/conversations/" + before, key=a.key)  # data it already had stays
a.call("/v1/conversations/" + mine, key=c.key, status=404)
b.call("/v1/conversations/" + mine, key=c.key, status=404)

# It cannot pair again under the same identity, from either side.
c.admin("pair", a.admin("invite"), status=403)
a.admin("pair", c.admin("invite"), status=403)
a.admin("unpair", {"id": a.id}, status=400)

# With a new identity it pairs like any new machine.
c.stop()
for name in ("key.pem", "cert.pem"):
    (c.root / name).unlink()
c.start()
assert c.id not in a.admin("status")["removed_peers"]
c.admin("pair", a.admin("invite"))
wait(lambda: online(a, c) and online(b, c) and online(c, a, b))
wait(lambda: c.call("/v1/conversations/" + after, key=a.key)["id"] == after)
print("Membership checks passed")
