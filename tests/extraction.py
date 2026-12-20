"""Deterministic queue and capacity checks with a blocked inference backend."""

import json
import threading
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from common import Node, wait

release = threading.Event()
started = threading.Event()
finish = threading.Event()
expanded = threading.Event()
calls = Counter()
lock = threading.Lock()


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
        assert self.path == "/v1/responses" and q["store"] is False
        assert "extraction" not in q
        text = "ok"
        if q.get("instructions", "").startswith("Extract persistent"):
            message = q["input"][-1]["content"][0]["text"]
            with lock:
                calls[message] += 1
                if message == "second":
                    expanded.set()
            assert release.wait(15)
            text = json.dumps({"memories": [message, message], "notes": []})
        elif q["input"][-1]["content"][0]["text"] == "hold":
            started.set()
            assert finish.wait(12)
        self.send(
            {
                "id": "resp_" + uuid.uuid4().hex,
                "status": "completed",
                "output": [
                    {
                        "id": "msg_" + uuid.uuid4().hex,
                        "role": "assistant",
                        "type": "message",
                        "content": [{"type": "output_text", "text": text}],
                    }
                ],
            }
        )


def memory(node):
    return node.admin("memory", {"user": "u"})


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
host = Node(
    fake=False,
    workers=[
        {
            "id": "test-model",
            "capacity": 4,
            "url": f"http://127.0.0.1:{server.server_port}",
        }
    ],
)
ingress = Node(fake=False, extraction_concurrency=1)
try:
    ingress.admin("pair", host.admin("invite"))
    wait(lambda: ingress.call("/v1/models/test-model")["id"] == "test-model")
    assert ingress.admin("status")["options"]["extraction_concurrency"] == 1
    first = ingress.respond("deleted", store=True)
    wait(lambda: calls["deleted"] == 1)
    ingress.respond("next", store=True)
    host.respond("other", store=True)
    wait(lambda: calls["other"] == 1)
    # One local and one remote background lease share the host's two-slot limit.
    assert ingress.admin("status")["extraction_active"] == 1
    assert host.admin("status")["extraction_active"] == 1
    for i in range(6):
        host.respond(f"queued {i}", store=True)
    assert host.respond("foreground")["status"] == "completed"
    assert calls == Counter({"deleted": 1, "other": 1})
    assert memory(host)["extraction"] == {"pending": 7, "retrying": 0}
    ingress.call("/v1/responses/" + first["id"], method="DELETE")
    release.set()
    wait(
        lambda: all(
            n.admin("status")["extraction_backlog"] == 0 for n in (ingress, host)
        )
    )
    assert calls == Counter(
        ["deleted", "next", "other"] + [f"queued {i}" for i in range(6)]
    )
    assert [r["content"] for r in memory(ingress)["memories"]] == ["next"]
    assert sorted(m["content"] for m in memory(host)["memories"]) == ["other"] + [
        f"queued {i}" for i in range(6)
    ]
    # Keep one interactive generation open. No second job may start until
    # the generation has finished, even though the worker has ample capacity.
    release.clear()
    solo = Node(
        fake=False,
        workers=[
            {
                "id": "test-model",
                "capacity": 8,
                "url": f"http://127.0.0.1:{server.server_port}",
            }
        ],
    )
    wait(lambda: solo.call("/v1/models/test-model")["id"] == "test-model")
    with ThreadPoolExecutor(1) as pool:
        request = pool.submit(solo.respond, "hold")
        try:
            assert started.wait(3)
            solo.respond("first", store=True)
            wait(lambda: calls["first"] == 1)
            solo.respond("second", store=True)
            assert not expanded.wait(0.5)
        finally:
            finish.set()
        assert request.result()["status"] == "completed"
        assert expanded.wait(3)
        assert solo.admin("status")["extraction_active"] == 2
        release.set()
        wait(lambda: solo.admin("status")["extraction_backlog"] == 0)
        assert calls["first"] == calls["second"] == 1
    solo.stop()
finally:
    release.set()
    ingress.stop()
    host.stop()
    server.shutdown()
