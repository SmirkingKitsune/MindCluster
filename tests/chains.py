"""previous_response_id chains: stored responses stay small, and long chains are compacted."""

import sqlite3
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from common import *

turns = []
summaries = []


class Worker(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.reply({})

    def reply(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if q.get("instructions", "").startswith("Summarize"):
            summaries.append(json.loads(q["input"][0]["content"]))
            answer = json.dumps({"summary": f"chain facts {len(summaries)}"})
        else:
            turns.append(q)
            answer = "reply " + "r" * 60
        suffix = uuid.uuid4().hex
        self.reply(
            {
                "status": "completed",
                "id": "resp_" + suffix,
                "output": [
                    {
                        "id": "msg_" + suffix,
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": answer}],
                    }
                ],
            }
        )


def database(node, query, *args):
    uri = (node.root / "state.db").resolve().as_uri() + "?mode=ro"
    with sqlite3.connect(uri, uri=True) as db:
        return db.execute(query, args).fetchall()


def stored(node, rid):
    return database(node, "SELECT length(data) FROM responses WHERE id=?", rid)[0][0]


def texts(request):
    return json.dumps(request["input"])


def items(node, rid, status=200):
    return node.call(
        f"/v1/responses/{rid}/input_items?order=asc&limit=100", status=status
    )


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
n = Node(
    fake=False,
    extract=False,
    compact_bytes=1500,
    workers=[{"id": "test-model", "url": f"http://127.0.0.1:{server.server_port}"}],
)
wait(lambda: n.call("/v1/models/test-model")["id"] == "test-model")

# A 40-turn chain: each stored response holds only its own turn, and the replayed
# context stays near the compaction budget instead of growing with the chain.
chain = [n.respond("turn 0 " + "x" * 150, store=True)]
for i in range(1, 40):
    chain.append(
        n.respond(f"turn {i} " + "x" * 150, previous_response_id=chain[-1]["id"])
    )
sizes = [stored(n, r["id"]) for r in chain]
assert sizes[-1] < 2 * sizes[1], sizes
assert summaries, "the chain was never compacted"
last = turns[-1]
assert len(texts(last)) < 4 * 1500, len(texts(last))
assert f"chain facts {len(summaries)}" in texts(last)
assert "turn 39 " in texts(last) and "turn 0 " not in texts(last)
# The full input history can still be listed.
history = items(n, chain[-1]["id"])["data"]
assert len(history) == 2 * 39 + 1, len(history)
assert history[0]["content"][0]["text"].startswith("turn 0 ")
assert history[-1]["content"][0]["text"].startswith("turn 39 ")

# A branch from the middle replays only its own ancestors and reuses their summary.
before = len(summaries)
fork = n.respond("fork " + "y" * 20, previous_response_id=chain[20]["id"])
assert "turn 20 " in texts(turns[-1]) and "turn 21 " not in texts(turns[-1])
assert "chain facts" in texts(turns[-1])
assert len(summaries) - before <= 1
assert len(items(n, fork["id"])["data"]) == 2 * 21 + 1

# A chain that starts in a conversation replays the conversation's earlier items,
# but not items deleted since then.
cid = n.call("/v1/conversations", {})["id"]
first = n.respond("conversation secret " + "s" * 20, conversation=cid)
second = n.respond("conversation second", conversation=cid)
follow = n.respond("chained from conversation", previous_response_id=second["id"])
assert "conversation secret" in texts(turns[-1]) and "conversation second" in texts(
    turns[-1]
)
assert len(items(n, follow["id"])["data"]) == 5
secret = n.call(f"/v1/conversations/{cid}/items?order=asc")["data"][0]
assert "conversation secret" in json.dumps(secret)
n.call(f"/v1/conversations/{cid}/items/{secret['id']}", method="DELETE")
n.respond("after deletion", previous_response_id=follow["id"])
assert "conversation secret" not in texts(turns[-1])
assert "conversation second" in texts(turns[-1])
assert len(items(n, second["id"])["data"]) == 2
# Later conversation turns are not part of an earlier response's history.
assert "after deletion" not in json.dumps(items(n, first["id"])["data"])

# Deleting a response removes it from every chain that continues it, with a clear error.
# Delete a response a stored summary is attached to, between turns 10 and 19.
keyed = {row[0] for row in database(n, "SELECT id FROM summaries")}
middle = next(r["id"] for r in chain[10:20] if r["id"] in keyed)
n.call("/v1/responses/" + middle, method="DELETE")


def attempt(previous, status):
    body = {
        "input": "continue",
        "model": "test-model",
        "previous_response_id": previous,
    }
    return n.call("/v1/responses", body, status=status)


error = attempt(chain[-1]["id"], 409)
assert error["error"]["code"] == "chain_broken", error
assert items(n, chain[-1]["id"], status=409)["error"]["code"] == "chain_broken"
assert n.call("/v1/responses/" + chain[-1]["id"])["id"] == chain[-1]["id"]
attempt(fork["id"], 409)  # the fork continues turn 20, after the deleted turn
fine = n.respond("still fine", previous_response_id=chain[9]["id"])
assert "turn 9 " in texts(turns[-1])
assert middle not in {row[0] for row in database(n, "SELECT id FROM summaries")}
attempt("resp_missing", 404)

# Restarting keeps chains replayable.
n.stop()
n.start()
wait(lambda: n.call("/v1/models/test-model")["id"] == "test-model")
again = n.respond("after restart", previous_response_id=fine["id"])
assert "still fine" in texts(turns[-1]) and "chain facts" in texts(turns[-1])
assert len(items(n, again["id"])["data"]) == 2 * 11 + 1
print(
    f"Chain checks passed: stored response {sizes[1]} -> {sizes[-1]} bytes over 40 turns, "
    f"replayed input {len(texts(last))} bytes, {len(summaries)} summaries"
)
