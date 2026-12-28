"""Each user's chats, memories, files and agents are theirs alone, on every machine and with
any of their keys."""

import base64
import sqlite3
import struct
import zlib

from common import *


def users(node, **body):
    status = body.pop("status", 200)
    return node.admin("users", body, status=status)


def key(node, name, **body):
    return node.admin("issue", {"name": name, **body})


def chat(node, label, **who):
    made = node.call("/v1/conversations", {"metadata": {"label": label}}, **who)
    return made["id"]


def png():
    def part(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    head = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + part(b"IHDR", head)
        + part(b"IDAT", zlib.compress(b"\0\0\0\0"))
        + part(b"IEND", b"")
    )


a = Node(extract=False, name="studio")
b = Node(extract=False, name="attic")
b.admin("pair", a.admin("invite"))
wait(lambda: a.admin("status")["peers"][b.id]["online"])
wait(lambda: b.admin("status")["peers"][a.id]["online"])

# With no users, a key keeps its own data, apart for each X-MindCluster-User.
assert users(a) == []
assert a.admin("status")["user"] is None
early = chat(a, "Early", user="desktop")
other = chat(a, "Other", user="someone")
agent = a.admin("agents", {"action": "save", "name": "Old hand", "model": "test-model"})
assert "user" not in agent
plain = key(a, "plain")
own = chat(a, "Own", key=plain["key"], user="desktop")

# The first user keeps what this desktop had, and its earlier agents.
robin = users(a, action="create", name=" Robin ")
assert robin["name"] == "Robin" and "space" not in robin, robin
status = a.admin("status")
assert status["user"] == robin["id"]
assert status["users"] == [{"id": robin["id"], "name": "Robin"}]
assert [c["id"] for c in a.admin("history")] == [early]
assert [x["id"] for x in a.admin("agents")] == [agent["id"]]
assert a.call("/v1/conversations/" + early, user="desktop")["id"] == early

# Another machine's desktop has no user yet, so it sees no one's agents.
wait(lambda: len(users(b)) == 1)
assert b.admin("status")["user"] is None
assert b.admin("agents") == []
b.admin(
    "agents", {"action": "save", "name": "Nobody's", "model": "test-model"}, status=409
)
b.admin("agents", {"action": "details", "agent": agent["id"]}, status=404)

# Assigned to Robin, it shows the same chats. The header chooses nothing any more.
desk = b.admin("status")["application"]
b.admin("users", {"action": "assign", "key": desk, "account": "robin"})
assert [c["id"] for c in b.admin("history")] == [early]
for header in ("desktop", "someone", None):
    assert b.call("/v1/conversations/" + early, user=header)["id"] == early
    b.call("/v1/conversations/" + other, user=header, status=404)
assert [x["id"] for x in b.admin("agents")] == [agent["id"]]

# A desktop that no one has claimed goes to the next user made on it, with its chats.
c = Node(extract=False, name="garage")
kept = chat(c, "Kept", user="desktop")
c.admin("pair", a.admin("invite"))
wait(lambda: len(users(c)) == 1)
desks = {k["id"]: k for k in c.admin("applications")}
garage = c.admin("status")["application"]
assert desks[garage]["own_chats"] == 1 and desks[desk]["own_chats"] == 0, desks
alex = users(c, action="create", name="Alex")
assert c.admin("status")["user"] == alex["id"]
assert [x["id"] for x in c.admin("history")] == [kept]
wait(lambda: len(users(a)) == 2)
wait(lambda: a.admin("status")["peers"].get(c.id, {}).get("application") == garage)
users(c, action="delete", id=alex["id"])
wait(lambda: len(users(a)) == 1 and len(users(b)) == 1)
c.stop()

# A second user starts empty, and neither can reach the other's data with any request.
sam = users(b, action="create", name="Sam")
users(b, action="create", name="SAM", status=409)
users(b, action="create", name="  ", status=400)
wait(lambda: len(users(a)) == 2)
phone = key(a, "phone", account=sam["id"])
assert phone["user"] == sam["id"]
hers = {"key": phone["key"]}
a.call("/v1/conversations/" + early, status=404, **hers)
secret = chat(a, "Secret", **hers)
image = "data:image/png;base64," + base64.b64encode(png()).decode()
a.call(
    f"/v1/conversations/{secret}/items",
    {
        "items": [
            {
                "role": "user",
                "content": [{"type": "input_image", "image_url": image}],
            }
        ]
    },
    **hers,
)
item = a.call(f"/v1/conversations/{secret}/items", **hers)["data"][0]
picture = item["content"][0]["file_id"]


