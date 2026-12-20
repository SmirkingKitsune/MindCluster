"""Measure when a saved preference falls outside the model context on a QA peer."""

import json
import sqlite3
import uuid

from managed_live import ask, event, home, manage


def run():
    user = "capacity-" + uuid.uuid4().hex
    code = "ASH-" + uuid.uuid4().hex[:6].upper()
    target = manage(
        "edit",
        user=user,
        content="My preferred varnish for model bridges is product " + code + ".",
    )
    question = "What is my preferred varnish for model bridges? Reply only with the exact product code or UNKNOWN if missing."
    inserted = 0
    failed = 0
    with sqlite3.connect(
        (home / "state.db").resolve().as_uri() + "?mode=ro", uri=True
    ) as db:
        for count in (0, 40, 120, 240):
            while inserted < count:
                manage(
                    "edit",
                    user=user,
                    content=f"Spare gaskets for pump {inserted:03d} are in bin {inserted + 371:03d}. Order replacements when three remain.",
                )
                inserted += 1
            response, text = ask(user, question, store=True)
            row = db.execute(
                "SELECT data FROM responses WHERE id=?", (response["id"],)
            ).fetchone()
            background = json.loads(row[0])["background"]
            present = any(r["id"] == target["id"] for r in background)
            correct = text.strip().upper().rstrip(".") == code
            event(
                "capacity",
                distractors=count,
                selected=len(background),
                target_in_context=present,
                correct=correct,
            )
            if not correct or not present:
                failed += 1
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Assertions must be enabled")
    run()
