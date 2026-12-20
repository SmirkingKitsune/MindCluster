"""Live managed memory acceptance checks for two dedicated, paired QA daemons."""

import argparse
import json
import os
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from urllib.parse import urlsplit

home = Path(os.environ["MINDCLUSTER_HOME"])
local = (home / "endpoint").read_text().strip()
peer = os.getenv("MC_MEMORY_PEER")
model = os.getenv("MC_MEMORY_MODEL", "gpt-oss")
app = (home / "app.key").read_text().strip()
admin = (home / "admin.key").read_text().strip()


def call(path, body=None, user="", *, url=local, key=app, method=None, expect=200):
    req = urllib.request.Request(
        url + path,
        None if body is None else json.dumps(body).encode(),
        method=method,
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + key,
            "X-MindCluster-User": user,
        },
    )
    try:
        response = urllib.request.urlopen(req, timeout=155)
    except urllib.error.HTTPError as err:
        response = err
    with response:
        if response.status != expect:
            raise RuntimeError(f"{path}: HTTP {response.status} (expected {expect})")
        return json.load(response)


def manage(action, **args):
    return call("/admin/" + action, args, key=admin)


def conv(user, label="QA"):
    return call("/v1/conversations", {"metadata": {"label": label}}, user)["id"]


def ask(user, text, *, url=local, key=app, **options):
    r = call(
        "/v1/responses",
        {
            "model": model,
            "input": text,
            "temperature": 0,
            "max_output_tokens": 384,
            "reasoning": {"effort": "low"},
            **options,
        },
        user,
        url=url,
        key=key,
    )
    assert r["status"] == "completed", r["status"]
    return r, "".join(
        p.get("text", "")
        for i in r["output"]
        if i.get("type") == "message"
        for p in i["content"]
    )


def wait(check, seconds=75):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.4)
    raise TimeoutError("condition did not converge")


def idle():
    wait(lambda: manage("status")["extraction_backlog"] == 0)


def items(user, cid, url=local):
    page = call(
        "/v1/conversations/" + cid + "/items?order=asc&limit=100", user=user, url=url
    )
    assert not page["has_more"]
    return page["data"]


def inputs(user, rid, url=local):
    page = call(
        "/v1/responses/" + rid + "/input_items?order=asc&limit=100", user=user, url=url
    )
    assert not page["has_more"]
    return page["data"]


def event(name, **evidence):
    print(json.dumps({"check": name, **evidence}), flush=True)


def synced():
    def done():
        ps = manage("status")["peers"]
        return len(ps) == 2 and all(
            p["online"] and not p["pending"] and not p["behind"] for p in ps.values()
        )

    wait(done)
    time.sleep(0.6)
    wait(done)


def compact(user):
    cid = conv(user, "Rolling summary")
    counts = []
    anchor = "FALCON7839"
    for batch in range(2):
        pairs = []
        for i in range(5):
            n = batch * 5 + i
            text = (
                ("The project archive code is " + anchor + ". " if n == 0 else "")
                + f"Log {n}: we inspected the prototype. The mounting bolts and the outer shell were checked. There are no changes to the archive code."
            )
            pairs.extend(
                [
                    {"role": "user", "content": text},
                    {
                        "role": "assistant",
                        "content": f"Inspection {n} recorded. No defects.",
                    },
                ]
            )
        call(f"/v1/conversations/{cid}/items", {"items": pairs}, user)
        before = items(user, cid)
        r, t = ask(
            user,
            "Acknowledge receipt of the inspection logs with just OK."
            if batch == 0
            else "What is the project archive code? Reply only with the code.",
            conversation=cid,
        )
        if batch == 0:
            assert anchor not in t.upper()
        else:
            assert anchor in t.upper()
        assert inputs(user, r["id"])[:-1] == before
        assert items(user, cid)[: len(before)] == before
        idle()
        memory = manage("memory", user=user)
        summary = next(s for s in memory["summaries"] if s["id"] == cid)
        assert anchor in summary["content"].upper()
        assert all(anchor not in m["content"].upper() for m in memory["memories"])
        counts.append(summary["count"])
        assert counts[-1] < len(before)
        assert anchor not in json.dumps(before[counts[-1] :]).upper()
        if batch == 0:
            assert counts[0] > 0
        else:
            assert counts[1] > counts[0]
    originals = items(user, cid)
    synced()
    call(
        f"/v1/conversations/{cid}/items/" + originals[0]["id"],
        user=user,
        url=peer,
        method="DELETE",
    )
    wait(lambda: items(user, cid) == originals[1:])
    assert not manage("memory", user=user)["summaries"]
    assert inputs(user, r["id"])[:-1] == before
    event(
        "rolling_summary",
        covered=counts,
        original_items=len(originals),
        remote_invalidation=True,
        conversation=cid,
    )
    return cid


