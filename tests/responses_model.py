"""A Responses request may leave out the model when only one model can serve it, and
an error names a missing field."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading

from common import *


class Worker(BaseHTTPRequestHandler):
    """An external worker that answers health checks and Responses requests."""

    def do_GET(self):
        self.reply({})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        text = {"type": "output_text", "text": "From " + body["model"]}
        text["annotations"] = []
        message = {"id": "msg_1", "type": "message", "status": "completed"}
        message |= {"role": "assistant", "content": [text]}
        reply = {"id": "resp_1", "object": "response", "model": body["model"]}
        reply |= {"status": "completed", "output": [message], "error": None}
        reply |= {"usage": {"input_tokens": 1, "output_tokens": 2, "total_tokens": 3}}
        self.reply(reply)

    def reply(self, value):
        data = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), Worker)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}"


def ask(node, status=200, **fields):
    return node.call("/v1/responses", {"input": "hi", **fields}, status=status)


def ready(node, alias):
    peer = node.admin("status")["peers"][node.id]
    return peer["workers"][alias]["state"] == "ready"


# With one ready model, the simulated test-model, a request may leave it out.
solo = Node()
assert ask(solo)["model"] == "test-model"
assert ask(solo, model="")["model"] == "test-model"
chat = solo.call("/v1/conversations", {})["id"]
answer = ask(solo, conversation=chat)
assert answer["model"] == "test-model" and answer["status"] == "completed"
assert ask(solo, 400, model=5)["error"]["message"] == "model must be a string"

# A missing field is named.
missing = solo.call("/v1/responses", {"model": "test-model"}, status=400)["error"]
assert missing["code"] == "missing_required_parameter", missing
assert missing["message"] == "Missing required parameter: input", missing
assert missing["param"] == "input", missing

# No ready model serves Responses.
vectors = {"id": "vectors", "family": "embedding", "url": url, "chat_capable": False}
empty = Node(fake=False, extract=False, workers=[vectors])
wait(lambda: ready(empty, "vectors"))
refused = ask(empty, 404)["error"]
assert refused["message"] == "No ready model supports this endpoint", refused

# Two do: the simulated model, and a chat model without JSON-schema output.
plain = {"id": "chat", "family": "llm", "url": url, "chat_capable": True}
pair = Node(extract=False, workers=[plain | {"schema": False}])
wait(lambda: ready(pair, "chat"))
ambiguous = ask(pair, 400)["error"]["message"]
assert ambiguous == "Specify a model when multiple models support this endpoint"
named = ask(pair, model="chat")
assert named["model"] == "chat" and "From chat" in json.dumps(named)
# Only the simulated model can produce JSON-schema output, so it takes such a request.
shape = {"type": "json_schema", "name": "reply", "schema": {"type": "object"}}
assert ask(pair, text={"format": shape})["model"] == "test-model"

server.shutdown()
print("Responses requests may leave out a sole model")
