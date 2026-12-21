"""Keep serving through slow peers, lost leases, descriptor exhaustion and long streams."""

from common import *
import base64
import functools
import hashlib
import resource
import ssl
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def join(node, desc):
    """Register a peer descriptor through the node's invitation endpoint."""
    invite = node.admin("invite")["invite"]
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE  # local test daemon with a self-signed certificate
    req = urllib.request.Request(
        f"https://127.0.0.1:{node.cfg['peer_port']}/join",
        json.dumps(desc).encode(),
        {"Authorization": "Bearer " + invite, "Content-Type": "application/json"},
    )
    urllib.request.urlopen(req, context=ctx, timeout=5).read()


def online(node, peer):
    return node.admin("status")["peers"][peer]["online"]


# 1. A peer that accepts TCP but never answers TLS must not make healthy peers
# appear offline. Its heartbeat stalls for the full request timeout.
a, b = Node(extract=False), Node(extract=False)
b.admin("pair", a.admin("invite"))
wait(lambda: online(a, b.id))
hung = socket.socket()
hung.bind(("127.0.0.1", 0))
hung.listen(64)
pin = "sha256//" + base64.b64encode(os.urandom(32)).decode()
stuck = hashlib.sha256(pin.encode()).hexdigest()[:24]
join(
    a,
    {
        "id": stuck,
        "url": f"https://127.0.0.1:{hung.getsockname()[1]}",
        "pin": pin,
        "token": os.urandom(32).hex(),
    },
)
samples = []
end = time.monotonic() + 7
while time.monotonic() < end:
    peers = a.admin("status")["peers"]
    assert not peers[stuck]["online"]
    samples.append(peers[b.id]["online"])
    time.sleep(0.1)
assert all(samples), (
    f"healthy peer offline in {samples.count(False)}/{len(samples)} samples"
)
a.stop()
b.stop()


# 2. A follower that takes a lease and then fails to sync with the leader
# must give the lease back before using another leader. Otherwise the
# conversation stays busy when the leader returns.
class Proxy:
    """Forward TCP. With a limit, cut connections whose response exceeds it."""

    def __init__(self):
        self.target = None
        self.limit = None
        self.cut = 0
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(64)
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            client, _ = self.sock.accept()
            threading.Thread(target=self.handle, args=(client,), daemon=True).start()

    def pump(self, src, dst, limited):
        total = 0
        try:
            while data := src.recv(65536):
                total += len(data)
                if limited and self.limit is not None and total > self.limit:
                    self.cut += 1
                    break
                dst.sendall(data)
        except OSError:
            pass
        for s in (src, dst):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def handle(self, client):
        try:
            upstream = socket.create_connection(("127.0.0.1", self.target))
        except OSError:
            client.close()
            return
        threading.Thread(
            target=self.pump, args=(client, upstream, False), daemon=True
        ).start()
        self.pump(upstream, client, True)
        client.close()
        upstream.close()


proxy = Proxy()
leader, follower = sorted(
    [Node(extract=False), Node(extract=False)], key=lambda n: n.id
)
leader.stop()
proxy.target = leader.cfg["peer_port"]
leader.cfg["advertise"] = f"https://127.0.0.1:{proxy.port}"
# Make the leader's sync replies much larger than lease replies, so the proxy
# can fail syncs while letting /lock and /unlock through.
leader.cfg["workers"] = [
    {"id": "padding", "url": "http://127.0.0.1:9", "note": "x" * 262144}
]
leader.start()
follower.admin("pair", leader.admin("invite"))


def led():
    s = follower.admin("status")
    return (
        s["coordinator"] == leader.id and "padding" in s["peers"][leader.id]["workers"]
    )


wait(led)
cid = follower.call("/v1/conversations", {})["id"]


def turn(text):
    return follower.call(
        "/v1/responses", {"model": "test-model", "conversation": cid, "input": text}
    )


assert turn("before")["status"] == "completed"
proxy.limit = 65536
time.sleep(0.5)  # let heartbeats already in flight finish
assert turn("during")["status"] == "completed"
assert proxy.cut, "no sync was interrupted"
proxy.limit = None
wait(led)
try:
    assert turn("after")["status"] == "completed"
except (OSError, AssertionError) as e:
    raise AssertionError("conversation stayed locked on the returning leader") from e
leader.stop()
follower.stop()


# 3. Running out of file descriptors must not stop the listener for good.
LIMIT = 128
spawn = subprocess.Popen
subprocess.Popen = functools.partial(
    spawn, preexec_fn=lambda: resource.setrlimit(resource.RLIMIT_NOFILE, (LIMIT, LIMIT))
)
try:
    small = Node(extract=False)
finally:
    subprocess.Popen = spawn