def raw(node, path, token):
    req = urllib.request.Request(
        node.url + path, headers={"Authorization": "Bearer " + token}
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


assert raw(a, f"/v1/files/{picture}/content", phone["key"]) == (200, png())
assert raw(a, f"/v1/files/{picture}/content", a.key)[0] == 404
stored = a.call(
    "/v1/responses",
    {"input": "hello", "model": "test-model", "conversation": secret},
    **hers,
)
for path in (
    "/v1/conversations/" + secret,
    f"/v1/conversations/{secret}/items",
    "/v1/responses/" + stored["id"],
):
    a.call(path, status=404)
    a.call(path, status=404, key=plain["key"])
a.call(
    "/v1/responses",
    {"input": "x", "model": "test-model", "previous_response_id": stored["id"]},
    status=404,
)

# Memories too. The operator can look at any user's, by name or ID.
a.admin("edit", {"account": "Sam", "content": "Sam likes tea"})
assert a.admin("memory")["memories"] == []
assert [
    m["content"] for m in a.admin("memory", {"account": sam["id"]})["memories"]
] == ["Sam likes tea"]
assert [m["content"] for m in a.admin("memory", {"app": phone["id"]})["memories"]] == [
    "Sam likes tea"
]
a.admin("memory", {"account": "nobody"}, status=404)

# A key without a user still has only its own.
assert a.call("/v1/conversations/" + own, key=plain["key"], user="desktop")["id"] == own
a.call("/v1/conversations/" + own, key=plain["key"], user="x", status=404)

# Agents: made by one user, hidden from the other, and they can't be made contacts.
errand = a.admin(
    "agents",
    {
        "action": "save",
        "account": "Sam",
        "name": "Errands",
        "model": "test-model",
        "accept_agent_chats": True,
    },
)
assert errand["user"] == sam["id"]
assert [x["id"] for x in a.admin("agents")] == [agent["id"]]
assert [x["id"] for x in a.admin("agents", {"account": "Sam"})] == [errand["id"]]
for request in (
    {"action": "details", "agent": errand["id"]},
    {"action": "chat-new", "agent": errand["id"], "name": "Hello"},
    {
        "action": "save",
        "agent": errand["id"],
        "name": "Taken",
        "model": "test-model",
    },
    {
        "action": "save",
        "agent": agent["id"],
        "name": "Old hand",
        "model": "test-model",
        "contacts": [errand["id"]],
    },
):
    a.admin("agents", request, status=404)
# From the other machine, which passes it on to the one that has the agent.
wait(lambda: len(b.admin("agents", {"account": "Sam"})) == 1)
talk = b.admin(
    "agents",
    {
        "action": "chat-new",
        "account": "Sam",
        "agent": errand["id"],
        "name": "Shopping",
    },
)
b.admin(
    "agents", {"action": "chat-new", "agent": errand["id"], "name": "No"}, status=404
)

# Switching this desktop to Sam shows Sam's things, and hides Robin's.
mine = a.admin("status")["application"]
a.admin("users", {"action": "assign", "key": mine, "account": sam["id"]})
assert a.admin("status")["user"] == sam["id"]
assert [c["id"] for c in a.admin("history")] == [secret]
assert [x["id"] for x in a.admin("agents")] == [errand["id"]]
a.call("/v1/conversations/" + early, user="desktop", status=404)
# On its own it would be back in the chats Robin took over.
a.admin("users", {"action": "assign", "key": mine, "account": ""}, status=409)
a.admin("users", {"action": "assign", "key": "unknown", "account": "Sam"}, status=404)

row = {u["name"]: u for u in users(a)}
assert row["Sam"]["chats"] == 1 and row["Sam"]["memories"] == 1, row
assert row["Sam"]["agents"] == 1 and set(row["Sam"]["keys"]) == {phone["id"], mine}
assert row["Robin"]["keys"] == [desk] and row["Robin"]["chats"] == 1, row

# A new name keeps everything, and limits keep the user.
users(a, action="rename", id=sam["id"], name="Samira")
a.admin("limits", {"id": phone["id"], "limits": {"concurrency": 2}})
assert a.call("/v1/conversations/" + secret, **hers)["id"] == secret
users(a, action="rename", id=sam["id"], name="robin", status=409)

# Deleting a user deletes their data everywhere, and stops their keys.
users(a, action="delete", id=sam["id"])
a.call("/v1/conversations/" + secret, status=403, **hers)
a.call("/v1/conversations", {}, status=403, **hers)
assert a.admin("status")["user"] is None
assert a.admin("agents") == []
wait(lambda: [u["name"] for u in users(b)] == ["Robin"])
for node in (a, b):
    db = sqlite3.connect(f"file:{node.root}/state.db?mode=ro", uri=True)
    space = "user:" + sam["id"]
    wait(
        lambda: (
            not any(
                db.execute(f"SELECT 1 FROM {k} WHERE tenant=?", (space,)).fetchone()
                for k in (
                    "conversations",
                    "items",
                    "responses",
                    "memories",
                    "summaries",
                )
            )
        )
    )
    row = db.execute(
        "SELECT count(*) FROM conversations WHERE tenant=?", ("agent:" + errand["id"],)
    )
    assert row.fetchone() == (0,)
    db.close()
assert [c["id"] for c in b.admin("history")] == [early]
a.admin("users", {"action": "assign", "key": mine, "account": robin["id"]})
assert [c["id"] for c in a.admin("history")] == [early]
a.admin("users", {"action": "assign", "key": phone["id"], "account": "Robin"})
assert a.call("/v1/conversations/" + early, **hers)["id"] == early

# Without its last user, the cluster is back to each key having data of its own.
users(a, action="delete", id=robin["id"])
assert users(a) == [] and a.admin("history") == []
fresh = chat(a, "Fresh", user="desktop")
a.call("/v1/conversations/" + fresh, user="someone", status=404)
a.call("/v1/conversations/" + fresh, status=404, **hers)
assert chat(a, "Phone", **hers)

print("Users' data stays apart")