def branches(user):
    root, _ = ask(
        user,
        "The shared starting point for this puzzle is ORBIT13. Reply OK.",
        store=True,
    )
    a, _ = ask(
        user, "This path is named INDIGO72. Reply OK.", previous_response_id=root["id"]
    )
    b, t = ask(
        user,
        "Our current path is named COPPER95. Return the starting point and the current path only.",
        previous_response_id=root["id"],
    )
    assert (
        "ORBIT13" in t.upper()
        and "COPPER95" in t.upper()
        and "INDIGO72" not in t.upper()
    )
    for child, own, other in [(a, "INDIGO72", "COPPER95"), (b, "COPPER95", "INDIGO72")]:
        history = inputs(user, child["id"])
        assert child["previous_response_id"] == root["id"]
        assert history[1:-1] == root["output"]
        raw = json.dumps(history)
        assert own in raw and other not in raw
    leaf, t = ask(
        user, "Return only the name of this path.", previous_response_id=a["id"]
    )
    assert "INDIGO72" in t.upper() and "COPPER95" not in t.upper()
    assert "COPPER95" not in json.dumps(inputs(user, leaf["id"]))
    idle()
    event("branching", children=2, depth=2, root=root["id"])


def partition(user):
    from concurrent.futures import ThreadPoolExecutor

    marker = Path(os.environ["MC_TEST_PARTITION_MARKER"])
    assert peer and peer != local and not marker.exists()
    cid = conv(user, "Partition")
    ask(
        user, "The two teams will file their results here. Say ready.", conversation=cid
    )
    idle()
    synced()
    before = items(user, cid)
    assert items(user, cid, peer) == before
    old = manage(
        "edit", user=user, content="Temporary test note to discard", conversation=cid
    )
    synced()
    marker.touch(exist_ok=False)
    try:
        wait(lambda: sum(p["online"] for p in manage("status")["peers"].values()) == 1)
        time.sleep(1)
        manage("forget", id=old["id"], user=user)

        def write(url, code):
            return ask(
                user,
                "Record this chat-only test result: "
                + code
                + ". Reply only with this result.",
                conversation=cid,
                url=url,
            )

        with ThreadPoolExecutor() as pool:
            left = pool.submit(write, local, "AZURE925")
            right = pool.submit(write, peer, "MANGO643")
            (a, ta), (b, tb) = left.result(), right.result()
        assert "AZURE925" in ta.upper() and "MANGO643" in tb.upper()
        one = items(user, cid)
        two = items(user, cid, peer)
        assert one != two and one[: len(before)] == two[: len(before)] == before
        assert "AZURE925" not in json.dumps(two) and "MANGO643" not in json.dumps(one)
        first = inputs(user, a["id"])
        second = inputs(user, b["id"], peer)
        assert first[:-1] == second[:-1] == before
        call("/v1/responses/" + a["id"], user=user, url=peer, expect=404)
        call("/v1/responses/" + b["id"], user=user, expect=404)
    finally:
        marker.unlink(missing_ok=True)
    idle()
    synced()
    wait(lambda: items(user, cid) == items(user, cid, peer))
    merged = items(user, cid)
    x, y = one[len(before) :], two[len(before) :]
    assert merged == before + x + y or merged == before + y + x
    assert inputs(user, a["id"], peer) == first and inputs(user, b["id"]) == second
    assert all(m["id"] != old["id"] for m in manage("memory", user=user)["memories"])
    _, t = ask(
        user,
        "What were the two test results? Reply with both codes.",
        url=peer,
        conversation=cid,
    )
    assert "AZURE925" in t.upper() and "MANGO643" in t.upper()
    event(
        "partition_reconciliation",
        conversation=cid,
        original=len(before),
        merged=len(merged),
        both_recalled=True,
    )


def recall(user):
    cid = conv(user, "Woodworking")
    r, _ = ask(
        user,
        "I always prefer my woodworking measurements in millimeters. Please remember this across chats. For this chat only our bench is called PINE-426. Acknowledge briefly.",
        conversation=cid,
    )
    idle()
    synced()
    memory = manage("memory", user=user)
    assert memory["extraction"] == {"pending": 0, "retrying": 0}
    entries = memory["memories"]
    assert entries and all(
        m["source"] == r["id"] and m["source_conversation"] == cid for m in entries
    )
    assert any(
        "millimet" in m["content"].lower() and not m["conversation"] for m in entries
    )
    assert any("PINE-426" in m["content"] and m["conversation"] == cid for m in entries)
    assert all(
        "PINE-426" not in m["content"] or m["conversation"] == cid for m in entries
    )
    target = conv(user, "Another chat")
    synced()
    _, t = ask(
        user,
        "What units do I prefer for woodworking? Do you know the name of the bench? Use only the available records.",
        conversation=target,
        url=peer,
    )
    assert "millimet" in t.lower() and "PINE-426" not in t.upper()
    event(
        "extraction_recall",
        records=len(entries),
        provenance=True,
        remote_recall=True,
        note_isolated=True,
    )