def descriptors():
    return len(os.listdir(f"/proc/{small.proc.pid}/fd"))


held = [
    socket.create_connection(("127.0.0.1", small.cfg["port"]))
    for _ in range(LIMIT - descriptors() + 32)
]
wait(lambda: descriptors() >= LIMIT - 1)
time.sleep(0.5)
for s in held:
    s.close()
wait(lambda: urllib.request.urlopen(small.url + "/health", timeout=1).status == 200)
assert small.respond()["status"] == "completed"
assert small.proc.poll() is None
small.stop()


# 4. Streams may outlast the response deadline while data keeps arriving, and
# end when the worker goes silent. Buffered responses keep the deadline.
DEADLINE, IDLE = 2000, 1500
RESULT = {
    "id": "resp_slow",
    "object": "response",
    "status": "completed",
    "output": [
        {
            "type": "message",
            "id": "msg_1",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "ok", "annotations": []}],
        }
    ],
    "usage": {"input_tokens": 1, "output_tokens": 1},
}


class Worker(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, data, content_type="application/json"):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.end_headers()
        self.wfile.write(data)
        self.wfile.flush()

    def do_GET(self):
        self.reply(b"{}")

    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        try:
            if self.path == "/v1/chat/completions":
                self.reply(b"", "text/event-stream")
                for _ in range(10):
                    time.sleep(0.4)
                    self.wfile.write(
                        b'data: {"object":"chat.completion.chunk","choices":[]}\n\n'
                    )
                    self.wfile.flush()
                self.wfile.write(b"data: [DONE]\n\n")
                return
            text = json.dumps(q["input"])
            if "buffered" in text:
                time.sleep(1.8 if "quick" in text else 5)
                self.reply(json.dumps(RESULT).encode())
                return
            created = {
                "type": "response.created",
                "response": {**RESULT, "status": "in_progress", "output": []},
            }
            self.reply(
                b"data: " + json.dumps(created).encode() + b"\n\n", "text/event-stream"
            )
            gaps = [6] if "stall" in text else [0.4] * 10
            for gap in gaps:
                time.sleep(gap)
                delta = {
                    "type": "response.output_text.delta",
                    "item_id": "msg_1",
                    "output_index": 0,
                    "content_index": 0,
                    "delta": "x",
                }
                self.wfile.write(b"data: " + json.dumps(delta).encode() + b"\n\n")
                self.wfile.flush()
            done = {"type": "response.completed", "response": RESULT}
            self.wfile.write(b"data: " + json.dumps(done).encode() + b"\n\n")
        except OSError:
            pass  # the daemon gave up on this request


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
node = Node(
    extract=False,
    inference_timeout_ms=DEADLINE,
    stream_idle_timeout_ms=IDLE,
    workers=[
        dict(id="slow", family="llm", url=f"http://127.0.0.1:{server.server_port}")
    ],
)
wait(lambda: node.call("/v1/models/slow")["id"] == "slow")


def stream(path, body):
    req = urllib.request.Request(
        node.url + path,
        json.dumps({**body, "stream": True}).encode(),
        {
            "Authorization": "Bearer " + node.key,
            "Content-Type": "application/json",
            "X-MindCluster-User": "u",
        },
    )
    start = time.monotonic()
    with urllib.request.urlopen(req, timeout=15) as r:
        lines = [l.decode().strip() for l in r]
    data = [l[5:].strip() for l in lines if l.startswith("data:")]
    return time.monotonic() - start, data


elapsed, data = stream("/v1/responses", {"model": "slow", "input": "long stream"})
events = [json.loads(d)["type"] for d in data]
assert elapsed * 1000 > DEADLINE + IDLE and events[-1] == "response.completed", (
    elapsed,
    events,
)
assert events.count("response.output_text.delta") == 10
elapsed, data = stream(
    "/v1/chat/completions",
    {"model": "slow", "messages": [{"role": "user", "content": "hi"}]},
)
assert elapsed * 1000 > DEADLINE + IDLE and data[-1] == "[DONE]" and len(data) == 11, (
    elapsed,
    data,
)
assert (
    node.call("/v1/responses", {"model": "slow", "input": "quick buffered"})["status"]
    == "completed"
)
elapsed, data = stream("/v1/responses", {"model": "slow", "input": "stall"})
events = [json.loads(d) for d in data]
assert events[-1]["type"] in ("error", "response.failed"), events
assert elapsed < 5.5, elapsed
start = time.monotonic()
error = node.call(
    "/v1/responses", {"model": "slow", "input": "slow buffered"}, status=502
)
assert (
    error["error"]["code"] == "upstream_timeout" and time.monotonic() - start < 4.5
), error
server.shutdown()
print("Resilience checks passed")
