"""A forgotten or edited memory can be learned again from a later statement, but not
from anything said before the change. A fact stated again becomes the newest."""

import hashlib
import sqlite3

from common import *

# The simulated model extracts the user's message as the memory. The delay leaves time
# to change a memory while an earlier statement is still being extracted.
n = Node(fake_delay_ms=600)


def memories():
    return n.admin("memory", {"user": "u"})["memories"]


def contents():
    return [m["content"] for m in memories()]


def find(content):
    return next(m for m in memories() if m["content"] == content)


def settled():
    return n.admin("memory", {"user": "u"})["extraction"]["pending"] == 0


def chat():
    return n.call("/v1/conversations", {})["id"]


def say(text, conversation):
    answer = n.respond(text, conversation=conversation)
    wait(settled)
    return answer


first, second = chat(), chat()
say("I like tea", first)
assert contents() == ["I like tea"]
n.admin("forget", {"user": "u", "id": find("I like tea")["id"]})
assert contents() == []

# Said again in a later chat, a forgotten fact is learned again.
again = say("I like tea", second)
assert contents() == ["I like tea"]
assert find("I like tea")["source"] == again["id"]

# A fact stated again moves to the front instead of staying behind a newer one.
say("I like coffee", second)
tea = find("I like tea")
latest = say("I like tea", first)
assert contents() == ["I like coffee", "I like tea"], contents()
restated = find("I like tea")
assert restated["id"] == tea["id"] and restated["source"] == latest["id"]
assert restated["source_stamp"] > find("I like coffee")["source_stamp"]

# A statement made before a forget can't bring the fact back, even if its extraction
# ends after the forget.
n.respond("I like tea", conversation=chat())
assert not settled()
n.admin("forget", {"user": "u", "id": restated["id"]})
wait(settled)
assert contents() == ["I like coffee"], contents()

# Nor can one made before an edit restore the old wording.
coffee = find("I like coffee")
n.respond("I like coffee", conversation=chat())
assert not settled()
n.admin("edit", {"user": "u", "id": coffee["id"], "content": "I like espresso"})
wait(settled)
assert contents() == ["I like espresso"], contents()

# Earlier versions named memories by their wording. Their forgets still block
# statements made before this version started, and only those.
user = hashlib.sha256(b"u").hexdigest()
tenant = hashlib.sha256(n.key.encode()).hexdigest() + ":" + user
legacy = "mem_" + hashlib.sha256(b"|I like jam").hexdigest()[:32]


def restart(since):
    n.stop()
    db = sqlite3.connect(n.root / "state.db")
    tombstone = "INSERT OR IGNORE INTO tombstones VALUES('memories',?,?)"
    db.execute(tombstone, (tenant, legacy))
    db.execute("UPDATE meta SET value=? WHERE key='memory_relearn_since'", (since,))
    db.commit()
    db.close()
    n.start()


restart("9" * 16)
say("I like jam", chat())
assert "I like jam" not in contents()
restart("0")
say("I like jam", chat())
assert "I like jam" in contents()

print("Forgotten memories can be learned again from later statements")
