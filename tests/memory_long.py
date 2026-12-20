"""Exercise repeated compaction of an evolving log on the managed_live QA fixture."""

import json
import time
import uuid
from urllib.parse import urlsplit

from managed_live import ask, call, conv, event, items, local, manage, peer, synced


def run():
    user = "rolling-" + uuid.uuid4().hex
    cid = conv(user, "Inspection journal")
    anchors = {
        0: ("archive", "FALCON7839"),
        2: ("prototype", "OTTER5128"),
        4: ("shipment", "STORK9673"),
    }
    start = time.monotonic()
    previous = []
    skip = 0
    failures = 0
    for batch in range(8):
        new = []
        for i in range(4):
            n = batch * 4 + i
            line = f"Inspection {n}. All mounting bolts and seals were checked on the test rig. The shell remains undamaged and all existing identifiers still apply. Both brackets are secure and the frame is level. Pressure readings were within the operating limits throughout the test."
            if i == 0 and batch in anchors:
                kind, code = anchors[batch]
                line = f"The {kind} identifier is {code}. " + line
            new.extend(
                [
                    {"role": "user", "content": line},
                    {
                        "role": "assistant",
                        "content": f"Recorded inspection {n}. No defects.",
                    },
                ]
            )
        call(f"/v1/conversations/{cid}/items", {"items": new}, user)
        before = items(user, cid)
        assert before[: len(previous)] == previous
        question = (
            "List the archive, prototype and shipment identifiers. Return only the three identifiers."
            if batch == 7
            else "Acknowledge receipt with only OK."
        )
        r, text = ask(user, question, conversation=cid)
        previous = items(user, cid)
        assert previous[: len(before)] == before
        assert previous[len(before) + 1 :] == r["output"]
        state = manage("memory", user=user)
        summary = next(
            (s for s in state["summaries"] if s["id"] == cid),
            {"count": 0, "content": ""},
        )
        count = summary["count"]
        expected = [code for i, (_, code) in anchors.items() if i <= batch]
        retained = sum(code in summary["content"].upper() for code in expected)
        if count <= skip or retained < len(expected):
            failures += 1
        skip = count
        assert count < len(before)
        assert all(
            code not in json.dumps(before[count:]).upper()
            and code not in json.dumps(state["memories"]).upper()
            for code in expected
        )
        if batch < 7:
            assert all(code not in text.upper() for code in expected)
        event(
            "roll",
            batch=batch + 1,
            covered=count,
            total=len(previous),
            retained=retained,
            expected=len(expected),
        )
    synced()
    assert previous == items(user, cid, peer)
    recalled = sum(code in text.upper() for code in expected)
    event(
        "long_complete",
        recalled=recalled,
        failed_rounds=failures,
        wall_s=round(time.monotonic() - start, 2),
    )
    if recalled != len(expected) or failures:
        raise SystemExit(1)


if __name__ == "__main__":
    if (
        not __debug__
        or not peer
        or peer == local
        or urlsplit(peer).hostname not in ("127.0.0.1", "localhost", "::1")
    ):
        raise SystemExit("Use assertions and an MC_MEMORY_PEER loopback tunnel")
    run()
