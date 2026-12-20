"""An application key can be limited to a number of requests at once and a minute."""

from concurrent.futures import ThreadPoolExecutor
import time

from common import *

n = Node(fake_delay_ms=1500, capacity=8)
pool = ThreadPoolExecutor(4)


def post(path, body, key):
    """Status, error code and Retry-After of a request."""
    headers = {"Authorization": "Bearer " + key, "Content-Type": "application/json"}
    headers["X-MindCluster-User"] = "u"
    data = json.dumps(body).encode()
    request = urllib.request.Request(n.url + path, data, headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as r:
            return r.status, None, r.headers.get("Retry-After")
    except urllib.error.HTTPError as e:
        code = json.load(e).get("error", {}).get("code")
        return e.code, code, e.headers.get("Retry-After")


def ask(key):
    return post("/v1/responses", {"input": "hi", "model": "test-model"}, key)


def apps():
    return {a["name"]: a for a in n.admin("applications")}


# Limits are checked when a key is issued or changed.
for wrong in ({"concurrency": 0}, {"concurrency": "2"}, {"tokens": 5}, []):
    n.admin("issue", {"name": "bad", "limits": wrong}, status=400)
n.admin("limits", {"id": "nobody", "limits": {}}, status=404)
game = n.admin("issue", {"name": "game", "state": False, "limits": {"concurrency": 1}})
assert game["limits"] == {"concurrency": 1}, game
assert apps()["game"]["limits"] == {"concurrency": 1}
other = n.admin("issue", {"name": "other", "state": False})["key"]
assert "limits" not in apps()["other"]

# One request at once: a second waits for the first, other keys don't.
first = pool.submit(ask, game["key"])
time.sleep(0.3)
elsewhere = pool.submit(ask, other)
assert ask(game["key"]) == (429, "rate_limit_exceeded", "1")
# Inference on the gateway routes counts too. Reading a video job list doesn't.
media = post("/v1/embeddings", {"input": "hi"}, game["key"])
assert media[:2] == (429, "rate_limit_exceeded"), media
videos = n.call("/v1/videos", key=game["key"])
assert videos["data"] == [], videos
assert not first.done()
assert first.result()[0] == 200 and elsewhere.result()[0] == 200
assert ask(game["key"])[0] == 200
assert post("/v1/embeddings", {"input": "hi"}, game["key"])[0] != 429

# A rate limit: two requests a minute, then a wait of about 30 seconds for the next.
n.admin("limits", {"id": game["id"], "limits": {"requests_per_minute": 2}})
assert apps()["game"]["limits"] == {"requests_per_minute": 2}
assert ask(game["key"])[0] == 200 and ask(game["key"])[0] == 200
status, code, wait_for = ask(game["key"])
assert (status, code) == (429, "rate_limit_exceeded"), status
assert 20 <= int(wait_for) <= 30, wait_for
# Without a concurrency limit, two requests may now overlap.
n.admin("limits", {"id": game["id"], "limits": {"concurrency": 2}})
both = [pool.submit(ask, game["key"]) for _ in range(2)]
assert [f.result()[0] for f in both] == [200, 200]

# Limits survive a restart, and an empty object removes them.
n.stop()
n.start()
assert apps()["game"]["limits"] == {"concurrency": 2}
n.admin("limits", {"id": game["id"], "limits": {"concurrency": None}})
assert "limits" not in apps()["game"]
assert [f.result()[0] for f in [pool.submit(ask, game["key"]) for _ in range(3)]] == [
    200
] * 3

pool.shutdown()
print("Application keys keep to their limits")
