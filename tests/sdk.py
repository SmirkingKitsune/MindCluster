from common import *

try:
    from openai import OpenAI
except ImportError:
    sys.exit(77)
n = Node()
api = OpenAI(
    base_url=n.url + "/v1",
    api_key=n.key,
    default_headers={"X-MindCluster-User": "sdk"},
    max_retries=0,
)
assert api.models.list().data[0].id == "test-model"
with api.responses.stream(model="test-model", input="hello") as stream:
    text = "".join(e.delta for e in stream if e.type == "response.output_text.delta")
    assert stream.get_final_response().output_text == text == "Test response: hello"
c = api.conversations.create()
a = api.responses.create(
    model="test-model",
    input="time",
    conversation=c.id,
    tools=[
        {
            "type": "function",
            "name": "clock",
            "parameters": {"type": "object", "properties": {}},
        }
    ],
)
assert a.output[0].type == "function_call"
b = api.responses.create(
    model="test-model",
    previous_response_id=a.id,
    input=[
        {
            "type": "function_call_output",
            "call_id": a.output[0].call_id,
            "output": "noon",
        }
    ],
)
assert "noon" in b.output_text
assert api.responses.retrieve(b.id).id == b.id
assert len(api.conversations.items.list(c.id).data) == 2
api.responses.delete(b.id)
try:
    api.responses.retrieve(b.id)
except Exception as exc:
    assert exc.status_code == 404
else:
    raise AssertionError("Deleted response still available")
assert api.conversations.delete(c.id).deleted
