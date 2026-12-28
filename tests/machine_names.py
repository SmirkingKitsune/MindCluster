"""Peers know each other by machine name: paired, relayed, renamed, offline and restarted."""

import ssl

from common import *


def names(node):
    return {k: v["name"] for k, v in node.admin("status")["peers"].items()}


def join(node, invite, body):
    """Join as a machine that says whatever it likes about itself."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE  # local test daemon with a self-signed certificate
    req = urllib.request.Request(
        f"https://127.0.0.1:{node.cfg['peer_port']}/join",
        json.dumps(body).encode(),
        {
            "Authorization": "Bearer " + invite["invite"],
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, context=ctx, timeout=5) as r:
        return json.load(r)


a = Node(extract=False, name="studio")
b = Node(extract=False, name="attic")
c = Node(extract=False, name="garage")

# The invitation and the answer both say which machine is which.
invite = a.admin("invite")
assert invite["name"] == "studio", invite
assert b.admin("pair", invite) == {"id": a.id, "name": "studio"}
c.admin("pair", a.admin("invite"))
everyone = {a.id: "studio", b.id: "attic", c.id: "garage"}
wait(lambda: all(names(n) == everyone for n in (a, b, c)))

# A machine that's off keeps its name, also after the others restart.
c.stop()
b.stop()
b.start()
wait(lambda: not b.admin("status")["peers"][c.id]["online"])
assert names(b) == everyone, names(b)
assert json.loads((b.root / "peers.json").read_text())[c.id]["name"] == "garage"

# It can be renamed, and only its own word counts: the others had the old name saved.
c.cfg["name"] = "workshop"
c.start()
everyone[c.id] = "workshop"
wait(lambda: all(names(n) == everyone for n in (a, b, c)))
time.sleep(1)
assert all(names(n) == everyone for n in (a, b, c))

# Without a name set, it's the hostname's first label.
d = Node(extract=False)
assert names(d)[d.id] == socket.gethostname().split(".")[0]

# A name goes on screens and into messages, so anything unusual is left out.
stranger = d.admin("invite")
del stranger["invite"]
for bad in ("<b>x</b>", "a\nb", "x" * 64, "", 7, None):
    token = (d.root / "peer.key").read_text()
    host = Node(extract=False)
    join(host, host.admin("invite"), {**stranger, "token": token, "name": bad})
    assert names(host)[d.id] == "", (bad, names(host))
    host.stop()

print("Peers are known by machine name")
