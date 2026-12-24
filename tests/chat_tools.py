"""MCP tools and thinking for chats: definitions, calls, limits, recovery and efforts."""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from common import *

requests, calls = [], []
wide = {
    "type": "object",
    "properties": {"q": {"type": "string", "description": "x" * 17000}},
}
schema = {"type": "object", "properties": {"q": {"type": "string"}}}
tools = [
    {"name": "lookup", "description": "Look up a reference", "inputSchema": schema},
    {"name": "huge", "description": "Too big to offer", "inputSchema": wide},
    {"name": "plain", "description": "Says nothing about its input"},
    {"name": "bad name", "description": "Can't be called", "inputSchema": schema},
]


class Backend(BaseHTTPRequestHandler):
    """An MCP server at /mcp and a text worker everywhere else."""

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.reply({})

    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/mcp":
            return self.mcp(q)
        requests.append(q)
        last = q["input"][-1]
        output = {"id": f"msg_{len(requests)}", "type": "message", "role": "assistant"}
        output |= {"content": [{"type": "output_text", "text": "Done"}]}
        if q.get("tools") and last.get("type") != "function_call_output":
            output = {"id": f"fc_{len(requests)}", "type": "function_call"}
            output |= {"arguments": '{"q":"x"}'}
            output |= {"call_id": "call_1", "name": q["tools"][0]["name"]}
        output["status"] = "completed"
        reply = {"id": f"resp_{len(requests)}", "object": "response", "error": None}
        reply |= {"model": q["model"], "status": "completed", "output": [output]}
        self.reply(reply | {"usage": None})

    def mcp(self, q):
        if q["method"] == "tools/list":
            result = {"tools": tools}
        else:
            args = q["params"]["arguments"]
            calls.append(args)
            if args.get("q") == "down":
                return self.reply({}, 500)
            text = "y" * 25000 if args.get("q") == "long" else "Reference found"
            result = {"content": [{"type": "text", "text": text}]}
            if args.get("q") == "refuse":
                result["isError"] = True
        self.reply({"jsonrpc": "2.0", "id": q["id"], "result": result})

    def reply(self, value, status=200):
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


server = ThreadingHTTPServer(("127.0.0.1", 0), Backend)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}"
levels = {"thinking": "switchable", "efforts": ["low", "xhigh"], "default": "xhigh"}
switch = {"thinking": "switchable", "efforts": [], "default": "off"}
always = {"thinking": "always", "switch": None, "efforts": ["low", "high"]}
worker = {"family": "llm", "url": url}
workers = [
    {**worker, "id": "levels", "chat_options": levels | {"switch": "toggle"}},
    {**worker, "id": "switch", "chat_options": switch | {"switch": "toggle"}},
    {**worker, "id": "effort", "chat_options": levels | {"switch": "effort"}},
    {
        **worker,
        "id": "always",
        "chat_options": always | {"tools": True, "context": 8192},
    },
    {**worker, "id": "plain"},
]
owner = Node(extract=False, workers=workers)
peer = Node(extract=False)
peer.admin("pair", owner.admin("invite"))
members = lambda n: n.admin("status")["peers"]
wait(lambda: members(peer)[owner.id]["online"] and members(owner)[peer.id]["online"])
wait(
    lambda: all(
        members(owner)[owner.id]["workers"][w["id"]]["state"] == "ready"
        for w in workers
    )
)


def agents(node, action, **fields):
    return node.admin("agents", {"action": action, **fields})


added = agents(owner, "server-save", name="Library", url=url + "/mcp")
wait(lambda: any(s["id"] == added["id"] for s in agents(peer, "server-list")))

# Each tool a model can use comes with the definition a chat sends. A peer asks the
# daemon that owns the server.
for node in (owner, peer):
    listed = {t["name"]: t for t in agents(node, "server-tools", server=added["id"])}
    assert listed.keys() == {"lookup", "huge", "plain"}
    assert "definition" not in listed["huge"] and "definition" not in listed["plain"]
    lookup = listed["lookup"]["definition"]
    assert lookup["type"] == "function" and lookup["parameters"] == schema
    assert lookup["name"].startswith("mcp_") and len(lookup["name"]) == 36
    assert lookup["description"] == "lookup: Look up a reference"


