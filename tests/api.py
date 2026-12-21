from common import *
from concurrent.futures import ThreadPoolExecutor

n = Node(compact_bytes=320)
n.call("/v1/models", key="wrong", status=401)
assert n.call("/v1/models/test-model")["id"] == "test-model"
n.call("/admin/status", {}, status=401)
n.call("/v1/chat/completions", {}, status=404)
for flags in ({}, {"store": False}):
    r = n.respond("sensitive_987", **flags)
    assert not r["store"]
    n.call("/v1/responses/" + r["id"], status=404)
for path in n.root.glob("state.db*"):
    assert b"sensitive_987" not in path.read_bytes()
n.call(
    "/v1/responses",
    {"input": "x", "model": "test-model", "store": True},
    user="",
    status=400,
)
n.call(
    "/v1/responses",
    {"input": "x", "model": "test-model", "store": False, "conversation": "conv_a"},
    status=400,
)
n.call(
    "/v1/responses",
    {
        "input": "x",
        "model": "test-model",
        "previous_response_id": "resp_a",
        "conversation": "conv_a",
    },
    status=400,
)
other = n.admin("issue", {"name": "game"})["key"]
limited = n.admin("issue", {"name": "external", "state": False})["key"]
n.call("/v1/conversations", {}, key=limited, status=403)
cid = n.call("/v1/conversations", {"metadata": {"label": "QA"}})["id"]
base = "/v1/conversations/" + cid
n.call(base, user="someone", status=404)
n.call(base, key=other, status=404)
n.call(base, {"metadata": {"label": "new"}})
one = n.respond("hello", conversation=cid)
rpath = "/v1/responses/" + one["id"]
assert n.call(rpath)["store"]
wait(lambda: n.admin("memory", {"user": "u"})["memories"])
for i in range(3):
    n.respond(str(i), conversation=cid)
assert n.admin("memory", {"user": "u"})["summaries"]
n.stop()
n.start()
assert n.call(rpath)["id"] == one["id"]
two = n.respond("replay", previous_response_id=one["id"])
assert len(n.call("/v1/responses/" + two["id"] + "/input_items")["data"]) == 3
page = n.call(base + "/items?order=asc&limit=2")
assert page["has_more"] and len(page["data"]) == 2
assert len(n.call(base + "/items?order=asc&after=" + page["last_id"])["data"]) == 6
item = n.call(base + "/items", {"items": [{"role": "user", "content": "addition"}]})[
    "data"
][0]
ipath = base + "/items/" + item["id"]
assert n.call(ipath)["content"][0]["text"] == "addition"
n.call(ipath, method="DELETE")
n.call(ipath, status=404)
n.call(rpath, method="DELETE")
n.call(rpath, status=404)
n.call(base, method="DELETE")
n.call(base, status=404)
if cli.exists():
    lines = subprocess.check_output(
        [
            cli,
            "--data",
            n.root,
            "--stream",
            "respond",
            '{"model":"test-model","input":"Hi"}',
        ]
    ).splitlines()
    assert json.loads(lines[-1])["type"] == "response.completed"
busy = Node(capacity=1, fake_delay_ms=600)
with ThreadPoolExecutor() as pool:
    future = pool.submit(busy.respond)
    wait(
        lambda: (
            busy.admin("status")["peers"][busy.id]["workers"]["test-model"]["active"]
            == 1
        )
    )
    busy.call("/v1/responses", {"input": "test", "model": "test-model"}, status=429)
    assert future.result()["status"] == "completed"
busy.respond()

# Stop with several claims in flight. Only the durable jobs should survive.
slow = Node(fake_delay_ms=1000)
facts = [f"survive restart {i}" for i in range(3)]
with ThreadPoolExecutor(3) as pool:
    results = list(pool.map(lambda msg: slow.respond(msg, store=True), facts))
wait(lambda: slow.admin("status")["extraction_active"] == len(facts))
assert slow.admin("status")["extraction_backlog"] == len(facts)
slow.proc.kill()
slow.proc.wait()
slow.cfg["fake_delay_ms"] = 0
slow.start()
wait(lambda: slow.admin("status")["extraction_backlog"] == 0)
recovered = slow.admin("memory", {"user": "u"})["memories"]
assert len(recovered) == len(facts)
assert {m["source"]: m["content"] for m in recovered} == {
    r["id"]: msg for r, msg in zip(results, facts)
}
