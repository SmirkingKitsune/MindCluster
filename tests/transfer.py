from common import *
import hashlib

a, b = Node(), Node()
b.admin("pair", a.admin("invite"))
source = a.root / "models" / "demo"
(source / "weights").mkdir(parents=True)
content = b"test\x00" * 200000
(source / "weights" / "one.bin").write_bytes(content)
file = {"size": len(content), "sha256": hashlib.sha256(content).hexdigest()}
(source / "manifest.json").write_text(json.dumps({"files": {"one.bin": file}}))
dest = b.root / "imports" / "demo" / "weights" / "one.bin"
dest.parent.mkdir(parents=True)
dest.write_bytes(content[:123])
assert b.admin("transfer", {"node": a.id, "id": "demo"})["verified"]
assert dest.read_bytes() == content
dest.write_bytes(b"X" * len(content))
b.admin("transfer", {"node": a.id, "id": "demo"}, status=503)
