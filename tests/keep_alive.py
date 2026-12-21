"""Connections stay open between requests: on the API and peer ports, from peer to
peer, and to upstream workers."""

from common import *
import http.client
import socket
import selectors
import ssl
import statistics
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HEALTH = b"GET /health HTTP/1.1\r\nHost: test\r\n\r\n"


def read_reply(sock):
    """Reads one response with a Content-Length body from a raw socket."""
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = sock.recv(4096)
        assert chunk, "connection closed before a response"
        data += chunk
    head, rest = data.split(b"\r\n\r\n", 1)
    lines = head.decode().split("\r\n")
    headers = {k.lower(): v.strip() for k, v in (l.split(":", 1) for l in lines[1:])}
    size = int(headers["content-length"])
    while len(rest) < size:
        chunk = sock.recv(4096)
        assert chunk, "connection closed inside a response"
        rest += chunk
    return lines[0], headers, rest[size:]


def seconds_until_closed(sock):
    """Waits for the server to close an idle connection."""
    start = time.monotonic()
    sock.settimeout(60)
    assert sock.recv(1) == b""
    return time.monotonic() - start


# A connection left idle after a response is closed after about 30 s. This runs while
# the rest of the test does.
a = Node(extract=False)
idle = socket.create_connection(("127.0.0.1", a.cfg["port"]))
idle.sendall(HEALTH)
status, headers, _ = read_reply(idle)
assert status == "HTTP/1.1 200 OK" and headers["keep-alive"] == "timeout=30", headers
closed_after = []
waiter = threading.Thread(
    target=lambda: closed_after.append(seconds_until_closed(idle))
)
waiter.start()

# The API port answers several requests on one connection, errors included.
api = http.client.HTTPConnection("127.0.0.1", a.cfg["port"], timeout=10)
api.connect()
first = api.sock
auth = {
    "Authorization": "Bearer " + a.key,
    "Content-Type": "application/json",
    "X-MindCluster-User": "u",
}
for method, path, body, expected in [
    ("GET", "/health", None, 200),
    ("POST", "/v1/responses", "{not json", 400),
    ("POST", "/v1/responses", json.dumps({"model": "test-model", "input": "hi"}), 200),
    ("GET", "/v1/no-such-route", None, 404),
    ("GET", "/health", None, 200),
]:
    api.request(method, path, body, auth)
    reply = api.getresponse()
    reply.read()
    assert reply.status == expected, (path, reply.status)
    assert not reply.will_close and api.sock is first, path
# A streamed response still ends its connection.
api.request(
    "POST",
    "/v1/responses",
    json.dumps({"model": "test-model", "input": "hi", "stream": True}),
    auth,
)
reply = api.getresponse()
assert reply.status == 200 and reply.getheader("Content-Type") == "text/event-stream"
assert b"response.completed" in reply.read() and reply.will_close
api.close()

# Requests sent together are answered in order on the same connection.
with socket.create_connection(("127.0.0.1", a.cfg["port"]), timeout=10) as raw:
    raw.sendall(HEALTH + HEALTH.replace(b"\r\n\r\n", b"\r\nConnection: close\r\n\r\n"))
    status, headers, rest = read_reply(raw)
    assert status == "HTTP/1.1 200 OK" and "keep-alive" in headers
    # The second request asked to close: its response says so, and the connection ends.
    while chunk := raw.recv(4096):
        rest += chunk
    assert rest.startswith(b"HTTP/1.1 200 OK") and b"Connection: close" in rest, rest


# Peers reuse their connections. The heartbeat syncs each peer every 250 ms, which
# used to cost a TCP connection and a TLS handshake each time. b advertises a proxy
# that counts the connections a opens to it.
class Proxy:
    def __init__(self, target):
        self.target = target
        self.accepted = 0
        self.server = socket.create_server(("127.0.0.1", 0))
        self.port = self.server.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            client, _ = self.server.accept()
            self.accepted += 1
            threading.Thread(target=self.relay, args=(client,), daemon=True).start()

    def relay(self, client):
        try:
            upstream = socket.create_connection(("127.0.0.1", self.target))
        except OSError:
            client.close()
            return
        with client, upstream, selectors.DefaultSelector() as sel:
            sel.register(client, selectors.EVENT_READ, upstream)
            sel.register(upstream, selectors.EVENT_READ, client)
            try:
                while len(sel.get_map()):
                    for key, _ in sel.select():
                        data = key.fileobj.recv(65536)
                        if data:
                            key.data.sendall(data)
                        else:
                            sel.unregister(key.fileobj)
                            key.data.shutdown(socket.SHUT_WR)
            except OSError:
                pass


