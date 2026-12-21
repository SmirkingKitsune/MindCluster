"""Exercise the real HTTP worker adapter against a recording SGLang double."""

from common import *
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

seen = []
drop_health = threading.Event()
second_probe = threading.Event()
release_probe = threading.Event()
misses = []


class Worker(BaseHTTPRequestHandler):
    def send(self, content):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self):
        assert self.path == "/health"
        if drop_health.is_set():
            misses.append(1)
            if len(misses) == 2:
                second_probe.set()
                release_probe.wait(5)
            return
        self.send(b"{}")

    def do_POST(self):
        assert self.path == "/v1/responses"
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        seen.append(q)
        output = {
            "type": "message",
            "id": "msg_" + str(len(seen)),
            "role": "assistant",
            "content": [{"type": "output_text", "text": "ok", "annotations": []}],
        }
        result = {
            "id": "resp_" + str(len(seen)),
            "object": "response",
            "output": [output],
            "status": "completed",
            "usage": {"input_tokens_details": {"cached_tokens": 9}, "output_tokens": 1},
        }
        asked = json.dumps(q["input"])
        if q["stream"] and ("paced" in asked or "quiet" in asked):
            # Paced: a delta every 0.3 s for 2.4 s. Quiet: one delta, then 3.5 s of silence.
            # curl checks a silent transfer about once a second, so a 1 s limit can take
            # up to 2 s to fire. The rest is room for a loaded host.
            gaps = [0.3] * 8 if "paced" in asked else [0, 3.5]
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            try:
                for gap in gaps:
                    time.sleep(gap)
                    delta = {
                        "type": "response.output_text.delta",
                        "item_id": "msg_x",
                        "output_index": 0,
                        "content_index": 0,
                        "delta": "ok ",
                    }
                    self.wfile.write(("data: " + json.dumps(delta) + "\n\n").encode())
                    self.wfile.flush()
                self.wfile.write(
                    (
                        "data: "
                        + json.dumps({"type": "response.completed", "response": result})
                        + "\n\n"
                    ).encode()
                )
            except OSError:
                pass
            return
        if q["stream"]:
            self.send(
                (
                    "data: "
                    + json.dumps({"type": "response.completed", "response": result})
                    + "\n\n"
                ).encode()
            )
        else:
            self.send(json.dumps(result).encode())


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
node = Node(
    extract=False,
    workers=[dict(id="gpt-oss", url="http://127.0.0.1:" + str(server.server_port))],
)
wait(lambda: node.call("/v1/models/gpt-oss")["id"] == "gpt-oss")
base = {"model": "gpt-oss", "input": "first"}
node.call(
    "/v1/responses",
    {**base, "text": {"format": {"type": "json_schema", "schema": {"type": "object"}}}},
    status=400,
)
assert not seen
r = node.call(
    "/v1/responses", {**base, "store": True, "instructions": "only this turn"}
)
node.call("/v1/responses", {**base, "previous_response_id": r["id"], "input": "second"})
assert len(seen[-1]["input"]) == 3 and "instructions" not in seen[-1]
assert seen[-1]["cache_salt"] == seen[0]["cache_salt"]
node.call("/v1/responses", base, user="second user")
assert seen[-1]["cache_salt"] != seen[0]["cache_salt"]
assert len(seen[-1]["input"]) == 1
assert all(
    x["store"] is False and "previous_response_id" not in x and "conversation" not in x
    for x in seen
)
assert node.admin("status")["peers"][node.id]["metrics"]["cached_tokens"] == 27
if cli.exists():
    out = subprocess.check_output(
        [cli, "--data", node.root, "--stream", "respond", json.dumps(base)]
    )
    assert json.loads(out)["response"]["store"] is False

    # --timeout limits a silence, not the length of a stream that keeps sending.
    def stream(text):
        args = [
            cli,
            "--data",
            node.root,
            "--timeout",
            "1000",
            "--stream",
            "respond",
            json.dumps({**base, "input": text}),
        ]
        return subprocess.run(args, capture_output=True, text=True, timeout=30)

    started = time.monotonic()
    paced = stream("paced")
    assert time.monotonic() - started > 2, "the stream ended too soon to test"
    assert paced.returncode == 0, paced
    events = [json.loads(line)["type"] for line in paced.stdout.splitlines()]
    assert (
        events.count("response.output_text.delta") == 8
        and events[-1] == "response.completed"
    ), events
    quiet = stream("quiet")
    assert quiet.returncode == 4 and "response.completed" not in quiet.stdout, quiet
# Drop replies without returning an HTTP error. Synchronize on the next probe
# so the first missed health check has definitely been processed.
drop_health.set()
assert second_probe.wait(12)
assert node.call("/v1/responses", base)["status"] == "completed"
release_probe.set()


def worker_state():
    return node.admin("status")["peers"][node.id]["workers"]["gpt-oss"]["state"]


wait(lambda: worker_state() == "unhealthy")
drop_health.clear()
wait(lambda: worker_state() == "ready")
server.shutdown()
