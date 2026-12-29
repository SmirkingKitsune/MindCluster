"""Persistent Hub download controls. One background download per daemon."""

import contextlib
import fcntl
import json
import re
import shutil

import cards
import native
import provisioning

ACTIVE = {"starting", "downloading", "pausing", "cancelling"}


class Interrupted(RuntimeError):
    pass


def job_path(base, key):
    cards.check(
        isinstance(key, str) and re.fullmatch("[a-f0-9]{64}", key),
        "Invalid download ID",
    )
    return base / "hub" / (key + ".job.json")


def read(path):
    return json.loads(path.read_text())


def enqueue(base, request):
    if request["action"] == "resume-download":
        path = job_path(base, request["id"])
        cards.check(path.is_file(), "Download no longer exists")
        job = read(path)
        # A download paused by an older version moves to its per-checkpoint key.
        cards.migrate(base, [job["card"]])
        paths = cards.cache_paths(base, job["card"])
        if paths and not path.is_file():
            path = job_path(base, cards.download_key(paths))
            job = read(path)
        cards.check(
            job["state"] not in ("completed", "cancelled"),
            "Start a new download from the card",
        )
    else:
        card = cards.own(
            cards.catalog(
                base,
                {"action": "resolve", "id": request["id"], "card": request["card"]},
            )
        )
        paths = cards.cache_paths(base, card)
        cards.check(paths, "Pin all checkpoint revisions before downloading")
        (base / "hub").mkdir(exist_ok=True)
        cards.migrate(base, [card])
        key = cards.download_key(paths)
        path = job_path(base, key)
        job = {"key": key, "card": card, "total": 0}
        if path.exists():
            job.update({k: v for k, v in read(path).items() if k in ("total", "parts")})
    path.with_suffix(".control").unlink(missing_ok=True)
    job.update(state="starting", error="")
    native.write_record(path, job)
    return {"key": job["key"]}


def control(base, request):
    path = job_path(base, request["id"])
    cards.check(path.is_file(), "Download no longer exists")
    job = read(path)
    is_active = job["key"] == request.get("active") and job["state"] in ACTIVE
    action = request["action"]
    if action == "pause-download":
        cards.check(
            is_active and job["state"] in ("starting", "downloading"),
            "Download is no longer running",
        )
        command = path.with_suffix(".control")
        cards.check(not command.exists(), "Download is already stopping")
        native.write_record(command, "pause")
    elif is_active:
        native.write_record(path.with_suffix(".control"), "cancel")
    else:
        cards.check(
            job["state"] != "completed", "Remove completed weights from the cache"
        )
        cards.check(discard(base, job), "This checkpoint is in use")
        job["state"] = "cancelled"
        native.write_record(path, job)


def discard(base, job):
    """Delete the partial files of a download. False if another process holds a part."""
    for path in (cards.cache_paths(base, job["card"]) or {}).values():
        partial = path.with_suffix(".partial")
        if partial.exists():
            with path.with_suffix(".lock").open("a") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return False
                shutil.rmtree(partial)
    return True


def run(base, key, download):
    path = job_path(base, key)
    job = read(path)
    control_path = path.with_suffix(".control")
    paths = cards.cache_paths(base, job["card"])

    def check():
        native.stopped()
        if control_path.exists():
            choice = read(control_path)
            if choice in ("pause", "cancel"):
                raise Interrupted(choice)

    def prepare(cached):
        check()
        metadata = None
        missing = {k: p for k, p in paths.items() if k not in cached}
        if missing:
            # Count only the checkpoints this download fetches, not the cached ones.
            metadata = provisioning.inspect(job["card"], cached, download_only=True)
            job["total"] = sum(
                f["size"] for k in missing for f in metadata[k]["files"].values()
            )
            job["parts"] = sorted(p.name for p in missing.values())
            partials = {k: p.with_suffix(".partial") for k, p in missing.items()}
            provisioning.disk_check(
                base, provisioning.remaining_bytes(metadata, partials)
            )
        job["state"] = "downloading"
        native.write_record(path, job)
        check()
        return metadata

    try:
        download(base, job["card"], check=check, prepare=prepare)
        job["state"] = "completed"
    except Interrupted as exc:
        if str(exc) == "cancel":
            # Download exited and released its locks. Reacquire them before deleting.
            try:
                removed = discard(base, job)
            except OSError:
                removed = False
            if removed:
                job["state"] = "cancelled"
            else:
                job.update(
                    state="paused",
                    error="Could not remove partial files. Try cancelling again.",
                )
        else:
            job["state"] = "paused"
    except native.Stopped:
        job["state"] = "interrupted"
    except Exception as exc:  # noqa: BLE001 - persist a sanitized terminal state
        job.update(
            state="failed",
            error=str(exc)
            if isinstance(exc, (ValueError, RuntimeError))
            else type(exc).__name__,
        )
    finally:
        with native.shielded():
            control_path.unlink(missing_ok=True)
            native.write_record(path, job)


def listing(base, active):
    hub = base / "hub"
    cards.migrate(base)
    jobs = []
    for path in sorted(hub.glob("*.job.json")):
        job = read(path)
        key, card, state = job["key"], job["card"], job["state"]
        paths = cards.cache_paths(base, card) or {}
        if state == "completed" and not all(p.is_dir() for p in paths.values()):
            continue
        received, origin = 0, None
        # Before a download starts, or for one from an older version, count every
        # unfinished part.
        names = job.get("parts") or [p.name for p in paths.values() if not p.is_dir()]
        for name in names:
            with contextlib.suppress(FileNotFoundError, KeyError, ValueError):
                if (hub / name).is_dir():
                    received += read(hub / name / "source.json")["bytes"]
                    continue
            partial = hub / (name + ".partial")
            if state in ACTIVE:
                with contextlib.suppress(FileNotFoundError, ValueError):
                    origin = read(partial / "download.json").get("from", origin)
            for file in partial.rglob("*"):
                # A split GGUF being joined is written out again, not received.
                if file.suffix == ".joining":
                    continue
                if "weights" in file.relative_to(partial).parts:
                    with contextlib.suppress(FileNotFoundError):
                        if file.is_file():
                            received += file.stat().st_size
        if state in ACTIVE:
            if key != active:
                state = "interrupted"
            else:
                control_path = path.with_suffix(".control")
                with contextlib.suppress(FileNotFoundError):
                    choice = read(control_path)
                    if choice in ("pause", "cancel"):
                        state = "pausing" if choice == "pause" else "cancelling"
        # The machine of the cluster its files are coming from.
        source = {"from": origin} if origin and state == "downloading" else {}
        jobs.append(
            source
            | {
                "key": key,
                "card_id": card["id"],
                "name": card["name"],
                "repo": card["repo"],
                "state": state,
                "error": job["error"],
                "bytes": job["total"] if state == "completed" else received,
                "total": job["total"],
            }
        )
    disk = shutil.disk_usage(base)
    cached = 0
    for path in hub.glob("*/source.json"):
        with contextlib.suppress(FileNotFoundError):
            cached += read(path)["bytes"]
    return {
        "jobs": jobs,
        "total": disk.total,
        "free": disk.free,
        "active": active,
        "cached": cached,
    }
