"""Check the exact worker inputs for privacy, compaction and branching without a GPU."""

import json
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from common import Node, wait

normal = []
extractions = []
summaries = []


class Worker(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send(self, body):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        self.send({})

    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert q["store"] is False
        assert "hidden marker" not in json.dumps(q)
        instructions = q.get("instructions", "")
        if instructions.startswith("Extract persistent"):
            extractions.append(q)
            message = q["input"][-1]["content"][0]["text"]
            if message.startswith("scope-check "):
                answer = json.dumps(
                    {"memories": ["learned " + message], "notes": ["note " + message]}
                )
            else:
                answer = (
                    "invalid"
                    if len(extractions) == 1
                    else ' ```json\n{"memories":["shared"],"notes":["local"]}\n```\n'
                )
        elif instructions.startswith("Summarize"):
            summaries.append(json.loads(q["input"][0]["content"]))
            answer = (
                '{"summary":"old facts"}'
                if len(summaries) == 1
                else "Sorry, I can’t comply."
            )
        else:
            normal.append(q)
            answer = "visible reply"
        suffix = uuid.uuid4().hex
        self.send(
            {
                "status": "completed",
                "id": "resp_" + suffix,
                "output": [
                    {
                        "id": "rs_" + suffix,
                        "type": "reasoning",
                        "content": [
                            {"type": "reasoning_text", "text": "hidden marker"}
                        ],
                    },
                    {
                        "id": "msg_" + suffix,
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": answer}],
                    },
                ],
            }
        )


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
n = Node(
    fake=False,
    compact_bytes=440,
    workers=[{"id": "test-model", "url": f"http://127.0.0.1:{server.server_port}"}],
)
wait(lambda: n.call("/v1/models/test-model")["id"] == "test-model")


def memory():
    return n.admin("memory", {"user": "u"})


cid = n.call("/v1/conversations", {})["id"]
root = n.respond(
    [
        {"role": "developer", "content": "excluded"},
        {"role": "user", "content": "test preference"},
    ],
    conversation=cid,
)
wait(lambda: memory()["extraction"]["retrying"] == 1)
assert not n.admin("memory", {"user": "other"})["extraction"]["pending"]
# Commit a newer fact before the older extraction finishes its retry.
newer = n.admin("edit", {"user": "u", "content": "newer fact"})
wait(lambda: memory()["extraction"]["pending"] == 0)
assert len(extractions) == 2
assert [i["role"] for i in extractions[-1]["input"]] == ["user"]
assert {m["conversation"] for m in memory()["memories"]} == {"", cid}
assert all(
    m["source"] == root["id"] and m["source_conversation"] == cid
    for m in memory()["memories"]
    if m["source"] != "manual"
)
for flags in ({}, {"store": False}):
    n.respond("test preference", **flags)
    assert normal[-1]["cache_salt"] != normal[0]["cache_salt"]
    assert len(normal[-1]["input"]) == 1
assert len(extractions) == 2

# A new managed response can see the global memory only. An older parent has no references.
parent = n.respond("second", store=True)
background = normal[-1]["input"][0]["content"]
assert "newest first" in background
assert json.loads(background.split("\n", 1)[1])["memories"] == ["newer fact", "shared"]
n.admin("forget", {"user": "u", "id": newer["id"]})
n.respond("sibling", previous_response_id=root["id"])
assert "shared" not in json.dumps(normal[-1])
n.admin("edit", {"user": "u", "content": "later memory"})
n.respond("descendant", previous_response_id=parent["id"])
assert "shared" in json.dumps(normal[-1]) and "later memory" not in json.dumps(
    normal[-1]
)
entry = next(
    m
    for m in memory()["memories"]
    if not m["conversation"] and m["content"] == "shared"
)
n.admin("edit", {"user": "u", "id": entry["id"], "content": "changed"})
n.respond("new branch", previous_response_id=parent["id"])
assert all(
    x not in json.dumps(normal[-1]) for x in ["shared", "later memory", "changed"]
)

# Force multiple chunks and reject a malformed replacement without dropping the tail.
path = f"/v1/conversations/{cid}/items"
n.call(
    path,
    {"items": [{"role": "user", "content": f"log{i}" + ("a" * 310)} for i in range(4)]},
)
original = n.call(path + "?order=asc")["data"]
n.respond("continue", conversation=cid)
assert len(summaries) == 2 and summaries[1]["previous_summary"] == "old facts"
s = memory()["summaries"][0]
assert s["content"] == "old facts" and s["count"] == 4
assert "old facts" in json.dumps(normal[-1]["input"][0])
assert "local" in json.dumps(normal[-1]["input"][0])
# The stub states "shared" again in a later turn. A statement made after an edit teaches
# the old wording again, so it comes first, ahead of the edited "changed".
assert json.loads(normal[-1]["input"][0]["content"].split("\n", 1)[1])["memories"][
    :2
] == ["shared", "changed"]
assert len(normal[-1]["input"]) == 6
assert all("log" + str(i) in json.dumps(normal[-1]["input"][1 + i]) for i in range(4))

branch = {"id": cid, "through": root["output"][-1]["id"]}
n.admin("branch", {**branch, "user": "other"}, status=404)
n.admin("branch", {**branch, "user": "u", "through": original[1]["id"]}, status=400)
assert len(n.admin("history", {"user": "u"})) == 1
child = n.admin("branch", {**branch, "user": "u"})
copied = n.call("/v1/conversations/" + child["id"] + "/items?order=asc")["data"]
assert len(copied) == 4
for before, after in zip(original, copied):
    assert before["id"] != after["id"] and before["content"] == after["content"]
n.call(path + "/" + original[0]["id"], method="DELETE")
assert not memory()["summaries"]
wait(lambda: n.admin("status")["extraction_backlog"] == 0)
# On overflow the newest notes and a matching old fact must both survive.
target = "My preferred varnish is cedar oil."
records = [target] + [f"Gasket {i} ".ljust(1024, "x") for i in range(12)]
for content in records:
    n.admin("edit", {"user": "crowded", "content": content})
n.admin("edit", {"user": "someone else", "content": "varnish from other tenant"})
request = {"model": "test-model", "input": "Which VARNISH is preferred?", "store": True}
n.call("/v1/responses", request, user="crowded")
selected = json.loads(normal[-1]["input"][0]["content"].split("\n", 1)[1])["memories"]
assert selected[0] == records[-1] and selected[-1] == target
assert all(row in records for row in selected)
assert sum(len(row.encode()) for row in selected) <= 8192
assert selected == sorted(selected, key=records.index, reverse=True)
n.call("/v1/responses", {**request, "store": False}, user="crowded")
assert len(normal[-1]["input"]) == 1
wait(lambda: n.admin("status")["extraction_backlog"] == 0)

# Exercise both policies through a paired ingress, including response ancestry.
user = "scope-acceptance"
peer = Node(fake=False)
peer.admin("pair", n.admin("invite"))
n.call("/v1/conversations", {"memory_scope": "private"}, user=user, status=400)
local_chat = n.call("/v1/conversations", {"memory_scope": "conversation"}, user=user)
global_chat = n.call("/v1/conversations", {"memory_scope": "global"}, user=user)


def conversation_path(chat):
    return "/v1/conversations/" + chat["id"]


n.call(conversation_path(local_chat), {"memory_scope": "global"}, user=user, status=400)
n.call(conversation_path(local_chat), {"metadata": {"label": "Local"}}, user=user)
for content, chat in [
    ("global seed", None),
    ("local seed", local_chat),
    ("other seed", global_chat),
]:
    n.admin(
        "edit",
        {"user": user, "content": content, "conversation": chat["id"] if chat else ""},
    )


def from_peer(path, body=None):
    return peer.call(path, body, key=n.key, user=user)


def scope_memories(node):
    return node.admin("memory", {"user": user, "app": app})["memories"]


def model_memories():
    content = normal[-1]["input"][0]["content"]
    return set(json.loads(content.split("\n", 1)[1])["memories"])


app = next(a["id"] for a in n.admin("applications") if a["name"] == "Desktop")
wait(lambda: from_peer(conversation_path(local_chat))["memory_scope"] == "conversation")
wait(lambda: from_peer(conversation_path(global_chat))["memory_scope"] == "global")
wait(lambda: len(scope_memories(peer)) == 3)
peer.stop()
peer.start()
assert from_peer(conversation_path(local_chat))["memory_scope"] == "conversation"
assert from_peer(conversation_path(global_chat))["memory_scope"] == "global"
wait(lambda: from_peer("/v1/models/test-model")["id"] == "test-model")


def scoped_turn(message, **flags):
    return from_peer(
        "/v1/responses",
        {"model": "test-model", "input": "scope-check " + message, **flags},
    )


root = scoped_turn("root", conversation=local_chat["id"])
assert model_memories() == {"local seed"}
child = scoped_turn("child", previous_response_id=root["id"])
assert model_memories() == {"local seed"}
grandchild = scoped_turn("grandchild", previous_response_id=child["id"])
assert model_memories() == {"local seed"}
branch = peer.admin(
    "branch",
    {
        "app": app,
        "user": user,
        "id": local_chat["id"],
        "through": root["output"][-1]["id"],
        "label": "Scoped branch",
    },
)
assert branch["memory_scope"] == "conversation"
branch_response = scoped_turn("branch", conversation=branch["id"])
assert isinstance(normal[-1]["input"][0]["content"], list)
global_response = scoped_turn("global", conversation=global_chat["id"])
assert model_memories() == {"global seed", "other seed"}
scoped_turn("stateless", store=False)
assert len(normal[-1]["input"]) == 1

wait(lambda: peer.admin("status")["extraction_backlog"] == 0)
by_source = {}
for record in scope_memories(peer):
    by_source.setdefault(record["source"], []).append(record["conversation"])
for response in (root, child, grandchild):
    assert by_source[response["id"]] == [local_chat["id"]] * 2
assert by_source[branch_response["id"]] == [branch["id"]] * 2
assert set(by_source[global_response["id"]]) == {"", global_chat["id"]}
peer.stop()
n.stop()
server.shutdown()