def fork(user):
    cid = conv(user, "Parent")
    r, _ = ask(user, "The first stop is MADRID. Answer OK.", conversation=cid)
    prefix = items(user, cid)
    through = r["output"][-1]["id"]
    ask(user, "Next stop is LISBON. Answer OK.", conversation=cid)
    parent = items(user, cid)
    child = manage("branch", user=user, id=cid, through=through, label="Child")
    assert child["metadata"]["branched_from"] == cid
    synced()
    copy = items(user, child["id"], peer)

    def content(rows):
        return [{k: v for k, v in x.items() if k != "id"} for x in rows]

    assert content(copy) == content(prefix)
    assert {x["id"] for x in copy}.isdisjoint(x["id"] for x in parent)
    _, t = ask(
        user,
        "Our next stop is PARIS. Return the list of stops so far.",
        conversation=child["id"],
    )
    assert (
        all(x in t.upper() for x in ["MADRID", "PARIS"]) and "LISBON" not in t.upper()
    )
    idle()
    synced()
    assert items(user, cid, peer) == parent
    event("saved_branch", copied_items=len(copy), parent_unchanged=True)


# Synthetic sentinel for the dedicated QA fixtures only. Run scan separately on peer two.
CANARY = "MCPRIVATE1FAD6499CBFA42A9"


def scan(user):
    files = (
        list(home.glob("state.db*"))
        + [home / f for f in ("workers.json", "performance.json")]
        + [home / "models" / model / "server.log", home.parent / "daemon.log"]
    )
    assert (home / "state.db").is_file()
    for f in files:
        assert f.is_file(), f
        assert CANARY.encode() not in f.read_bytes(), f
    event("storage_scan", files=len(files), canary_absent=True)


def privacy(user):
    secret = "ORCHID" + uuid.uuid4().hex[:8]
    manage("edit", user=user, content="My preferred project label is " + secret)
    question = "What is my preferred project label? Return only the exact label or UNKNOWN if it isn't in your records."
    control, t = ask(user, question, store=True)
    assert secret.lower() in t.lower()
    other = manage("issue", name="QA isolated")
    try:
        for who, key in [(user + "-other", app), (user, other["key"])]:
            call("/v1/responses/" + control["id"], user=who, key=key, expect=404)
            _, answer = ask(who, question, store=True, key=key)
            assert secret.lower() not in answer.lower() and "UNKNOWN" in answer.upper()
    finally:
        manage("revoke", id=other["id"])
    idle()
    synced()
    before = manage("status")["versions"]
    previous = manage("memory", user=user)
    for url, opts in [(local, {}), (peer, {"store": False})]:
        r, t = ask(
            user, question + " Request tracking code " + CANARY + ".", url=url, **opts
        )
        assert (
            r["store"] is False
            and secret.lower() not in t.lower()
            and "UNKNOWN" in t.upper()
        )
        for node in (local, peer):
            call("/v1/responses/" + r["id"], user=user, url=node, expect=404)
    synced()
    assert manage("status")["versions"] == before
    assert manage("memory", user=user) == previous
    assert manage("status")["extraction_backlog"] == 0
    event(
        "privacy",
        stateless_requests=2,
        isolated_users=True,
        isolated_apps=True,
        version_changes=0,
    )
    scan(user)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Assertions must be enabled")
    checks = {
        "privacy": privacy,
        "recall": recall,
        "compact": compact,
        "branches": branches,
        "fork": fork,
        "partition": partition,
        "scan": scan,
    }
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checks", choices=checks, nargs="+")
    requested = parser.parse_args().checks
    if set(requested) & {"privacy", "partition", "fork", "recall", "compact"} and (
        not peer
        or peer == local
        or urlsplit(peer).hostname not in ("127.0.0.1", "localhost", "::1")
    ):
        parser.error(
            "Set MC_MEMORY_PEER to a dedicated loopback tunnel to the second peer"
        )
    if "partition" in requested and "MC_TEST_PARTITION_MARKER" not in os.environ:
        parser.error("Set MC_TEST_PARTITION_MARKER to the QA relay marker")
    for name in requested:
        checks[name]("qa-" + uuid.uuid4().hex)
