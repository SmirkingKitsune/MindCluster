"""Weight transfers stream raw bytes: no base64, a request per 64 MiB, resumable."""

from common import *
import base64
import hashlib
import http.client
import selectors
import ssl
import threading


class Proxy:
    """Forwards to a peer port and counts the bytes sent back. A connection that has
    sent back more than `cut` bytes is closed."""

    def __init__(self):
        self.target = None
        self.returned = 0
        self.cut = None
        self.server = socket.create_server(("127.0.0.1", 0))
        self.port = self.server.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            client, _ = self.server.accept()
            threading.Thread(target=self.relay, args=(client,), daemon=True).start()

    def relay(self, client):
        try:
            upstream = socket.create_connection(("127.0.0.1", self.target))
        except OSError:
            client.close()
            return
        sent = 0
        with client, upstream, selectors.DefaultSelector() as sel:
            sel.register(client, selectors.EVENT_READ, upstream)
            sel.register(upstream, selectors.EVENT_READ, client)
            try:
                while len(sel.get_map()):
                    for key, _ in sel.select():
                        data = key.fileobj.recv(1 << 20)
                        if not data:
                            sel.unregister(key.fileobj)
                            key.data.shutdown(socket.SHUT_WR)
                            continue
                        if key.fileobj is upstream:
                            sent += len(data)
                            self.returned += len(data)
                            if self.cut is not None and sent > self.cut:
                                return
                        key.data.sendall(data)
            except OSError:
                pass


proxy = Proxy()
source, dest = Node(), Node()
source.stop()
proxy.target = source.cfg["peer_port"]
source.cfg["advertise"] = f"https://127.0.0.1:{proxy.port}"
source.start()
dest.admin("pair", source.admin("invite"))

MiB = 1 << 20
files = {
    "big.bin": os.urandom(150 * MiB + 12345),  # three requests: 64, 64 and 22 MiB
    "nested/small.bin": b"weights" * 100,
    "empty.bin": b"",
}
model = source.root / "models" / "demo"
for name, content in files.items():
    (model / "weights" / name).parent.mkdir(parents=True, exist_ok=True)
    (model / "weights" / name).write_bytes(content)
manifest = {
    "files": {
        n: {"size": len(c), "sha256": hashlib.sha256(c).hexdigest()}
        for n, c in files.items()
    }
}
(model / "manifest.json").write_text(json.dumps(manifest))
imported = dest.root / "imports" / "demo" / "weights"
total = sum(len(c) for c in files.values())


def transfer(status=200):
    start = proxy.returned
    reply = dest.admin("transfer", {"node": source.id, "id": "demo"}, status=status)
    return reply, proxy.returned - start


# The bytes cross the network once, without base64's extra third. TLS records and
# heartbeats add a little.
reply, sent = transfer()
assert reply["verified"]
assert all((imported / n).read_bytes() == c for n, c in files.items())
assert total < sent < total * 1.02, (total, sent)

# A partial file resumes where it stopped instead of starting again.
kept = 70 * MiB + 123
with open(imported / "big.bin", "r+b") as f:
    f.truncate(kept)
reply, sent = transfer()
assert reply["verified"] and (imported / "big.bin").read_bytes() == files["big.bin"]
assert sent < (len(files["big.bin"]) - kept) * 1.02 + MiB, sent

# A stream cut partway keeps the bytes that arrived, all correct, and the next
# transfer finishes from there.
with open(imported / "big.bin", "r+b") as f:
    f.truncate(0)
proxy.cut = 40 * MiB
transfer(status=502)
partial = (imported / "big.bin").read_bytes()
assert 0 < len(partial) < 64 * MiB and files["big.bin"].startswith(partial), len(
    partial
)
proxy.cut = None
reply, sent = transfer()
assert reply["verified"] and (imported / "big.bin").read_bytes() == files["big.bin"]
assert sent < (len(files["big.bin"]) - len(partial)) * 1.02 + MiB, sent

# The peer operation sends the requested range as plain bytes, and only to peers.
tls = ssl.create_default_context()
tls.check_hostname = False
tls.verify_mode = ssl.CERT_NONE  # local test daemon with a self-signed certificate
anonymous = ssl.create_default_context()
anonymous.check_hostname = False
anonymous.verify_mode = ssl.CERT_NONE
tls.load_cert_chain(dest.root / "cert.pem", dest.root / "key.pem")


def ask(body, context=tls):
    conn = http.client.HTTPSConnection(
        "127.0.0.1", source.cfg["peer_port"], timeout=10, context=context
    )
    conn.request(
        "POST", "/artifact-data", json.dumps(body), {"Content-Type": "application/json"}
    )
    r = conn.getresponse()
    data = r.read()
    conn.close()
    return r.status, r.getheader("Content-Type"), data


status, kind, data = ask({"id": "demo", "file": "big.bin", "offset": 5, "length": 1000})
assert (status, kind, data) == (
    200,
    "application/octet-stream",
    files["big.bin"][5:1005],
)
status, _, data = ask(
    {"id": "demo", "file": "nested/small.bin", "offset": 690, "length": MiB}
)
assert status == 200 and data == files["nested/small.bin"][690:]
status, _, data = ask(
    {"id": "demo", "file": "big.bin", "offset": len(files["big.bin"]), "length": 1}
)
assert (
    status == 400 and json.loads(data)["error"]["message"] == "Invalid artifact range"
)
status, _, data = ask(
    {"id": "demo", "file": "../manifest.json", "offset": 0, "length": 1}
)
assert status == 400 and json.loads(data)["error"]["message"] == "Unknown file"
status, _, _ = ask(
    {"id": "demo", "file": "big.bin", "offset": 0, "length": 1}, anonymous
)
assert status == 401

# Peers that only know the base64 chunks still get them.
peer = http.client.HTTPSConnection(
    "127.0.0.1", source.cfg["peer_port"], timeout=10, context=tls
)
peer.request(
    "POST",
    "/artifact",
    json.dumps({"id": "demo", "file": "big.bin", "offset": 0}),
    {"Content-Type": "application/json"},
)
chunk = base64.b64decode(json.load(peer.getresponse())["data"])
assert chunk == files["big.bin"][: 768 * 1024]
print("transfer stream ok")
