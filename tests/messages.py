"""The Anthropic Messages API: what reaches a worker, what comes back, and how errors look."""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from common import *

seen = []
events = (
    b'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n'
    b'event: message_stop\ndata: {"type":"message_stop"}\n\n'
)


class Worker(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send(self, data, status=200, kind="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.end_headers()
        self.wfile.write(data if isinstance(data, bytes) else json.dumps(data).encode())

    def do_GET(self):
        self.send({})

    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        seen.append((self.path, q))
        text = q.get("messages", [{}])[0].get("content")
        if text == "refuse":
            error = {"type": "invalid_request_error", "message": "The worker says no"}
            self.send({"type": "error", "error": error}, 400)
        elif text == "too long":
            error = {"type": "BadRequestError", "message": "The input is too long"}
            self.send({"type": "error", "error": error}, 400)
        elif text == "old runtime":
            self.send({"detail": "Not Found"}, 404)
        elif self.path == "/v1/messages/count_tokens":
            self.send({"input_tokens": 12})
        elif q.get("stream"):
            self.send(events, kind="text/event-stream")
        else:
            self.send(
                {
                    "id": "msg_1",
                    "type": "message",
                    "role": "assistant",
                    "model": q["model"],
                    "content": [{"type": "text", "text": "Hello"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 3, "output_tokens": 1},
                }
            )


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
upstream = f"http://127.0.0.1:{server.server_port}"


def worker(name, family="llm", **extra):
    return {"id": name, "family": family, "url": upstream, "capacity": 4, **extra}


host = Node(
    fake=False,
    extract=False,
    name="studio",
    workers=[
        worker("coder", card={"family": "llm", "adapters": ["terse"]}),
        worker("looker", vision=True, chat_options={"context": 32768}),
        worker("vectors", "embedding", chat_capable=False),
    ],
)
# Applications can use a second address. Nothing on this machine is assigned the one that
# `far` asks for, which must not stop it from starting.
door = Node(fake=False, extract=False, name="door", api_address="127.0.0.2")
far = Node(extract=False, api_address="192.0.2.1")
door.admin("pair", host.admin("invite"))


def wire(path, body=None, *, node=door, base=None, key=None, method=None, **headers):
    names = {
        "content_type": "application/json",
        "x_api_key": key or node.key,
        **headers,
    }
    req = urllib.request.Request(
        (base or node.url) + path,
        None if body is None else json.dumps(body).encode(),
        {k.replace("_", "-"): v for k, v in names.items() if v},
        method=method,
    )
    try:
        reply = urllib.request.urlopen(req, timeout=12)
    except urllib.error.HTTPError as e:
        reply = e
    with reply:
        return reply.status, reply.headers, reply.read()


def ask(text="Hi", model="coder", path="/v1/messages", **fields):
    options = {
        k: fields.pop(k)
        for k in (
            "node",
            "base",
            "key",
            "x_api_key",
            "authorization",
            "x_mindcluster_user",
        )
        if k in fields
    }
    body = {"max_tokens": 16, "messages": [{"role": "user", "content": text}], **fields}
    if model:
        body["model"] = model
    status, headers, data = wire(path, body, **options)
    return status, headers, json.loads(data)


def refused(result, status, kind, words=""):
    got, headers, body = result
    assert got == status and headers["Content-Type"] == "application/json", result
    assert body["type"] == "error" and body["error"]["type"] == kind, body
    assert (
        set(body["error"]) == {"type", "message"} and words in body["error"]["message"]
    ), body


def last():
    return seen[-1][1]


wait(
    lambda: (
        {m["id"] for m in door.call("/v1/models")["data"]}
        >= {"coder", "looker", "vectors"}
    )
)

# Both ways an Anthropic client sends its key work.
status, headers, reply = ask()
assert status == 200 and reply["content"] == [{"type": "text", "text": "Hello"}], reply
assert headers["X-MindCluster-Node"] == "studio"
assert ask(x_api_key=None, authorization="Bearer " + door.key)[0] == 200
refused(ask(key="wrong"), 401, "authentication_error")
refused(ask(x_api_key=None), 401, "authentication_error")

# The worker gets the fields it knows. Hints for Anthropic's own service are left out, and
# an application can't choose whose cache it shares.
tools = [{"name": "look", "description": "Look", "input_schema": {"type": "object"}}]
kept = {
    "system": [
        {"type": "text", "text": "Be brief", "cache_control": {"type": "ephemeral"}}
    ],
    "temperature": 0.5,
    "top_p": 0.9,
    "top_k": 5,
    "stop_sequences": ["END"],
    "thinking": {"type": "adaptive"},
    "output_config": {"effort": "low"},
    "tools": tools,
    "tool_choice": {"type": "auto"},
}
hints = {
    "metadata": {"user_id": "someone"},
    "service_tier": "auto",
    "context_management": {"edits": []},
    "cache_control": {"type": "ephemeral"},
    "cache_salt": "mine",
    "lora_path": "x",
}
assert ask(**kept, **hints)[0] == 200
sent = dict(last())
salt = sent.pop("cache_salt")
assert sent == {
    "model": "coder",
    "max_tokens": 16,
    "messages": [{"role": "user", "content": "Hi"}],
    **kept,
}, sent
assert salt and salt != "mine"
ask(x_mindcluster_user="another")
assert last()["cache_salt"] != salt
# Without these, an answer would look right and be wrong.
for field, value in (("thread", {}), ("mcp_servers", []), ("container", {})):
    refused(ask(**{field: value}), 400, "invalid_request_error", field)

# Images only inline, wherever they are, so a worker never fetches anything.
pixel = {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}
inline = [{"type": "image", "source": pixel}, {"type": "text", "text": "What is it?"}]
assert ask(inline, "looker")[0] == 200
refused(ask(inline), 400, "invalid_request_error", "vision")
count = len(seen)
for source in (
    {"type": "url", "url": "http://127.0.0.1/x.png"},
    {"type": "file", "file_id": "file_1"},
    {**pixel, "media_type": "text/html"},
    {**pixel, "data": "http://127.0.0.1/"},
    "http://127.0.0.1/x.png",
    None,
):
    image = {"type": "image", "source": source}
    result = {"type": "tool_result", "tool_use_id": "t", "content": [image]}
    for content in ([image], [result]):
        refused(ask(content, "looker"), 400, "invalid_request_error", "inline")
refused(ask([{"type": "document"}]), 400, "invalid_request_error", "text")
assert len(seen) == count
nested = [{"type": "tool_result", "tool_use_id": "t", "content": inline}]
assert ask(nested, "looker")[0] == 200
refused(ask(nested), 400, "invalid_request_error", "vision")

# A stream arrives as the worker sent it.
body = {
    "model": "coder",
    "max_tokens": 16,
    "stream": True,
    "messages": [{"role": "user", "content": "Hi"}],
}
status, headers, data = wire("/v1/messages", body)
assert (status, data) == (200, events), data
assert headers["Content-Type"] == "text/event-stream"
assert headers["X-MindCluster-Node"] == "studio"

# Adapters and aliases, as for chat completions.
assert ask(model="coder:terse")[2]["model"] == "coder:terse"
refused(ask(model="coder:other"), 400, "invalid_request_error")
door.admin("aliases", {"action": "set", "alias": "claude-opus-5-6", "target": "coder"})
assert ask(model="claude-opus-5-6")[2]["model"] == "coder"

# Errors have Anthropic's shape on its routes, whoever they come from, and OpenAI's
# elsewhere.
refused(ask("refuse"), 400, "invalid_request_error", "The worker says no")
refused(ask("too long"), 400, "invalid_request_error", "The input is too long")
refused(ask("old runtime"), 404, "not_found_error", "Not Found")
refused(ask(model="missing"), 404, "not_found_error")
refused(ask(model="vectors"), 400, "invalid_request_error")
status, _, data = wire("/v1/messages", {"model": "coder", "max_tokens": 1})
refused(
    (status, {"Content-Type": "application/json"}, json.loads(data)),
    400,
    "invalid_request_error",
)
status, _, data = wire("/v1/chat/completions", {"model": "missing", "messages": []})
assert status == 404 and set(json.loads(data)) == {"error"}, data

# The same for a request that asked for a stream and never got one.
refused(ask("refuse", stream=True), 400, "invalid_request_error", "The worker says no")
refused(ask(model="missing", stream=True), 404, "not_found_error")
refused(ask([{"type": "document"}], stream=True), 400, "invalid_request_error")

# Counting tokens is free of a key's limits, and a refusal says when to try again.
limited = door.admin("issue", {"name": "limited", "limits": {"requests_per_minute": 1}})
for _ in range(3):
    status, _, body = ask(key=limited["key"], path="/v1/messages/count_tokens")
    assert (status, body) == (200, {"input_tokens": 12}), body
assert "cache_salt" not in last() and "max_tokens" not in last()
assert ask(key=limited["key"])[0] == 200
result = ask(key=limited["key"])
refused(result, 429, "rate_limit_error")
assert int(result[1]["Retry-After"]) >= 1

# Anthropic clients list the models they can use, in the shape they expect.
version = {"anthropic_version": "2026-10-21"}
status, _, data = wire("/v1/models", **version)
listing = json.loads(data)
models = {m["id"]: m for m in listing["data"]}
assert set(models) == {"coder", "coder:terse", "looker", "claude-opus-5-6"}, models
assert all(m["type"] == "model" and m["display_name"] for m in models.values())
assert models["looker"]["max_input_tokens"] == 32768
assert listing["has_more"] is False and listing["last_id"] == listing["data"][-1]["id"]
page = json.loads(wire("/v1/models?after_id=" + listing["last_id"], **version)[2])
assert page["data"] == [] and page["has_more"] is False
assert json.loads(wire("/v1/models/coder", **version)[2])["type"] == "model"
status, _, data = wire("/v1/models/vectors", **version)
assert status == 404 and json.loads(data)["error"]["type"] == "not_found_error"
assert "/v1/messages" in door.call("/v1/models/coder")["endpoints"]

# A user's keys share a cache, and no one else's do.
robin = door.admin("users", {"action": "create", "name": "Robin"})
door.admin("users", {"action": "create", "name": "Sam"})
salts = {}
for name, who in (("one", "Robin"), ("two", "Robin"), ("three", "Sam"), ("four", None)):
    extra = {"account": who} if who else {}
    issued = door.admin("issue", {"name": name, "state": False, **extra})
    ask(key=issued["key"], x_mindcluster_user=name)
    salts[name] = last()["cache_salt"]
assert salts["one"] == salts["two"] and len(set(salts.values())) == 3, salts


# --- Named endpoints
def endpoints(**body):
    status = body.pop("status", 200)
    return door.admin("endpoints", body, status=status)


assert endpoints() == []
made = endpoints(action="save", name="coding", target="coder")
assert made["model"] == "coder" and made["ready"] is True, made
assert made["machines"] == [{"id": host.id, "name": "studio", "state": "ready"}], made
for bad in ("", "Coding", "a/b", "-x", "x" * 49, "a b"):
    endpoints(action="save", name=bad, target="coder", status=400)
endpoints(action="save", name="other", target="missing", status=404)
assert "/v1/messages" in endpoints()[0]["routes"]

# Every route works under its address, whichever model the application names.
at = "/e/coding"
for model in ("coder", "claude-haiku-5-5", None):
    assert ask(model=model, path=at + "/v1/messages")[2]["model"] == "coder"
assert ask(model=None, path=at + "/v1/messages/count_tokens")[0] == 200
chat = {"model": "gpt-9", "messages": [{"role": "user", "content": "Hi"}]}
assert wire(at + "/v1/chat/completions", chat)[0] == 200
assert last()["model"] == "coder"
listed = json.loads(wire(at + "/v1/models")[2])["data"]
assert [m["id"] for m in listed] == ["coding"], listed
listed = json.loads(wire(at + "/v1/models", **version)[2])["data"]
assert [(m["type"], m["id"]) for m in listed] == [("model", "coding")]
assert wire(at + "/v1/models/coding")[0] == 200
assert wire(at + "/v1/models/coder")[0] == 404

# Pointed at another model, on any machine, the address stays the same.
wait(lambda: host.admin("endpoints") != [])
host.admin("endpoints", {"action": "save", "name": "coding", "target": "looker"})
wait(lambda: endpoints()[0]["model"] == "looker")
assert ask(inline, None, path=at + "/v1/messages")[2]["model"] == "looker"

# It needs a key like any other address, and doesn't say which names exist without one.
refused(ask(path=at + "/v1/messages", key="wrong"), 401, "authentication_error")
refused(ask(path="/e/none/v1/messages", key="wrong"), 401, "authentication_error")
refused(ask(path="/e/none/v1/messages"), 404, "not_found_error", "none")
assert wire(at)[0] == 404 and wire("/e/")[0] == 404
assert (
    wire(
        at + "/admin/status",
        {},
        x_api_key=None,
        authorization="Bearer " + door.admin_key,
    )[0]
    == 401
)
endpoints(action="delete", name="coding")
assert endpoints() == []
assert ask(path=at + "/v1/messages")[0] == 404
# The same name can be used again.
endpoints(action="save", name="coding", target="claude-opus-5-6")
assert ask(path=at + "/v1/messages")[2]["model"] == "coder"


# --- The second address
network = door.admin("status")["options"]["network"]
assert network == {"address": "127.0.0.2", "port": door.cfg["port"], "listening": True}
outside = f"http://127.0.0.2:{door.cfg['port']}"
assert ask(base=outside)[0] == 200
assert ask(base=outside, path=at + "/v1/messages")[0] == 200
refused(ask(base=outside, key="wrong"), 401, "authentication_error")
# Applications only. Managing the cluster stays on this machine's own address.
operator = {"x_api_key": None, "authorization": "Bearer " + door.admin_key}
assert wire("/admin/status", {}, **operator)[0] == 200
assert wire("/admin/status", {}, base=outside, **operator)[0] == 401
network = far.admin("status")["options"]["network"]
assert network["listening"] is False and "address" in network["error"], network
assert host.admin("status")["options"]["network"] is None

# Two machines with one hostname are told apart by ID.
twins = [
    Node(fake=False, extract=False, name="twin", workers=[worker("coder")])
    for _ in range(2)
]
twins[1].admin("pair", twins[0].admin("invite"))
wait(lambda: len(twins[0].admin("status")["peers"]) == 2)
# Its workers take requests once the first health check is done.
wait(lambda: ask(node=twins[0])[0] == 200)
answered = ask(node=twins[0])[1]["X-MindCluster-Node"]
assert answered in [f"twin ({t.id[:8]})" for t in twins], answered

print("Messages API, named endpoints and the network address work")