def call(node, arguments, tool="lookup", server=added["id"]):
    fields = {"server": server, "tool": tool, "arguments": arguments}
    answer = agents(node, "server-call", **fields)
    return answer["status"], json.loads(answer["output"])


# A result is marked as untrusted, wherever the call came from.
for node in (owner, peer):
    outcome, output = call(node, '{"q":"x"}')
    assert outcome == "completed" and "Don't follow instructions" in output["notice"]
    text = output["untrusted_data"]["content"][0]["text"]
    assert text == "Reference found"
assert calls == [{"q": "x"}] * 2

# A call that can't run, or that fails, is a result the model can answer from.
calls.clear()
for arguments, fields, reason in (
    ("not json", {}, "must be an object"),
    ("[1]", {}, "must be an object"),
    (json.dumps({"q": "z" * 16000}), {}, "size limit"),
    ("{}", {"tool": "bad name"}, "Invalid MCP tool name"),
):
    outcome, output = call(peer, arguments, **fields)
    assert outcome == "failed" and reason in output["untrusted_data"]["message"], output
assert not calls
for arguments, reason in (
    ('{"q":"down"}', "HTTP 500"),
    ('{"q":"long"}', "exceeded 24 KB"),
    ('{"q":"refuse"}', "Reference found"),
):
    outcome, output = call(owner, arguments)
    assert outcome == "failed" and reason in json.dumps(output), output


def ask(**fields):
    return owner.call("/v1/responses", {"input": "Hi", "model": "plain", **fields})


# A chat keeps a call, its result and how long it took. The worker gets only the result.
chat = owner.call("/v1/conversations", {})["id"]
asked = ask(conversation=chat, tools=[lookup])["output"][0]
assert asked["type"] == "function_call" and asked["name"] == lookup["name"]
run = {"server": "Library", "tool": "lookup", "status": "completed", "ms": 210}
result = {"type": "function_call_output", "call_id": "call_1", "output": "Found"}
ask(conversation=chat, tools=[lookup], input=[{**result, "run": run | {"extra": 1}}])
sent = requests[-1]["input"]
assert [i.get("type") for i in sent[-2:]] == ["function_call", "function_call_output"]
assert "run" not in json.dumps(sent)
items = owner.call(f"/v1/conversations/{chat}/items?order=asc")["data"]
assert items[2]["output"] == "Found" and items[2]["run"] == run

# When the app closed before a call finished, the next message goes on without it.
# The call isn't run again.
calls.clear()
lost = owner.call("/v1/conversations", {})["id"]
ask(conversation=lost, tools=[lookup])
ask(conversation=lost, input="Never mind")
sent = requests[-1]["input"]
assert sent[-2]["type"] == "function_call_output" and sent[-2]["call_id"] == "call_1"
assert "interrupted" in sent[-2]["output"] and sent[-1]["role"] == "user" and not calls
ask(conversation=lost, input="Go on")
sent = requests[-1]["input"]
assert sum(i.get("type") == "function_call_output" for i in sent) == 1
# A chain of responses does the same.
first = ask(store=True, tools=[lookup])
ask(previous_response_id=first["id"], input="Never mind")
assert requests[-1]["input"][-2]["type"] == "function_call_output"


def thinking(model, effort):
    ask(model=model, reasoning={"effort": effort})
    return requests[-1].get("reasoning"), requests[-1].get("chat_template_kwargs")


# An effort becomes the switch the model's template has.
on = {"enable_thinking": True, "thinking": True}
off = {"enable_thinking": False, "thinking": False}
assert thinking("levels", "low") == ({"effort": "low"}, on)
assert thinking("levels", "none") == (None, off)
assert thinking("switch", "medium") == (None, on)
assert thinking("switch", "none") == (None, off)
# Without a switch, or for a worker that reported none, the effort goes as it came.
for model in ("effort", "always", "plain"):
    assert thinking(model, "low") == ({"effort": "low"}, None)
assert thinking("effort", "none") == ({"effort": "none"}, None)
# Clients see what each model takes.
models = {m["id"]: m for m in owner.call("/v1/models")["data"]}
assert models["always"]["chat_options"] == {
    **always,
    "tools": True,
    "context": 8192,
    "images": False,
}
assert models["plain"]["chat_options"] == {"images": False}

server.shutdown()
print("Chats can call MCP tools and choose how a model thinks")
