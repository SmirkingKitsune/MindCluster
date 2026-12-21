"""Bound the replication log: prune events every peer holds, copy a snapshot to peers behind it."""

from common import *
import sqlite3


def database(node, query, *args):
    uri = (node.root / "state.db").resolve().as_uri() + "?mode=ro"
    with sqlite3.connect(uri, uri=True) as db:
        return db.execute(query, args).fetchall()


def logged(node, origin):
    return database(node, "SELECT count(*) FROM events WHERE origin=?", origin)[0][0]


def base(node, origin):
    rows = database(node, "SELECT base FROM replication WHERE origin=?", origin)
    return rows[0][0] if rows else 0


def versions(node):
    return node.admin("status")["versions"]


a = Node(extract=False, event_keep_ms=0)
key = a.key
cid = a.call("/v1/conversations", {})["id"]
path = f"/v1/conversations/{cid}/items"


def items(node):
    return node.call(path + "?order=asc&limit=100", key=key)["data"]


def turn(node, text):
    reply = node.call(
        "/v1/responses",
        {"model": "test-model", "conversation": cid, "input": text},
        key=key,
    )
    assert reply["status"] == "completed"


# 1. A lone peer prunes its own log down to the newest event and keeps its
# position across restarts.
for i in range(12):
    turn(a, f"turn {i}")
wait(lambda: logged(a, a.id) == 1)
head = versions(a)[a.id]
assert head >= 13 and base(a, a.id) == head - 1
a.stop()
a.start()
assert versions(a)[a.id] == head
turn(a, "after restart")
assert versions(a)[a.id] == head + 1
expected = 26
assert len(items(a)) == expected

# 2. A new peer cannot replay pruned events. It copies a snapshot, deletions included.
# Enough data for the copy to span several pages.
for i in range(12):
    turn(a, f"large {i} " + "x" * 200000)
expected += 24
copied = database(a, "SELECT sum(length(data)) FROM items")[0][0]
copied += database(a, "SELECT sum(length(data)) FROM responses")[0][0]
assert copied > 8_000_000, copied
gone = items(a)[0]["id"]
a.call(f"{path}/{gone}", method="DELETE", key=key)
expected -= 1
wait(lambda: logged(a, a.id) == 1)
b = Node(extract=False, event_keep_ms=0)
b.admin("pair", a.admin("invite"))
wait(lambda: base(b, a.id) > 0)  # set when the copy completes
assert len(items(b)) == expected and items(b) == items(a)
b.call(f"{path}/{gone}", key=key, status=404)
assert database(b, "SELECT 1 FROM tombstones WHERE kind='items' AND id=?", gone)
wait(lambda: versions(a) == versions(b))
turn(b, "from b")
expected += 2
wait(lambda: len(items(a)) == expected and items(a) == items(b))

# 3. Events a peer has not received stay until it has them.
wait(lambda: versions(a) == versions(b))
b.stop()
for i in range(5):
    turn(a, f"while b is away {i}")
expected += 10
time.sleep(3)  # pruning runs every two seconds
assert logged(a, a.id) >= 5, logged(a, a.id)
b.start()
wait(lambda: len(items(b)) == expected and items(b) == items(a))
wait(lambda: logged(a, a.id) == 1)

# 4. Past the retention limit events go anyway. The returning peer copies a snapshot.
a.stop()
a.cfg["event_retention_ms"] = 1000
a.start()
wait(lambda: versions(a) == versions(b))
b.stop()
for i in range(3):
    turn(a, f"expired {i}")
expected += 6
wait(lambda: logged(a, a.id) == 1)
head = versions(a)[a.id]
b.start()
wait(lambda: base(b, a.id) == head)  # set when the copy completes
assert len(items(b)) == expected and items(b) == items(a)
wait(lambda: versions(a) == versions(b))
turn(b, "after copy")
expected += 2
wait(lambda: len(items(a)) == expected and items(a) == items(b))
print("Replication log checks passed")
