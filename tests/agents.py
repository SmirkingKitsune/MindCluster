"""Verify owner-run agents, isolated memory and both MCP HTTP transports."""

import json
import re
import sqlite3
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from common import Node, backlog, wait

# The daemon reports the project version from CMakeLists.txt to MCP servers.
cmake = (Path(__file__).resolve().parents[1] / "CMakeLists.txt").read_text()
version = re.search(r"project\(MindCluster VERSION (\S+)", cmake)[1]
requests = []
tool_calls = []
# MCP requests as (path, method, session), the legacy server's open sessions with
# their call counts, and a request to end the session after its next call.
mcp_log = []
live = {}
expire = []
slow_started, release = threading.Event(), threading.Event()
# A tool the backend calls next, as text planted in a tool result would ask.
planted = []


def schedule(name):
    arguments = {"name": name, "prompt": "Self-run body", "delay_minutes": 1}
    return ("schedule_routine", arguments)


target = ""
schema = {
    "name": "lookup",
    "description": "Look up a reference",
    "inputSchema": {"type": "object"},
}


class Backend(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send(self, data=None, status=200, sse=False, headers=None):
        self.send_response(status)
        self.send_header(
            "Content-Type", "text/event-stream" if sse else "application/json"
        )
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if data is not None:
            data = json.dumps(data)
            self.wfile.write((f"data: {data}\r\n\r\n" if sse else data).encode())

    def do_GET(self):
        assert self.path == "/health"
        self.send({})

    def do_DELETE(self):
        session = self.headers["Mcp-Session-Id"]
        mcp_log.append((self.path, "DELETE", session))
        self.send(status=204 if live.pop(session, None) is not None else 404)

    def mcp(self, q):
        method = q["method"]
        session = self.headers["Mcp-Session-Id"]
        mcp_log.append((self.path, method, session))
        assert self.headers["Authorization"] == "Bearer mcp-secret"
        assert "text/event-stream" in self.headers["Accept"]
        if self.path == "/legacy":
            if method == "initialize":
                assert session is None
                session = "session-" + uuid.uuid4().hex
                live[session] = 0
                return self.send(
                    {
                        "jsonrpc": "2.0",
                        "id": q["id"],
                        "result": {"protocolVersion": "2025-11-25"},
                    },
                    headers={"Mcp-Session-Id": session},
                )
            if session not in live:
                return self.send(status=404)
            assert self.headers["MCP-Protocol-Version"] == "2025-11-25"
            if method == "notifications/initialized":
                return self.send(status=202)
        else:
            assert self.headers["MCP-Protocol-Version"] == "2026-07-28"
            assert self.headers["Mcp-Method"] == method
            assert q["_meta"]["io.modelcontextprotocol/clientInfo"] == {
                "name": "MindCluster",
                "version": version,
            }
        if method == "tools/list":
            result = {"tools": [schema, {**schema, "name": "restricted"}]}
        else:
            assert method == "tools/call" and q["params"]["name"] == "lookup"
            if self.path == "/mcp":
                assert self.headers["Mcp-Name"] == "lookup"
            tool_calls.append((self.path, q["params"]["arguments"]))
            text = "Reference found"
            if self.path == "/legacy":
                live[session] += 1
                text += f" (call {live[session]} in this session)"
                if expire:
                    expire.pop()
                    del live[session]
            result = {"content": [{"type": "text", "text": text}]}
        self.send(
            {"jsonrpc": "2.0", "id": q["id"], "result": result},
            sse=method == "tools/call",
        )

    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path in ("/mcp", "/legacy"):
            return self.mcp(q)
        assert self.path == "/v1/responses" and q["store"] is False
        requests.append(q)
        last = q["input"][-1]
        text = last.get("output") or last["content"][0]["text"]
        instructions = q.get("instructions", "")
        available = [tool["name"] for tool in q.get("tools", [])]
        calls = []
        if instructions.startswith("Extract persistent"):
            text = json.dumps(
                {
                    "memories": [text] if text.startswith("Private fact") else [],
                    "notes": [],
                }
            )
        elif planted and last.get("type") == "function_call_output":
            calls = [planted.pop()]
        elif text == "schedule please":
            calls = [schedule("Self-created")]
        elif text == "schedule twice":
            calls = [schedule("Twice A"), schedule("Twice B")]
        elif text == "ask the other agent":
            assert "message_agent" in available
            message = {"agent": target, "message": "How is the queue?"}
            calls = [("message_agent", message)]
        elif text == "use lookup":
            assert len(available) == 1 and available[0].startswith("mcp_")
            calls = [(available[0], {"term": "blue"})]
        elif text == "use lookup twice":
            mcp = next(name for name in available if name.startswith("mcp_"))
            planted.append((mcp, {"term": "green"}))
            calls = [(mcp, {"term": "blue"})]
        elif text == "lookup then schedule":
            planted.append(schedule("Planted"))
            mcp = next(name for name in available if name.startswith("mcp_"))
            calls = [(mcp, {"term": "blue"})]
        elif text == "attempt unlisted":
            calls = [("restricted", {})]
        elif text == "slow body":
            slow_started.set()
            release.wait(60)
            text = "Slow reply"
        elif text == "routine body":
            text = "Scheduled reply"
        else:
            text = "Reply: " + text
        output = [
            {
                "id": "fc_" + uuid.uuid4().hex,
                "call_id": "call_" + uuid.uuid4().hex,
                "type": "function_call",
                "name": name,
                "arguments": json.dumps(arguments),
            }
            for name, arguments in calls
        ] or [
            {
                "id": "msg_" + uuid.uuid4().hex,
                "role": "assistant",
                "type": "message",
                "content": [{"type": "output_text", "text": text}],
            }
        ]
        self.send(
            {
                "id": "resp_" + uuid.uuid4().hex,
                "status": "completed",
                "output": output,
            }
        )


def call(node, action, **fields):
    return node.admin("agents", {"action": action, **fields})


def chat(node, agent, title, text):
    cid = call(node, "chat-new", agent=agent, name=title)["id"]
    return call(node, "chat-send", agent=agent, conversation=cid, prompt=text)


def settings(agent, **changes):
    return {**agent, "agent": agent["id"], **changes}


backend = ThreadingHTTPServer(("127.0.0.1", 0), Backend)
threading.Thread(target=backend.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{backend.server_port}"
owner = Node(fake=False, workers=[{"id": "qa-model", "url": url, "capacity": 4}])
peer = Node(fake=False, extract=False)
peer.admin("pair", owner.admin("invite"))
wait(lambda: peer.call("/v1/models/qa-model"))
owner.call("/admin/agents", {"action": "list"}, status=401)

first = call(
    owner, "save", name="Planner", model="qa-model", instructions="Help organize tasks."
)
second = call(
    peer,
    "save",
    name="Reviewer",
    model="qa-model",
    memory="off",
    accept_agent_chats=True,
)
aid, target = first["id"], second["id"]
wait(lambda: target in {row["id"] for row in call(owner, "list")})
wait(lambda: aid in {row["id"] for row in call(peer, "list")})
run = chat(peer, aid, "First", "Private fact: the project is Indigo")
assert (
    "Indigo" in run["text"]
    and requests[0]["instructions"] == "You are Planner.\nHelp organize tasks."
)
scope = "agent:" + aid


def memories():
    with sqlite3.connect(owner.root / "state.db") as db:
        return db.execute(
            "SELECT parent,data FROM memories WHERE tenant=?", [scope]
        ).fetchall()


wait(
    lambda: any(
        parent == run["conversation"] and "Indigo" in data
        for parent, data in memories()
    )
)
call(
    owner,
    "chat-send",
    agent=aid,
    conversation=run["conversation"],
    prompt="What is the project?",
)
with_note = next(
    q
    for q in reversed(requests)
    if q.get("instructions", "").startswith("You are Planner")
)
assert (
    "Background records" in with_note["input"][0]["content"]
    and "Indigo" in with_note["input"][0]["content"]
)
chat(owner, aid, "Independent", "What is the project outside this chat?")
separate = next(
    q
    for q in reversed(requests)
    if q.get("instructions", "").startswith("You are Planner")
)
assert "Indigo" not in json.dumps(separate["input"])
first = call(owner, "save", **settings(first, memory="global"))
chat(owner, aid, "Wide", "Private fact: the dashboard is Amber")
wait(lambda: any(parent == "" and "Amber" in data for parent, data in memories()))
chat(owner, aid, "Next", "What is the dashboard?")
wide = next(
    q
    for q in reversed(requests)
    if q.get("instructions", "").startswith("You are Planner")
)
assert "Amber" in json.dumps(wide["input"]) and "Indigo" not in json.dumps(
    wide["input"]
)
first = call(owner, "save", **settings(first, memory="off"))
chat(owner, aid, "No memory", "Private fact: off-mode is Crimson")
assert "Amber" not in json.dumps(requests[-1]["input"])

first = call(owner, "save", **settings(first, allow_routines=True))
chat(owner, aid, "Schedule", "schedule please")
assert "schedule_routine" in [tool["name"] for tool in requests[-2]["tools"]]
routines = call(owner, "details", agent=aid)["routines"]
assert len(routines) == 1 and routines[0]["created_by"] == "agent"
assert routines[0]["next_at"] >= int(time.time() * 1000) + 50000
call(owner, "routine-toggle", agent=aid, routine=routines[0]["id"], enabled=False)

# The other agent's machine checks this permission. It must read it first, even when
# many changes came before it.
backlog(owner)
first = call(owner, "save", **settings(first, allow_routines=False, contacts=[target]))
assert (
    "How is the queue?"
    in chat(owner, aid, "Collaborate", "ask the other agent")["text"]
)


def planner_requests(start=0):
    return [
        q
        for q in requests[start:]
        if q.get("instructions", "").startswith("You are Planner")
    ]


# Another agent's reply goes back to the model marked as untrusted data.
framed = json.loads(planner_requests()[-1]["input"][-1]["output"])
assert "How is the queue?" in framed["untrusted_data"]["reply"]
assert "message_agent" in framed["notice"]
assert any(
    row.get("peer") == target for row in call(owner, "details", agent=aid)["chats"]
)
assert any(
    row.get("peer") == aid for row in call(peer, "details", agent=target)["chats"]
)

for path, protocol in (("/mcp", "2026-07-28"), ("/legacy", "2025-11-25")):
    server = call(
        owner,
        "server-save",
        name=path,
        url=url + path,
        token="mcp-secret",
        protocol=protocol,
    )
    assert "token" not in server
    assert {
        entry["name"] for entry in call(owner, "server-tools", server=server["id"])
    } == {"lookup", "restricted"}
    first = call(
        owner, "save", **settings(first, contacts=[], grants={server["id"]: ["lookup"]})
    )
    assert "Reference found" in chat(owner, aid, "Use MCP", "use lookup")["text"]
    assert tool_calls[-1] == (path, {"term": "blue"})
    assert (
        "unavailable" in chat(owner, aid, "Unlisted tool", "attempt unlisted")["text"]
    )
    assert "mcp-secret" not in json.dumps(call(peer, "server-list"))
assert len(tool_calls) == 2


# A run keeps one session per MCP server. Discovery and every call share it, and it
# closes when the run ends.
def sessions(start):
    return [(method, sid) for path, method, sid in mcp_log[start:] if path == "/legacy"]


handshake = ["initialize", "notifications/initialized"]
mark = len(mcp_log)
reply = chat(owner, aid, "Session", "use lookup twice")["text"]
used = sessions(mark)
assert [method for method, _ in used] == handshake + [
    "tools/list",
    "tools/call",
    "tools/call",
    "DELETE",
]
opened = used[1][1]
assert opened and all(sid == opened for _, sid in used[1:]) and opened not in live
assert "call 2 in this session" in reply

# When the server ends a session, the client opens another and the call goes through.
mark = len(mcp_log)
expire.append(True)
reply = chat(owner, aid, "Expired", "use lookup twice")["text"]
used = sessions(mark)
assert [method for method, _ in used] == handshake + [
    "tools/list",
    "tools/call",
    "tools/call",
    *handshake,
    "tools/call",
    "DELETE",
]
ended, replaced = used[1][1], used[6][1]
assert ended != replaced and used[4] == ("tools/call", ended)
assert used[-1] == ("DELETE", replaced) and not live
assert "call 1 in this session" in reply

# Once a tool result is in a conversation, its runs can't schedule routines, even
# if the result asks for one.
first = call(owner, "save", **settings(first, allow_routines=True))


def offered(q):
    return [tool["name"] for tool in q.get("tools", [])]


def self_created():
    return [
        row
        for row in call(owner, "details", agent=aid)["routines"]
        if row["created_by"] == "agent"
    ]


existing = len(self_created())
planted_chat = call(owner, "chat-new", agent=aid, name="Planted")["id"]
mark = len(requests)
reply = call(
    owner,
    "chat-send",
    agent=aid,
    conversation=planted_chat,
    prompt="lookup then schedule",
)["text"]
lookup, after = planner_requests(mark)[:2]
assert "schedule_routine" in offered(lookup)
assert "untrusted data" in lookup["instructions"]
assert offered(after) and "schedule_routine" not in offered(after)
result = json.loads(after["input"][-1]["output"])
assert result["untrusted_data"]["content"][0]["text"].startswith("Reference found")
assert "lookup" in result["notice"]
refused = "Routines can't be scheduled in a chat that contains tool results"
assert refused in reply and not planted and len(self_created()) == existing
mark = len(requests)
reply = call(
    owner,
    "chat-send",
    agent=aid,
    conversation=planted_chat,
    prompt="schedule please",
)["text"]
assert "schedule_routine" not in offered(planner_requests(mark)[0])
assert refused in reply and len(self_created()) == existing

# Agent-created routines are limited to one per run and ten a day.
assert (
    "Only one routine can be scheduled per run"
    in (chat(owner, aid, "Twice", "schedule twice")["text"])
)
names = [row["name"] for row in self_created()]
assert "Twice A" in names and "Twice B" not in names
for _ in range(10 - len(self_created())):
    chat(owner, aid, "Again", "schedule please")
assert (
    "10 routines in the past 24 hours"
    in (chat(owner, aid, "Over", "schedule please")["text"])
)
assert len(self_created()) == 10
for row in self_created():
    call(owner, "routine-remove", agent=aid, routine=row["id"])
first = call(owner, "save", **settings(first, allow_routines=False))

routine = call(
    peer,
    "routine-save",
    agent=aid,
    name="After restart",
    prompt="routine body",
    start_at=int(time.time() * 1000) + 2200,
)
owner.stop()
time.sleep(2.4)
assert not any(
    row.get("routine") == routine["id"]
    for row in call(peer, "details", agent=aid)["runs"]
)
owner.start()


def scheduled(node):
    return [
        row
        for row in call(node, "details", agent=aid)["runs"]
        if row["source"] == "scheduled"
    ]


wait(lambda: scheduled(owner) and scheduled(owner)[0]["status"] == "completed")
wait(lambda: scheduled(peer) and scheduled(peer)[0]["id"] == scheduled(owner)[0]["id"])
assert len(scheduled(owner)) == 1
assert not any("Crimson" in data for _, data in memories())
assert any(
    event["name"] == "lookup" and event["status"] == "completed"
    for run in call(owner, "details", agent=aid)["runs"]
    for event in run["events"]
)
assert not next(
    row
    for row in call(owner, "details", agent=aid)["routines"]
    if row["id"] == routine["id"]
)["enabled"]

# Routines run on a pool of workers. A slow routine doesn't hold up another
# agent's, and an occurrence waiting for a free worker stays due.
helper = call(owner, "save", name="Helper", model="qa-model", memory="off")["id"]


def soon(milliseconds):
    return int(time.time() * 1000) + milliseconds


def statuses(agent, routine):
    return [
        row["status"]
        for row in call(owner, "details", agent=agent)["runs"]
        if row.get("routine") == routine["id"]
    ]


def overlap(name):
    slow_started.clear()
    release.clear()
    slow = call(
        owner,
        "routine-save",
        agent=aid,
        name="Slow " + name,
        prompt="slow body",
        start_at=soon(300),
    )
    assert slow_started.wait(20)
    quick = call(
        owner,
        "routine-save",
        agent=helper,
        name="Quick " + name,
        prompt="routine body",
        start_at=soon(200),
    )
    return slow, quick


slow, quick = overlap("default")
try:
    wait(lambda: statuses(helper, quick) == ["completed"])
    assert statuses(aid, slow) == ["running"]
finally:
    release.set()
wait(lambda: statuses(aid, slow) == ["completed"])

owner.stop()
owner.cfg["agent_concurrency"] = 1
owner.start()
assert owner.admin("status")["options"]["agent_concurrency"] == 1
wait(lambda: owner.call("/v1/models/qa-model"))
slow, quick = overlap("serial")
try:
    time.sleep(2)
    assert statuses(helper, quick) == [] and statuses(aid, slow) == ["running"]
    waiting = next(
        row
        for row in call(owner, "details", agent=helper)["routines"]
        if row["id"] == quick["id"]
    )
    assert waiting["enabled"] and waiting["next_at"] == quick["next_at"]
finally:
    release.set()
wait(lambda: statuses(aid, slow) == ["completed"])
wait(lambda: statuses(helper, quick) == ["completed"])

# Every daemon keeps the newest agent_run_history runs of each agent, and never
# removes one in progress. The workspace shows the newest 100, newest first.
for node in (owner, peer):
    node.stop()
    node.cfg["agent_run_history"] = 20
    node.start()
    assert node.admin("status")["options"]["agent_run_history"] == 20
wait(lambda: owner.call("/v1/models/qa-model"))


def kept(node):
    with sqlite3.connect(node.root / "state.db") as db:
        rows = db.execute("SELECT id FROM agent_runs WHERE tenant=?", [scope])
        return {row[0] for row in rows}


def shown(node):
    return [row["id"] for row in call(node, "details", agent=aid)["runs"]]


slow_started.clear()
release.clear()
slow = call(
    owner,
    "routine-save",
    agent=aid,
    name="Slow history",
    prompt="slow body",
    start_at=soon(300),
)
try:
    assert slow_started.wait(20)
    running = next(
        row["id"]
        for row in call(owner, "details", agent=aid)["runs"]
        if row.get("routine") == slow["id"]
    )
    history = call(owner, "chat-new", agent=aid, name="History")["id"]
    made = [
        call(owner, "chat-send", agent=aid, conversation=history, prompt=f"Note {i}")[
            "run"
        ]
        for i in range(25)
    ]
    for node in (owner, peer):
        wait(lambda: kept(node) == set(made[-20:]) | {running}, timeout=30)
finally:
    release.set()
wait(lambda: statuses(aid, slow) == ["completed"])
for node in (owner, peer):
    wait(lambda: kept(node) == set(made[-19:]) | {running}, timeout=30)
    wait(lambda: shown(node) == [running, *reversed(made[-19:])])
backend.shutdown()
