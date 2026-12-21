"""A peer routes each request with its own view, without asking the coordinator first."""

from common import *
import selectors
import ssl
import statistics
import threading


class Proxy:
    """Forwards to a peer port. Each chunk waits `delay` seconds before it is passed on."""

    def __init__(self):
        self.target = None
        self.delay = 0.0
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
        for s in (client, upstream):
            s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        with client, upstream, selectors.DefaultSelector() as sel:
            sel.register(client, selectors.EVENT_READ, upstream)
            sel.register(upstream, selectors.EVENT_READ, client)
            try:
                while len(sel.get_map()):
                    for key, _ in sel.select():
                        data = key.fileobj.recv(65536)
                        if data:
                            time.sleep(self.delay)
                            key.data.sendall(data)
                        else:
                            sel.unregister(key.fileobj)
                            key.data.shutdown(socket.SHUT_WR)
            except OSError:
                pass


# The coordinator is the online peer with the lowest id. It sits behind the proxy and
# serves only "alternate", so "test-model" requests to the other peer stay there.
proxy = Proxy()
leader, ingress = sorted([Node(extract=False), Node(extract=False)], key=lambda n: n.id)
leader.stop()
proxy.target = leader.cfg["peer_port"]
leader.cfg["advertise"] = f"https://127.0.0.1:{proxy.port}"
leader.cfg["fake_model"] = "alternate"
leader.start()
ingress.admin("pair", leader.admin("invite"))


def ready():
    views = [n.admin("status") for n in (ingress, leader)]
    return all(
        len(s["peers"]) == 2
        and s["coordinator"] == leader.id
        and all(p["online"] for p in s["peers"].values())
        for s in views
    )


wait(ready)
# Requests for the coordinator's model still reach it.
assert (
    ingress.call("/v1/responses", {"model": "alternate", "input": "x"})["status"]
    == "completed"
)


def timed():
    start = time.monotonic()
    assert ingress.respond("hi")["status"] == "completed"
    return time.monotonic() - start


served = ingress.admin("status")["peers"][ingress.id]["metrics"]["requests"]
timed()
# Each pass through the proxy now takes 0.4 s. Asking the coordinator first would make
# every request wait at least 0.8 s, for the question and its answer.
proxy.delay = 0.4
took = [timed() for _ in range(5)]
assert statistics.median(took) < 0.2, took
assert ingress.admin("status")["peers"][ingress.id]["metrics"]["requests"] == served + 6
assert ready()
proxy.delay = 0.0

# The coordinator still answers older peers that ask it before each request.
tls = ssl.create_default_context()
tls.check_hostname = False
tls.verify_mode = ssl.CERT_NONE  # local test daemon with a self-signed certificate
tls.load_cert_chain(ingress.root / "cert.pem", ingress.root / "key.pem")
question = {"model": "test-model", "prefix": "", "schema": False, "large": False}
req = urllib.request.Request(
    f"https://127.0.0.1:{leader.cfg['peer_port']}/pick",
    json.dumps(question).encode(),
    {"Content-Type": "application/json"},
)
with urllib.request.urlopen(req, context=tls, timeout=5) as r:
    assert json.load(r)["id"] == ingress.id
print(
    "local routing ok: %.0f ms median with a slow coordinator"
    % (statistics.median(took) * 1000)
)
