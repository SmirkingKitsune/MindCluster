"""Images in Responses and saved chats: limits, storage, peers, cleanup and deletion."""

import base64
import hashlib
import os
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from common import *

PNG = b"\x89PNG\r\n\x1a\n"
MB = 1024 * 1024
requests = []
# What the worker answers next: "fail", or function calls to make.
script = []


class Worker(BaseHTTPRequestHandler):
    """An external worker that keeps the requests it gets and streams its replies."""

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.reply({})

    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        requests.append(q)
        step = script.pop(0) if script else None
        if step == "fail":
            return self.reply({"error": {"message": "Out of tokens"}}, 400)
        text = "Seen"
        if q.get("instructions", "").startswith("Extract persistent"):
            text = json.dumps({"memories": ["Prefers tea"], "notes": ["In a hurry"]})
        content = [{"type": "output_text", "text": text, "annotations": []}]
        mark = os.urandom(8).hex()
        message = {"id": "msg_" + mark, "type": "message", "role": "assistant"}
        message |= {"status": "completed", "content": content}
        thought = {"id": "rs_" + mark, "type": "reasoning", "summary": []}
        thought |= {"content": [{"type": "reasoning_text", "text": "Hmm"}]}
        usage = {"input_tokens": 12, "output_tokens": 7, "total_tokens": 19}
        reply = {"id": "resp_" + mark, "object": "response"}
        reply |= {"model": q["model"], "status": "completed", "error": None}
        reply |= {"output": [thought, message], "usage": usage}
        if not q["stream"]:
            return self.reply(reply)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        time.sleep(0.2)
        self.event("response.reasoning_text.delta", output_index=0, delta="Hmm")
        time.sleep(0.3)
        # The answer is written over time, but its text is held back and comes at once.
        self.event("response.output_item.done", output_index=0, item=thought)
        time.sleep(0.8)
        self.event("response.output_text.delta", output_index=1, delta=text)
        self.event("response.completed", response=reply)

    def event(self, name, **data):
        self.wfile.write(f"data: {json.dumps({'type': name, **data})}\n\n".encode())
        self.wfile.flush()

    def reply(self, value, status=200):
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}"
workers = [
    {"id": "sees", "family": "llm", "url": url, "vision": True},
    {"id": "reads", "family": "llm", "url": url, "vision": False},
]


def picture(size=2000, head=PNG):
    """An image of `size` bytes that no other test sends."""
    return head + os.urandom(size - len(head))


def part(data, kind="image/png", **fields):
    image = f"data:{kind};base64," + base64.b64encode(data).decode()
    return {"type": "input_image", "image_url": image, **fields}


def ask(node, *parts, text="Look", status=200, **fields):
    content = [{"type": "input_text", "text": text}, *parts]
    body = {"model": "sees", "input": [{"role": "user", "content": content}], **fields}
    return node.call("/v1/responses", body, status=status)


def stored(node):
    root = node.root / "attachments"
    return {p.name: p for p in root.glob("*/*")} if root.exists() else {}


