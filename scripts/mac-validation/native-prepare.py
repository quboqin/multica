#!/usr/bin/env python3
"""Custodian-only binding of an approved immutable template to one real Lease."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tarfile
import time

spec = importlib.util.spec_from_file_location("n", Path(__file__).with_name("native-supervisor.py"))
n = importlib.util.module_from_spec(spec)
spec.loader.exec_module(n)


def wait_ready(credentials):
    client = n.protected(Path(__file__).with_name("native-client.py"))
    until = time.monotonic()+5
    while time.monotonic() < until:
        try:
            for path in credentials:
                reply = subprocess.run(["/usr/bin/python3", "-I", "-B", str(client), str(path)],
                                       input='{"operation":"fault","args":{}}', capture_output=True, text=True, check=True, timeout=1)
                n.need(json.loads(reply.stdout) is None, "FENCED")
            return
        except (OSError, subprocess.SubprocessError):
            time.sleep(0.02)
    raise RuntimeError("HELPER_NOT_READY")


def prepare(config, token):
    n.need(os.geteuid() == 0 and sys.platform == "darwin", "ADMIN")
    approved = config["candidate"]
    n.need(all(token[k] == approved[k] for k in ("tested_sha", "tree", "command_id", "input_digest")), "APPROVAL")
    binding = hashlib.sha256(json.dumps(token, separators=(",", ":")).encode()).hexdigest()
    archive_path = n.protected(config["template"])
    immutable = archive_path.read_bytes()
    n.need(hashlib.sha256(immutable).hexdigest() == config["template_digest"], "TEMPLATE")
    with tarfile.open(fileobj=io.BytesIO(immutable), mode="r:*") as archive:
        contents = {}
        for item in archive.getmembers():
            n.need(item.isfile() or item.isdir(), "MEMBER")
            contents[item.name] = (item, archive.extractfile(item).read() if item.isfile() else b"")
    plan = json.loads(contents["plan.json"][1])
    plan.update(token=token, binding=binding)
    n.validate_plan(plan, approved)
    n.need(plan["uid"] != config["manager_uid"] and plan["gid"] != config["manager_gid"], "SEPARATE_CONTROL_IDENTITY")
    approval = json.loads(contents["approval.json"][1])
    approval.update(plan_digest=n.digest(plan), candidate=approved)
    runtime = json.loads(contents["runtime.json"][1])
    root = n.PREFIX / binding
    access = {}
    for role in ("manager", "observer"):
        access[role] = {"uid": config["manager_uid"], "gid": config["manager_gid"], "deployment": config["deployment"], "key": secrets.token_hex(32)}
    access["custodian"] = {"uid": 0, "gid": 0, "deployment": config["deployment"], "key": secrets.token_hex(32)}
    proof = runtime["isolation"]
    proof.update(binding=binding, supervisor=n.digest([binding, "supervisor", plan["program_digest"]]),
                 observer=n.digest([binding, "observer", runtime["helper_digest"]]))
    updates = {"plan.json": plan, "approval.json": approval, "runtime.json": runtime, "access.json": access,
               "control.json": {"binding": binding, "heartbeat": n.stamp(token["issued_at"]), "stop": None}}
    for name, record in updates.items():
        old = contents[name][0] if name in contents else tarfile.TarInfo(name)
        data = json.dumps(record, separators=(",", ":")).encode()
        old.size = len(data)
        contents[name] = (old, data)
    bundle = io.BytesIO()
    with tarfile.open(fileobj=bundle, mode="w") as target:
        for item, data in contents.values():
            target.addfile(item, io.BytesIO(data) if item.isfile() else None)
    data = bundle.getvalue()
    staging = n.protected(config["staging"], True) / (binding+".tar")
    fd = os.open(staging, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())
    # Both scripts and the template are already pinned by the signed deployment.
    stage_file = n.protected(Path(__file__).with_name("native-stage.py"))
    subprocess.run(["/usr/bin/python3", "-I", "-B", str(stage_file), str(staging), hashlib.sha256(data).hexdigest()],
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=25)
    credential_files = {}
    for role, suffix in (("manager", "m"), ("observer", "o"), ("custodian", "m")):
        value = {**access[role], "role": role, "binding": binding,
                 "socket": "/private/var/run/mc-"+binding+"-"+suffix+".sock", "retirement": str(root / "retirement.json")}
        dest = root / (role+"-client.json")
        n.create_record(dest, value)
        if role != "custodian":
            os.chown(dest, 0, config["manager_gid"])
            os.chmod(dest, 0o640)
        credential_files[role] = str(dest)
    secondary = root / "custodian-observer-client.json"
    n.create_record(secondary, {**access["custodian"], "role": "custodian", "binding": binding,
                    "socket": "/private/var/run/mc-"+binding+"-o.sock", "retirement": str(root / "retirement.json")})
    subprocess.run(["/bin/launchctl", "bootstrap", "system", str(root / "service.plist")],
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=10)
    wait_ready([credential_files["custodian"], secondary])
    return {"token": token, "isolation": proof,
            "resources": {"kind": "native-v1", **{k: n.digest([binding, k]) for k in ("permit", "workspace", "service")}},
            "approved": approved, "primary": credential_files["manager"], "observer": credential_files["observer"],
            "control": credential_files["custodian"]}


if __name__ == "__main__":
    try:
        cfg = n.read_json(n.protected(sys.argv[1]))
        token = json.loads(sys.stdin.buffer.read(16385))
        print(json.dumps(prepare(cfg, token), separators=(",", ":")))
    except Exception:
        print("PREPARATION_DENIED", file=sys.stderr)
        sys.exit(1)
