"""Exercise modality routing and raw media through the authenticated peer path."""

import io
import json
import threading
import time
import urllib.error
import urllib.request
import wave
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from card_live import Probe
from common import Node, wait

fail_once = threading.Event()
failures = []
sample = io.BytesIO()
with wave.open(sample, "wb") as wav:
    wav.setparams((1, 2, 8000, 0, "NONE", ""))
    wav.writeframes(b"\x00\x00\x12\x01\x00\x00\xee\xfe" * 1000)
audio = sample.getvalue()
video = b"\x00\x00\x00\x18ftypmp42"


class Worker(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send(self, data, status=200, content_type="application/json", headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data if isinstance(data, bytes) else json.dumps(data).encode())

    def do_GET(self):
        if self.path == "/health":
            self.send({})
        elif self.path == "/v1/videos/worker-job/content":
            if self.headers.get("Range"):
                assert self.headers["Range"] == "bytes=0-3"
                self.send(
                    video[:4],
                    206,
                    "video/mp4",
                    {"Content-Range": f"bytes 0-3/{len(video)}"},
                )
            else:
                self.send(video, 200, "video/mp4")
        else:
            assert self.path == "/v1/videos/worker-job"
            self.send(
                {
                    "id": "worker-job",
                    "status": "completed",
                    "file_path": "/worker/video.mp4",
                }
            )

    def do_DELETE(self):
        assert self.path == "/v1/videos/worker-job"
        self.send({"id": "worker-job", "status": "deleted"})

    def do_POST(self):
        data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        form = self.headers.get("Content-Type", "").startswith("multipart/form-data")
        q = data if form else json.loads(data)
        if self.path == "/v1/embeddings":
            if fail_once.is_set():
                fail_once.clear()
                failures.append(self.server.server_port)
                self.send({"error": {"message": "Try another worker"}}, 503)
                return
            time.sleep(0.23)
        if self.path == "/v1/audio/transcriptions":
            assert b'name="model"\r\n\r\nasr\r\n' in q and audio in q
            self.send({"text": "example"})
        elif self.path == "/v1/audio/speech":
            self.send(audio, content_type="audio/wav")
        elif self.path == "/v1/videos":
            self.send(
                {
                    "id": "worker-job",
                    "model": "movies",
                    "status": "queued",
                    "file_path": "/private",
                }
            )
        elif self.path == "/v1/chat/completions" and q.get("stream"):
            self.send(
                b'data: {"object":"chat.completion.chunk","choices":[]}\r\n\r\n'
                b"data: [DONE]\r\n\r\n",
                content_type="text/event-stream",
            )
        elif self.path == "/v1/responses":
            self.send({"id": "resp_synthetic", "status": "completed", "output": []})
        else:
            self.send(
                {
                    "model": q.get("model"),
                    "path": self.path,
                    "served_by": self.server.server_port,
                    "cache_salt": q.get("cache_salt"),
                }
            )


def backend():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def workers(server, families):
    return [
        {
            "id": model,
            "family": family,
            "media_kind": kind,
            "url": f"http://127.0.0.1:{server.server_port}",
            "chat_capable": family in ("llm", "vlm"),
            "capacity": 1,
            **(extra[0] if extra else {}),
        }
        for model, family, kind, *extra in families
    ]


primary, replica = backend(), backend()
WorkerA = Node(
    fake=False,
    extract=False,
    workers=workers(
        primary,
        [
            ("vectors", "embedding", "auto"),
            ("chat", "llm", "auto"),
            ("vision", "llm", "auto", {"vision": True}),
            # Configured before vision-language models became text generation.
            ("legacy", "vlm", "auto"),
            ("speech", "tts", "auto", {"speech": {"fields": None, "voices": []}}),
            # Only a model that speaks lists what its speech requests take.
            ("asr", "asr", "auto", {"speech": {"fields": None, "voices": None}}),
            ("movies", "diffusion-media", "video"),
        ],
    )
    + [
        {
            "id": "thinker",
            "family": "omni",
            "omni_text_only": True,
            "url": f"http://127.0.0.1:{primary.server_port}",
        }
    ],
)
WorkerB = Node(
    fake=False,
    extract=False,
    workers=workers(
        replica,
        [
            ("vectors", "embedding", "auto"),
            ("ranking", "rerank", "auto"),
            ("pictures", "diffusion-media", "image"),
            ("rating", "reward", "auto"),
            ("decider", "decision", "auto"),
            ("diffusion", "diffusion-language", "auto"),
        ],
    ),
)
ingress = Node(fake=False, extract=False)
for peer in (WorkerA, WorkerB):
    peer.admin("pair", ingress.admin("invite"))
wait(
    lambda: all(
        ingress.admin("status")["peers"][peer.id]["workers"]["vectors"]["state"]
        == "ready"
        for peer in (WorkerA, WorkerB)
    )
)
wait(
    lambda: (
        {m["id"] for m in ingress.call("/v1/models")["data"]}
        >= {
            "vectors",
            "vision",
            "legacy",
            "speech",
            "asr",
            "movies",
            "pictures",
            "ranking",
            "rating",
            "decider",
            "diffusion",
            "thinker",
        }
    )
)

appkey = ingress.admin("issue", {"name": "gateway-only", "state": False})["key"]


def wire(
    path,
    body=None,
    *,
    key=None,
    user="u",
    method=None,
    content_type="application/json",
    headers=None,
):
    req = urllib.request.Request(
        ingress.url + path,
        data=body
        if isinstance(body, bytes)
        else (json.dumps(body).encode() if body is not None else None),
        headers={
            "Authorization": "Bearer " + (key or appkey),
            "Content-Type": content_type,
            "X-MindCluster-User": user,
            **(headers or {}),
        },
        method=method,
    )
    try:
        reply = urllib.request.urlopen(req, timeout=12)
    except urllib.error.HTTPError as exc:
        reply = exc
    with reply:
        return reply.status, reply.headers, reply.read()


def payload(path, body=None, **options):
    status, _, data = wire(path, body, **options)
    assert status == 200, (path, status, data)
    return json.loads(data)


assert (
    wire("/v1/embeddings", {"model": "vectors", "input": "test"}, key="bad")[0] == 401
)
assert wire("/v1/embeddings", {"model": "speech", "input": "test"})[0] == 400
assert wire("/v1/responses", {"model": "speech", "input": "test"})[0] == 404
assert wire("/admin/aliases", {}, key=appkey)[0] == 401
assert ingress.call("/v1/models/speech")["endpoints"] == ["/v1/audio/speech"]
assert ingress.call("/v1/models/speech")["speech"] == {"fields": None, "voices": []}
assert "speech" not in ingress.call("/v1/models/asr")
assert ingress.call("/v1/models/thinker")["endpoints"] == ["/v1/chat/completions"]
assert wire("/v1/audio/speech", {"model": "thinker", "input": "Hello"})[0] == 400
thinker_chat = {"model": "thinker", "messages": [{"role": "user", "content": "Hello"}]}
assert (
    wire("/v1/chat/completions", dict(thinker_chat, modalities=["text", "audio"]))[0]
    == 400
)
assert (
    payload("/v1/chat/completions", dict(thinker_chat, modalities=["text"]))["model"]
    == "thinker"
)
assert ingress.call("/v1/models/pictures")["endpoints"] == ["/v1/images/generations"]
ingress.admin("aliases", {"action": "set", "alias": "embed", "target": "vectors"})
ingress.admin("aliases", {"action": "set", "alias": "assistant", "target": "vision"})
ingress.admin(
    "aliases", {"action": "set", "alias": "vision", "target": "vectors"}, status=409
)
assert ingress.call("/v1/models/embed")["endpoints"] == ["/v1/embeddings"]
wait(lambda: any(a["id"] == "embed" for a in WorkerB.admin("aliases")))
assert (
    payload("/v1/responses", {"model": "assistant", "input": "Hello"})["model"]
    == "assistant"
)
fail_once.set()
embedding = payload("/v1/embeddings", {"model": "embed", "input": "test"})
assert embedding["model"] == "vectors"
assert len(failures) == 1 and failures[0] != embedding["served_by"]

with ThreadPoolExecutor(2) as pool:
    tasks = [
        pool.submit(payload, "/v1/embeddings", {"model": "embed", "input": "balanced"})
        for _ in range(2)
    ]
assert {task.result()["served_by"] for task in tasks} == {
    primary.server_port,
    replica.server_port,
}

vision = {
    "messages": [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "Describe this"},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,AAAA"},
                },
            ],
        }
    ]
}
assert wire("/v1/chat/completions", vision)[0] == 400
assert (
    payload("/v1/chat/completions", dict(vision, model="vision"))["model"] == "vision"
)
assert (
    payload("/v1/chat/completions", dict(vision, model="legacy"))["model"] == "legacy"
)
status, _, data = wire("/v1/chat/completions", dict(vision, model="chat"))
assert status == 400 and b"Choose a vision-capable model" in data, data
assert "/v1/completions" in ingress.call("/v1/models/legacy")["endpoints"]
status, h, data = wire(
    "/v1/chat/completions", {**vision, "model": "assistant", "stream": True}
)
assert (
    status == 200 and h.get_content_type() == "text/event-stream" and b"[DONE]" in data
)
vision["messages"][0]["content"][1]["image_url"]["url"] = "http://localhost/example"
assert wire("/v1/chat/completions", {**vision, "model": "assistant"})[0] == 400
completion = {"model": "chat", "prompt": "Continue this"}
text = payload("/v1/completions", completion)
assert text["model"] == "chat" and text["cache_salt"]
assert payload("/v1/completions", completion)["cache_salt"] == text["cache_salt"]
assert (
    payload("/v1/completions", completion, user="other")["cache_salt"]
    != text["cache_salt"]
)
assert payload("/v1/rerank", {"query": "q", "documents": ["d"]})["model"] == "ranking"
assert payload("/v1/classify", {"model": "rating", "text": "hi"})["path"] == "/classify"
assert (
    payload("/v1/score", {"model": "rating", "query": "q", "items": ["d"]})["model"]
    == "rating"
)
assert (
    payload(
        "/v1/decisions",
        {
            "model": "decider",
            "input": "an example",
            "questions": [
                {"id": "q", "type": "yes_no", "question": "Is it an example?"}
            ],
        },
    )["model"]
    == "decider"
)
assert payload("/generate", {"model": "diffusion", "text": "hello"})["model"] is None
assert (
    payload("/v1/images/generations", {"prompt": "A mountain"})["model"] == "pictures"
)
assert (
    wire(
        "/v1/videos", {"model": "movies", "prompt": "X", "output_path": "/unapproved"}
    )[0]
    == 400
)