def download(node, file_id, user="u"):
    request = urllib.request.Request(
        f"{node.url}/v1/files/{file_id}/content",
        headers={"Authorization": "Bearer " + node.key, "X-MindCluster-User": user},
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as reply:
            return reply.status, reply.headers["Content-Type"], reply.read()
    except urllib.error.HTTPError as error:
        return error.code, None, error.read()


def sent_images():
    """The images in the last chat request a worker got, oldest first."""
    chats = [q for q in requests if "Extract" not in q.get("instructions", "")]
    return [
        base64.b64decode(p["image_url"].split(",", 1)[1])
        for item in chats[-1]["input"]
        if isinstance(item.get("content"), list)
        for p in item["content"]
        if p["type"] == "input_image"
    ]


node = Node(extract=False, workers=workers)
status = lambda n: n.admin("status")["peers"][n.id]
wait(lambda: status(node)["workers"]["sees"]["state"] == "ready")
wait(lambda: status(node)["workers"]["reads"]["state"] == "ready")

# Clients learn which models read images.
models = {m["id"]: m for m in node.call("/v1/models")["data"]}
assert models["sees"]["chat_options"]["images"] is True
assert models["reads"]["chat_options"]["images"] is False

# Only inline images of the four types are taken, whatever type the client names.
remote = {"type": "input_image", "image_url": "https://example.com/a.png"}
assert ask(node, remote, status=400)["error"]["code"] == "invalid_image"
for bad in (
    part(b"<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml"),
    part(b"plain text, not an image"),
    {"type": "input_image", "image_url": "data:image/png;base64,!!!!"},
    {"type": "input_image", "image_url": "data:image/png;base64,"},
    {"type": "input_image", "file_id": "file_" + "a" * 64},
):
    assert ask(node, bad, status=400)["error"]["code"] == "invalid_image", bad
assert (
    "detail"
    in ask(node, part(picture(), detail="huge"), status=400)["error"]["message"]
)
from_model = {"role": "assistant", "content": [part(picture())]}
body = {"model": "sees", "input": [from_model]}
assert (
    "user message" in node.call("/v1/responses", body, status=400)["error"]["message"]
)
# The limits: 20 MB an image, 8 images and 40 MB a message.
assert (
    ask(node, part(picture(20 * MB + 1)), status=413)["error"]["code"]
    == "image_too_large"
)
nine = [part(picture()) for _ in range(9)]
assert ask(node, *nine, status=400)["error"]["code"] == "too_many_images"
three = [part(picture(14 * MB)) for _ in range(3)]
assert "40 MB" in ask(node, *three, status=413)["error"]["message"]
refused = ask(node, part(picture()), model="reads", status=400)["error"]
assert refused["code"] == "unsupported_model", refused
assert not requests and not stored(node)

# An unsaved request reaches the worker with its image, and nothing is written.
jpeg = picture(head=b"\xff\xd8\xff\xe0")
ask(node, part(jpeg, "image/png"))
assert sent_images() == [jpeg] and not stored(node)
assert "data:image/jpeg;base64," in json.dumps(requests[-1])

# A saved chat keeps the file ID in the message and the bytes in a file.
photo = picture(3 * MB)
name = hashlib.sha256(photo).hexdigest()
chat = node.call("/v1/conversations", {})["id"]
ask(node, part(photo, detail="high"), conversation=chat)
assert sent_images() == [photo]
items = node.call(f"/v1/conversations/{chat}/items?order=asc")["data"]
kept = items[0]["content"][1]
assert kept == {"type": "input_image", "detail": "high", "file_id": "file_" + name}
assert list(stored(node)) == [name] and stored(node)[name].read_bytes() == photo
assert stored(node)[name].stat().st_mode & 0o077 == 0
database = b"".join(p.read_bytes() for p in node.root.glob("state.db*"))
assert base64.b64encode(photo)[:64] not in database
assert download(node, "file_" + name) == (200, "image/png", photo)
# Another user can't read it, and an ID can't name another path.
assert download(node, "file_" + name, user="someone else")[0] == 404
for bad in (name, "file_" + name[:-1], "file_..", "file_..%2F..%2Fapp.key"):
    assert download(node, bad)[0] == (400 if "%2F" in bad else 404), bad

# Later turns send the image again. A model that can't read images gets a note.
ask(node, conversation=chat, text="And now?")
assert sent_images() == [photo]
ask(node, conversation=chat, text="And you?", model="reads")
assert not sent_images() and "can't read images" in json.dumps(requests[-1])
# So does a chain of responses.
first = ask(node, part(photo), store=True)
ask(node, previous_response_id=first["id"])
assert sent_images() == [photo]

# Stored items say how the reply went. A worker never sees that.
request = urllib.request.Request(
    node.url + "/v1/responses",
    json.dumps(
        {"model": "sees", "input": "Go", "conversation": chat, "stream": True}
    ).encode(),
    {
        "Authorization": "Bearer " + node.key,
        "Content-Type": "application/json",
        "X-MindCluster-User": "u",
    },
)
with urllib.request.urlopen(request, timeout=15) as stream:
    assert b"response.completed" in stream.read()
thought, answer = node.call(f"/v1/conversations/{chat}/items?order=asc")["data"][-2:]
assert thought["run"]["model"] == answer["run"]["model"] == "sees"
assert 150 <= thought["run"]["wait_ms"] < 2000, thought["run"]
assert 250 <= thought["run"]["ms"] < 1000 and "wait_ms" not in answer["run"]
assert 700 <= answer["run"]["ms"] < 3000, answer["run"]
assert answer["run"]["input_tokens"] == 12 and answer["run"]["output_tokens"] == 7
ask(node, conversation=chat)
assert '"run"' not in json.dumps(requests[-1])

# Images go in newest first until 40 MB. The rest become a note.
long = node.call("/v1/conversations", {})["id"]
album = [picture(15 * MB) for _ in range(3)]
for shot in album:
    ask(node, part(shot), conversation=long)
assert sent_images() == album[1:]
assert "left out to keep the request small" in json.dumps(requests[-1]["input"][0])

# A failed reply leaves no file, and neither does a deleted chat.
script.append("fail")
ask(node, part(picture()), conversation=chat, status=400)
branch = node.admin("branch", {"id": chat, "through": items[-1]["id"], "user": "u"})
assert len(stored(node)) == 5
node.admin("chat-delete", {"id": long, "user": "u"})
wait(lambda: list(stored(node)) == [name])
node.call("/v1/responses/" + first["id"], method="DELETE")
node.admin("chat-delete", {"id": chat, "user": "u"})
node.call(f"/v1/conversations/{chat}", status=404)
time.sleep(1.5)
# The branch still shows it.
assert list(stored(node)) == [name] and download(node, "file_" + name)[2] == photo
node.admin("chat-delete", {"id": branch["id"], "user": "u"})
wait(lambda: not stored(node))
assert download(node, "file_" + name)[0] == 404
node.admin("chat-delete", {"id": chat, "user": "u"}, status=404)

# History tells when each chat was last used.
before = time.time() * 1000
early, late = (node.call("/v1/conversations", {})["id"] for _ in range(2))
time.sleep(1.1)
ask(node, conversation=early)
rows = {c["id"]: c["last_at"] for c in node.admin("history", {"user": "u"})}
assert rows[early] > rows[late] and before - 1000 <= rows[late] <= time.time() * 1000

# Memory extraction reads what the person typed, never images or attached files.
learner = Node(workers=workers)
wait(lambda: status(learner)["workers"]["sees"]["state"] == "ready")
requests.clear()
told = learner.call("/v1/conversations", {"memory_scope": "conversation"})["id"]
file = '<file name="notes.txt">\nI only drink coffee\n</file>'
attached = [part(picture()), {"type": "input_text", "text": file}]
ask(learner, *attached, conversation=told, text="I prefer tea")
memories = lambda: learner.admin("memory", {"user": "u"})["memories"]
wait(lambda: len(memories()) == 2)
asked = [q for q in requests if "Extract" in q.get("instructions", "")]
read = json.dumps(asked[0]["input"])
assert "I prefer tea" in read and "image" not in read and "coffee" not in read
shared = learner.call("/v1/conversations", {})["id"]
ask(learner, conversation=shared, text="I always prefer tea")
wait(lambda: len(memories()) == 4)
# Deleting a chat forgets its own notes and keeps what every chat shares.
learner.admin("chat-delete", {"id": told, "user": "u"})
learner.admin("chat-delete", {"id": shared, "user": "u"})
assert [m["content"] for m in memories()] == ["Prefers tea"]
learner.stop()

# Peers copy images in the background, and heartbeats stay on time meanwhile.
peer = Node(extract=False, workers=workers)
peer.admin("pair", node.admin("invite"))
other = lambda n, o: n.admin("status")["peers"][o.id]
wait(lambda: other(node, peer)["online"] and other(peer, node)["online"])
# A chat stored before these images shows the event log is caught up.
chat = node.call("/v1/conversations", {})["id"]
shots = [picture(20 * MB) for _ in range(4)]
offline = []
done = threading.Event()


def watch():
    while not done.is_set():
        for a, b in ((node, peer), (peer, node)):
            if not other(a, b)["online"]:
                offline.append(time.time())
        time.sleep(0.05)


# The two nodes share one application key here, so one user sees one history on both.
peer.key = node.key
watcher = threading.Thread(target=watch)
watcher.start()
for pair in (shots[:2], shots[2:]):
    node.call(
        f"/v1/conversations/{chat}/items",
        {"items": [{"role": "user", "content": [part(shot) for shot in pair]}]},
    )
names = {hashlib.sha256(shot).hexdigest(): shot for shot in shots}
wait(lambda: stored(peer).keys() == names.keys(), timeout=30)
done.set()
watcher.join()
assert not offline, "copying images delayed a heartbeat"
assert all(stored(peer)[n].read_bytes() == shot for n, shot in names.items())

# A reply that needs a missing or damaged file gets it at once.
missing, damaged = list(stored(peer).values())[:2]
missing.unlink()
damaged.write_bytes(b"")
for path in (missing, damaged):
    assert download(peer, "file_" + path.name)[2] == names[path.name]
    assert path.read_bytes() == names[path.name]
# A peer that knows no such file says so, and only peers may ask.
unknown = {"folder": missing.parent.name, "file": "f" * 64}
node.call("/attachment", unknown, status=404)

# An image that couldn't be copied is a note, not a failed reply.
missing.unlink()
node.stop()
wait(lambda: not other(peer, node)["online"])
assert download(peer, "file_" + missing.name)[0] == 404
node.start()
wait(lambda: other(peer, node)["online"])
assert download(peer, "file_" + missing.name)[2] == names[missing.name]

# Deleting the chat on one peer clears the files on both.
app = hashlib.sha256(node.key.encode()).hexdigest()
peer.admin("chat-delete", {"id": chat, "user": "u", "app": app})
wait(lambda: not stored(peer) and not stored(node), timeout=20)

server.shutdown()
print("Images are stored, copied, sent and removed as they should be")
