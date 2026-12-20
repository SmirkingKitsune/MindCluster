"""Opt in with MC_LIVE_URL, MC_LIVE_KEY_FILE and MC_LIVE_MODEL."""

import json
import os
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

if not os.environ.get("MC_LIVE_URL"):
    sys.exit(77)
from openai import OpenAI

model = os.environ["MC_LIVE_MODEL"]
tenant = uuid.uuid4().hex
api = OpenAI(
    base_url=os.environ["MC_LIVE_URL"].rstrip("/") + "/v1",
    api_key=Path(os.environ["MC_LIVE_KEY_FILE"]).read_text().strip(),
    default_headers={"X-MindCluster-User": tenant},
    timeout=300,
    max_retries=0,
)
params = {"model": model, "store": False, "max_output_tokens": 512, "temperature": 0}
prefix = "Read this fixed reference carefully. " + "The planet is blue. " * 500
suffix = "" if "gpt-oss" in model.lower() else " /no_think"


def create(**kwargs):
    result = api.responses.create(**params, **kwargs)
    assert result.status == "completed" and result.store is False, result.status
    return result


def run(i, user=tenant):
    start = time.monotonic()
    ttft = None
    chunks = []
    with api.responses.stream(
        **params,
        extra_headers={"X-MindCluster-User": user},
        instructions=prefix,
        input=f"Name the color in the reference in one word. Test {i}." + suffix,
    ) as stream:
        for event in stream:
            if event.type == "response.output_text.delta" and event.delta:
                if ttft is None:
                    ttft = time.monotonic() - start
                chunks.append(event.delta)
        result = stream.get_final_response()
    assert result.status == "completed" and result.store is False
    assert result.output_text == "".join(chunks) and ttft is not None
    assert "blue" in result.output_text.lower()
    usage = result.usage
    return {
        "ttft_ms": round(ttft * 1000, 2),
        "input_tokens": usage.input_tokens,
        "tokens": usage.output_tokens,
        "cached": getattr(usage.input_tokens_details, "cached_tokens", 0) or 0,
    }


assert api.models.retrieve(model).id == model
answer = create(input="Repeat this word exactly: Blue" + suffix)
assert "blue" in answer.output_text.lower()
print(json.dumps({"generation": "passed"}), flush=True)
first, warm, isolated = run(0), run(1), run(1, tenant + "-other")
print(json.dumps({"cold": first, "warm": warm, "other_user": isolated}), flush=True)
assert warm["cached"] > warm["input_tokens"] * 0.8, "Expected long prefix reuse"
assert isolated["cached"] == 0, "Cross-user prefix cache hit"

if "gpt-oss" not in model.lower():
    schema = {
        "type": "object",
        "properties": {"color": {"type": "string", "enum": ["blue", "green"]}},
        "additionalProperties": False,
        "required": ["color"],
    }
    answer = create(
        input="Return the color blue as JSON." + suffix,
        text={
            "format": {
                "type": "json_schema",
                "name": "answer",
                "strict": True,
                "schema": schema,
            }
        },
    )
    assert json.loads(answer.output_text) == {"color": "blue"}
    print(json.dumps({"strict_json_schema": "passed"}), flush=True)
    tool = {
        "type": "function",
        "name": "get_color_code",
        "description": "Look up the numeric code of a color.",
        "parameters": schema,
        "strict": True,
    }
    question = (
        "Call get_color_code for blue and report the returned numeric code." + suffix
    )
    answer = create(
        input=question, tools=[tool], tool_choice="required", parallel_tool_calls=False
    )
    calls = [item for item in answer.output if item.type == "function_call"]
    assert len(calls) == 1 and calls[0].name == tool["name"]
    call = calls[0]
    assert call.call_id and json.loads(call.arguments) == {"color": "blue"}
    answer = create(
        tools=[tool],
        tool_choice="none",
        input=[
            {"role": "user", "content": question},
            call.model_dump(exclude_none=True),
            {"type": "function_call_output", "call_id": call.call_id, "output": "7319"},
        ],
    )
    assert "7319" in answer.output_text
    print(json.dumps({"function_call_and_result": "passed"}), flush=True)

start = time.monotonic()
with ThreadPoolExecutor(max_workers=4) as pool:
    samples = list(pool.map(run, range(2, 18)))
elapsed = time.monotonic() - start
print(
    json.dumps(
        {
            "requests": len(samples),
            "concurrency": 4,
            "output_tokens_per_second": round(
                sum(s["tokens"] for s in samples) / elapsed, 2
            ),
            "cache_hit_rate": sum(s["cached"] > 0 for s in samples) / len(samples),
            "cached_fraction": sum(s["cached"] for s in samples)
            / sum(s["input_tokens"] for s in samples),
        }
    )
)
