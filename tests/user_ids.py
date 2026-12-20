"""A user's raw ID isn't stored or replicated. Copies earlier versions stored are erased
on upgrade."""

import hashlib
import sqlite3

from common import *

user = "alice.private@example.com"


def leaks(node):
    """The database files that contain the raw user ID."""
    found = []
    for path in sorted(node.root.glob("state.db*")):
        if user.encode() in path.read_bytes():
            found.append(path.name)
    return found


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


n = Node()
cid = n.call("/v1/conversations", {"metadata": {"label": "QA"}}, user=user)["id"]
body = {"input": "hello", "model": "test-model", "conversation": cid}
n.call("/v1/responses", body, user=user)
saved = {"input": "hi", "model": "test-model", "store": True}
n.call("/v1/responses", saved, user=user)
assert leaks(n) == [], leaks(n)

# Plant what an earlier version wrote: a users row, and the event that carried it.
n.stop()
db = sqlite3.connect(n.root / "state.db")
origin, seq, clock = db.execute(
    "SELECT origin, max(seq), max(clock) FROM events GROUP BY origin"
).fetchone()
app, uid = sha(n.key), sha(user)
row = {"id": uid, "name": user}
op = {"data": row, "id": uid, "kind": "users", "parent": "", "tenant": app}
compact = {"separators": (",", ":")}
event = (origin, seq + 1, clock + 1, json.dumps([op], **compact))
db.execute("INSERT INTO events VALUES(?,?,?,?)", event)
stamp = f"{clock + 1}-{origin}"
stored = (app, uid, "", stamp, 0, json.dumps(row, **compact))
db.execute("INSERT INTO users VALUES(?,?,?,?,?,?)", stored)
db.execute("DELETE FROM meta WHERE key='users_forgotten'")
db.commit()
db.close()
assert leaks(n) == ["state.db"], leaks(n)

# The upgrade erases both copies, keeps the event in sequence and keeps the user's data.
n.start()
assert leaks(n) == [], leaks(n)
db = sqlite3.connect(n.root / "state.db")
assert db.execute("SELECT count(*) FROM users").fetchone() == (0,)
ops = db.execute("SELECT ops FROM events WHERE origin=? AND seq=?", (origin, seq + 1))
assert ops.fetchone() == ("[]",)
db.close()
assert n.call("/v1/conversations/" + cid, user=user)["metadata"] == {"label": "QA"}
assert len(n.call(f"/v1/conversations/{cid}/items", user=user)["data"]) == 2
n.call("/v1/responses", body, user=user)
assert len(n.call(f"/v1/conversations/{cid}/items", user=user)["data"]) == 4
assert leaks(n) == [], leaks(n)

print("Raw user IDs aren't stored")
