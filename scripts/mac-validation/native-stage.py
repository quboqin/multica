#!/usr/bin/env python3
"""Stage an independently approved, content-addressed native task. No launch."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import sys
import tarfile

for script in (Path(__file__).absolute(), Path(__file__).absolute().with_name("native-supervisor.py")):
    for path in (script, *script.parents):
        info = path.lstat()
        if info.st_uid != 0 or info.st_mode & 0o022 or path.is_symlink():
            raise SystemExit("STOP: installer and supervisor must be reviewed root-owned copies")

spec = importlib.util.spec_from_file_location("native", Path(__file__).with_name("native-supervisor.py"))
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


def stage(bundle, expected):
    native.need(os.geteuid() == os.getuid() == 0 and sys.platform == "darwin" and native.hex64(expected), "ADMIN")
    native.protected(Path(__file__).resolve())
    native.protected(Path(native.__file__).resolve())
    native.protected(Path("/usr/bin/python3"))
    with open(bundle, "rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
        native.need(actual == expected, "PACKAGE")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r:*") as archive:
            members = archive.getmembers()
            native.need(len(members) <= 60000 and sum(m.size for m in members) <= 1024 ** 3, "SIZE")
            names = set()
            metadata = {"plan.json", "site.json", "approval.json", "control.json", "go.tar.gz", "native-supervisor.py"}
            for item in members:
                p = Path(item.name)
                native.need(not p.is_absolute() and p.as_posix() == item.name.rstrip("/") and ".." not in p.parts and
                            item.name not in names and (item.isfile() or item.isdir()) and
                            (item.name in metadata and item.isfile() or p.parts[0] in ("source", "go")), "MEMBER")
                names.add(item.name)
            native.need(metadata <= names, "PACKAGE_FILES")
            plan = json.load(archive.extractfile("plan.json"))
            native.validate_plan(plan)
            approval = json.load(archive.extractfile("approval.json"))
            site = json.load(archive.extractfile("site.json"))
            native.need(approval == {"plan_digest": native.digest(plan), "program_digest": plan["program_digest"],
                        "site_digest": plan["site_digest"]} and native.digest(site) == plan["site_digest"], "APPROVAL")
            native.need(hashlib.sha256(archive.extractfile("native-supervisor.py").read()).hexdigest() == plan["program_digest"], "PROGRAM")
            native.PREFIX.mkdir(mode=0o755, exist_ok=True)
            native.protected(native.PREFIX, True)
            root = native.PREFIX / plan["binding"]
            root.mkdir(mode=0o711)  # Existing generations, including failures, are never overwritten.
            try:
                for item in members:
                    path = root / item.name
                    if item.isdir():
                        path.mkdir(mode=0o755, parents=True, exist_ok=True)
                    else:
                        path.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                        mode = (0o555 if item.mode & 0o111 else 0o444) if Path(item.name).parts[0] in ("source", "go") else 0o600
                        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
                        with os.fdopen(fd, "wb") as output:
                            source = archive.extractfile(item)
                            while chunk := source.read(1024 * 1024):
                                output.write(chunk)
                            output.flush()
                            os.fsync(output.fileno())
                for name in ("source", "go"):
                    for path in sorted((root / name).rglob("*"), reverse=True):
                        if path.is_dir():
                            path.chmod(0o555)
                    (root / name).chmod(0o555)
                native.need(native.source_hash(root / "source") == plan["source_tree"], "SOURCE")
                native.need(hashlib.file_digest((root / "go.tar.gz").open("rb"), "sha256").hexdigest() == native.GO_ARCHIVE, "GO_ARCHIVE")
                label = "xyz.multica.native." + plan["binding"]
                descriptor = {"Label": label, "ProgramArguments": ["/usr/bin/python3", "-I", "-B", str(root / "native-supervisor.py"), str(root)],
                              "RunAtLoad": True, "KeepAlive": False, "AbandonProcessGroup": True,
                              "WorkingDirectory": str(root), "StandardOutPath": "/dev/null", "StandardErrorPath": "/dev/null",
                              "EnvironmentVariables": {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "PYTHONDONTWRITEBYTECODE": "1"}}
                with (root / "service.plist").open("xb") as output:
                    plistlib.dump(descriptor, output)
                    output.flush()
                    os.fsync(output.fileno())
                (root / "service.plist").chmod(0o600)
                native.create_record(root / "staged.json", {"bundle_digest": expected, "binding": plan["binding"]})
                print(json.dumps({"staged": True, "binding": plan["binding"], "label": label, "launched": False}))
            except Exception:
                # Retain the failed generation for independent review. Never
                # turn an incomplete stage into a reusable task directory.
                native.create_record(root / "stage-failed.json", {"reason": "STAGING_FAILED"})
                raise


if __name__ == "__main__":
    try:
        native.need(len(sys.argv) == 3, "ARGUMENTS")
        stage(sys.argv[1], sys.argv[2])
    except Exception as failure:
        print(json.dumps({"outcome": "STOP", "reason": str(failure) if type(failure) is RuntimeError else "STAGING_UNKNOWN"}))
        sys.exit(1)