status, h, data = wire("/v1/audio/speech", {"model": "speech", "input": "hello"})
assert status == 200 and h.get_content_type() == "audio/wav" and data == audio
# A song's seed, to repeat or vary a take.
song = {"model": "speech", "input": "la la", "instructions": "folk"}
assert wire("/v1/audio/speech", dict(song, seed=7))[0] == 200
for seed in (-1, 1.5, "7"):
    assert wire("/v1/audio/speech", dict(song, seed=seed))[0] == 400, seed
probe = Probe(ingress.url, appkey)
probe.transcribe("asr", probe.speech("speech", "Example.", "default"), "Example.")
assert (
    wire("/v1/audio/speech", {"input": "hello", "voice": "/private/audio.wav"})[0]
    == 400
)
form = (
    b'--mcBoundary\r\nContent-Disposition: form-data; name="file"; filename="example.wav"\r\n'
    b"Content-Type: audio/wav\r\n\r\n" + audio + b"\r\n--mcBoundary--\r\n"
)
assert (
    payload(
        "/v1/audio/transcriptions",
        form,
        content_type="multipart/form-data; boundary=mcBoundary",
    )["text"]
    == "example"
)

job = payload("/v1/videos", {"model": "movies", "prompt": "A mountain", "seconds": 4})
assert job["id"].startswith("video_") and "file_path" not in job
path = "/v1/videos/" + job["id"]
assert payload(path)["status"] == "completed"
wait(lambda: WorkerB.call(path, key=appkey)["id"] == job["id"])
assert wire(path, user="someone else")[0] == 404
other_key = ingress.admin("issue", {"name": "other-gateway", "state": False})["key"]
assert wire(path, key=other_key)[0] == 404
assert payload("/v1/videos")["data"][0]["id"] == job["id"]
assert not payload("/v1/videos", key=other_key)["data"]
status, h, data = wire(path + "/content", headers={"Range": "bytes=0-3"})
assert status == 206 and h.get_content_type() == "video/mp4" and data == video[:4]
assert payload(path, method="DELETE")["status"] == "deleted"
assert wire(path)[0] == 404

for database in ingress.root.glob("state.db*"):
    assert b"Describe this" not in database.read_bytes()
ingress.admin("aliases", {"action": "delete", "alias": "embed"})
ingress.call("/v1/models/embed", status=404)
primary.shutdown()
replica.shutdown()
