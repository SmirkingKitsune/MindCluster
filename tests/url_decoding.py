"""Percent-encoded URL paths and query parameters are decoded, and bad ones refused."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading

from common import *


class Worker(BaseHTTPRequestHandler):
    """An external worker that only answers health checks."""

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args):
        pass


def encoded(text):
    """Every byte of text as a %XX escape, as a cautious client might send it."""
    return "".join(f"%{byte:02X}" for byte in text.encode())


def refused(path):
    return n.call(path, status=400)["error"]["message"]


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
target = {"id": "target", "url": f"http://127.0.0.1:{server.server_port}"}
target["card"] = {"adapters": ["lora"]}
n = Node(extract=False, workers=[target])
wait(lambda: "target:lora" in {m["id"] for m in n.call("/v1/models")["data"]})

# A path segment may be encoded: JavaScript's encodeURIComponent turns ':' into %3A.
assert n.call("/v1/models/target%3Alora")["id"] == "target:lora"
assert n.call("/v1/models/" + encoded("test-model"))["id"] == "test-model"
cid = n.call("/v1/conversations", {})["id"]
assert n.call("/v1/conversations/" + encoded(cid))["id"] == cid
for word in ("one", "two", "three"):
    n.respond(word, conversation=cid)
items = f"/v1/conversations/{cid}/items"

# Query values, keys and cursors may be encoded.
plain = n.call(items + "?order=asc&limit=2")
assert [i["id"] for i in n.call(items + "?order=%61sc&limit=%32")["data"]] == [
    i["id"] for i in plain["data"]
]
assert n.call(items + f"?{encoded('order')}=asc&limit=2") == plain
after = n.call(items + "?order=asc&limit=2&after=" + encoded(plain["last_id"]))
assert after["data"][0]["id"] != plain["data"][0]["id"], after
assert n.call(items + "?&order=asc&&limit=2&") == plain

# Malformed escapes, encoded slashes in a path and NULs are refused.
assert refused(items + "?limit=%2") == "Malformed percent-encoding in the URL"
assert refused(items + "?limit=%zz") == "Malformed percent-encoding in the URL"
assert refused("/v1/models/target%2Flora") == "The URL path contains an encoded slash"
assert refused(items + "?after=a%00b") == "The URL contains an encoded NUL"

# Paging parameters must be exact.
for wrong in ("2abc", "+2", "0", "101", "", "-1"):
    assert refused(items + "?limit=" + wrong) == "Limit must be 1 to 100", wrong
assert refused(items + "?order=sideways") == "order must be asc or desc"
assert len(n.call(items + "?order=desc&limit=100")["data"]) == 6

server.shutdown()
print("URL paths and queries are decoded")
