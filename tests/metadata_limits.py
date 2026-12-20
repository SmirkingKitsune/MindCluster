"""Metadata on conversations and responses keeps to OpenAI's limits: at most 16 string
pairs, keys of up to 64 characters and values of up to 512."""

from common import *

n = Node()
largest = {f"key{i:02}": "ü" * 512 for i in range(15)} | {"é" * 64: "v"}
shape = "metadata must be an object of strings"
values = "metadata values must be strings of at most 512 characters"
wrong = [
    ([], shape),
    ("label", shape),
    ({f"k{i}": "v" for i in range(17)}, "metadata can have at most 16 keys"),
    ({"k" * 65: "v"}, "metadata keys can have at most 64 characters"),
    ({"label": "x" * 513}, values),
    ({"label": "x" * 1_000_000}, values),
    ({"count": 3}, values),
    ({"nested": {"a": "b"}}, values),
]


def refused(path, body):
    error = n.call(path, body, status=400)["error"]
    assert error["param"] == "metadata", error
    return error["message"]


# Creating a conversation.
assert n.call("/v1/conversations", {"metadata": largest})["metadata"] == largest
for metadata, message in wrong:
    assert refused("/v1/conversations", {"metadata": metadata}) == message, metadata
assert n.call("/v1/conversations", {"metadata": None})["metadata"] == {}

# Updating one. A refused update leaves the metadata as it was.
cid = n.call("/v1/conversations", {"metadata": {"label": "QA"}})["id"]
path = "/v1/conversations/" + cid
for metadata, message in wrong:
    assert refused(path, {"metadata": metadata}) == message, metadata
assert n.call(path)["metadata"] == {"label": "QA"}
assert n.call(path, {"metadata": largest})["metadata"] == largest
assert n.call(path)["metadata"] == largest
missing = n.call(path, {}, status=400)["error"]
assert missing["param"] == "metadata", missing

# A response stores its metadata too.
body = {"input": "hi", "model": "test-model", "store": True}
for metadata, message in wrong:
    assert refused("/v1/responses", body | {"metadata": metadata}) == message
answer = n.call("/v1/responses", body | {"metadata": {"ticket": "T-1"}})
assert answer["metadata"] == {"ticket": "T-1"}
assert n.call("/v1/responses/" + answer["id"])["metadata"] == {"ticket": "T-1"}

print("Metadata keeps to its limits")
