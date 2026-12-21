from common import *
from concurrent.futures import ThreadPoolExecutor

a, b, c = sorted([Node(extract=False) for _ in range(3)], key=lambda n: n.id)
c.stop()
c.cfg["fake_model"] = "alternate"
c.start()
invite = a.admin("invite")
b.admin("pair", invite)
c.admin("pair", invite, status=401)
c.admin("pair", b.admin("invite"))


def ready(node):
    s = node.admin("status")
    return (
        len(s["peers"]) == 3
        and all(p["online"] for p in s["peers"].values())
        and s["coordinator"] == a.id
    )


wait(lambda: all(ready(n) for n in (a, b, c)))
assert all(p["extraction_backlog"] == 0 for p in a.admin("status")["peers"].values())
key = b.key
cid = b.call("/v1/conversations", {})["id"]
path = "/v1/conversations/" + cid + "/items?order=asc"


def turn(n, s):
    return n.call(
        "/v1/responses",
        {"model": "test-model", "conversation": cid, "input": s},
        key=key,
    )


def items(n):
    return n.call(path, key=key)["data"]


wait(lambda: items(a) == items(c) == [])
turn(c, "before")
wait(lambda: len(items(a)) == len(items(b)) == 2)
assert sum(n.admin("status")["peers"][n.id]["metrics"]["requests"] for n in (a, b)) == 1
if cli.exists():
    stream = subprocess.check_output(
        [
            cli,
            "--data",
            c.root,
            "--stream",
            "respond",
            '{"model":"test-model","input":"remote"}',
        ]
    )
    assert json.loads(stream.splitlines()[-1])["type"] == "response.completed"
assert c.admin("status")["peers"][c.id]["metrics"]["requests"] == 0
a.stop()
wait(lambda: c.admin("status")["coordinator"] == b.id)
turn(b, "branch-b")
b.stop()
c.stop()
a.start()
turn(a, "branch-a")
b.start()
c.start()
wait(lambda: all(ready(n) for n in (a, b, c)))
wait(lambda: len(items(a)) == 6 and items(a) == items(b) == items(c))
assert [i["content"][0]["text"] for i in items(a)[::2]] == [
    "before",
    "branch-b",
    "branch-a",
]
with ThreadPoolExecutor() as pool:
    results = list(pool.map(lambda n: turn(n, "concurrent"), (b, c)))
wait(lambda: len(items(a)) == 10 and items(a) == items(b) == items(c))
a.call(path.split("?")[0] + "/" + items(a)[0]["id"], method="DELETE", key=key)
wait(lambda: len(items(a)) == 9 and items(a) == items(b) == items(c))
assert len({n.id for n in (a, b, c)}) == 3

# Simultaneous cold requests through an ingress with no local model must use
# both replicas, even before the next heartbeat reports their active counts.
for n in (a, b):
    n.stop()
    n.cfg["fake_delay_ms"] = 450
    n.start()
wait(lambda: all(ready(n) for n in (a, b, c)))


def served(n):
    return n.admin("status")["peers"][n.id]["metrics"]["requests"]


def burst(i):
    return c.respond("new tenant " + str(i))


for i in range(2):
    before = [served(n) for n in (a, b)]
    with ThreadPoolExecutor(max_workers=8) as pool:
        batch = list(pool.map(burst, range(i * 8, i * 8 + 8)))
    assert all(r["status"] == "completed" for r in batch)
    split = [served(n) - old for n, old in zip((a, b), before)]
    assert min(split) >= 3 and sum(split) == 8, split
    time.sleep(0.6)

for n in (a, b, c):
    n.stop()
    assert n.proc.returncode == 0, "shutdown with extraction disabled failed"