b_peer = port()
proxy = Proxy(b_peer)
b = Node(extract=False, peer_port=b_peer, advertise=f"https://127.0.0.1:{proxy.port}")
b.admin("pair", a.admin("invite"))


def online(node, other):
    peer = node.admin("status")["peers"].get(other.id)
    return peer is not None and peer["online"]


wait(lambda: online(a, b) and online(b, a))
time.sleep(1)
synced = a.admin("status")["peers"][b.id]["last_seen"]
opened = proxy.accepted
time.sleep(5)
# About 20 heartbeats went to b. Another peer call at the same time can open a
# second connection.
assert proxy.accepted - opened <= 2, proxy.accepted - opened
assert a.admin("status")["peers"][b.id]["last_seen"] - synced >= 4000
assert online(a, b) and online(b, a)

# The peer port also answers several requests on one TLS connection.
tls = ssl.create_default_context()
tls.check_hostname = False
tls.verify_mode = ssl.CERT_NONE  # local test daemon with a self-signed certificate
tls.load_cert_chain(b.root / "cert.pem", b.root / "key.pem")
peer = http.client.HTTPSConnection(
    "127.0.0.1", a.cfg["peer_port"], timeout=10, context=tls
)
peer.connect()
first = peer.sock
for _ in range(3):
    peer.request("GET", "/no-such-route")
    reply = peer.getresponse()
    reply.read()
    assert reply.status >= 400 and not reply.will_close and peer.sock is first
peer.close()
# A connection that stays open must not hold back the end of a response. The first
# response on a new TLS connection waited for a delayed acknowledgement, about 40 ms.
took = []
for _ in range(5):
    peer = http.client.HTTPSConnection(
        "127.0.0.1", a.cfg["peer_port"], timeout=10, context=tls
    )
    peer.connect()
    start = time.monotonic()
    peer.request("GET", "/no-such-route")
    peer.getresponse().read()
    took.append(time.monotonic() - start)
    peer.close()
assert statistics.median(took) < 0.02, took

# Upstream workers get one connection for consecutive requests. One closed by the
# worker while idle is replaced without an error.
connections = 0
served = []


class Worker(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 1  # closes a connection after 1 s without a request

    def log_message(self, *_):
        pass

    def setup(self):
        global connections
        super().setup()
        connections += 1
        self.number = connections

    def send(self, body, content_type="application/json"):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.send(b"{}")

    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        served.append(self.number)
        n = len(served)
        output = {
            "type": "message",
            "id": f"msg_{n}",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "ok", "annotations": []}],
        }
        result = {
            "id": f"resp_{n}",
            "object": "response",
            "output": [output],
            "status": "completed",
            "usage": {"output_tokens": 1},
        }
        if q["stream"]:
            event = {"type": "response.completed", "response": result}
            self.send(
                ("data: " + json.dumps(event) + "\n\n").encode(), "text/event-stream"
            )
        else:
            self.send(json.dumps(result).encode())


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
c = Node(
    extract=False,
    workers=[dict(id="kept", url=f"http://127.0.0.1:{server.server_port}")],
)
wait(lambda: c.call("/v1/models/kept")["id"] == "kept")
for i in range(6):
    if i != 2:
        c.call("/v1/responses", {"model": "kept", "input": str(i)})
        continue
    # A streamed reply in between leaves the connection usable too.
    req = urllib.request.Request(
        c.url + "/v1/responses",
        json.dumps({"model": "kept", "input": "s", "stream": True}).encode(),
        {
            "Authorization": "Bearer " + c.key,
            "Content-Type": "application/json",
            "X-MindCluster-User": "u",
        },
    )
    with urllib.request.urlopen(req, timeout=15) as r:
        assert b"response.completed" in r.read()
# Health checks can briefly hold the kept connection, which opens a second one.
assert len(served) == 6 and len(set(served)) <= 2, served
for i in range(3):
    time.sleep(1.5)
    c.call("/v1/responses", {"model": "kept", "input": "after idle"})
assert len(served) == 9 and served[-1] not in served[:6], served

waiter.join()
assert 25 < closed_after[0] < 36, closed_after
print("keep-alive ok: idle API connection closed after %.1f s" % closed_after[0])
