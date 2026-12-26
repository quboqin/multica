#!/usr/bin/env python3
"""Pinned synchronous client for a single task's privileged Unix endpoint."""
import ctypes
from contextlib import contextmanager
import fcntl
import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import socket
import stat
import sys
import ssl
import urllib.request
import time


def protected(path, directory=False):
    p = Path(path)
    if not p.is_absolute() or str(p.resolve()) != str(p):
        raise RuntimeError("PATH")
    for item in (p, *p.parents):
        info = item.lstat()
        if info.st_uid != 0 or info.st_mode & 0o022 or item.is_symlink():
            raise RuntimeError("OWNERSHIP")
    if directory and not p.is_dir():
        raise RuntimeError("TYPE")
    return p


def peer(connection):
    if sys.platform != "darwin":
        raise RuntimeError("DARWIN")
    lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    uid, gid = ctypes.c_uint(), ctypes.c_uint()
    lib.getpeereid.argtypes = [ctypes.c_int, ctypes.POINTER(ctypes.c_uint), ctypes.POINTER(ctypes.c_uint)]
    if lib.getpeereid(connection.fileno(), ctypes.byref(uid), ctypes.byref(gid)) != 0:
        raise RuntimeError("PEER")
    return uid.value, gid.value


def read_frame(connection):
    data = bytearray()
    while len(data) <= 65536:
        chunk = connection.recv(1)
        if chunk == b"\n":
            return json.loads(data)
        if not chunk:
            raise RuntimeError("DISCONNECTED")
        data.extend(chunk)
    raise RuntimeError("SIZE")


def exchange(config, request):
    if os.getuid() != config["uid"] or os.getgid() != config["gid"]:
        raise RuntimeError("IDENTITY")
    request.update(role=config["role"], deployment=config["deployment"], binding=config["binding"])
    address = str(Path(config["socket"]))
    protected(Path(address).parent, True)
    info = Path(address).lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != 0 or info.st_gid != config["gid"] or stat.S_IMODE(info.st_mode) != 0o660:
        raise RuntimeError("SOCKET")
    key = bytes.fromhex(config["key"])
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(125)
        client.connect(address)
        if peer(client)[0] != 0:
            raise RuntimeError("SERVER")
        challenge = read_frame(client)["challenge"]
        if len(challenge) != 64 or any(c not in "0123456789abcdef" for c in challenge):
            raise RuntimeError("CHALLENGE")
        request["challenge"] = challenge
        body = json.dumps(request, separators=(",", ":"))
        signature = hmac.new(key, ("request\n" + body).encode(), hashlib.sha256).hexdigest()
        client.sendall((json.dumps({"body": body, "mac": signature}) + "\n").encode())
        response = read_frame(client)
        expected = hmac.new(key, ("response\n" + response["body"]).encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, response["mac"]):
            raise RuntimeError("SIGNATURE")
        value = json.loads(response["body"])
        if value["challenge"] != challenge or value["binding"] != config["binding"] or not value["ok"]:
            raise RuntimeError("DENIED")
        return value["value"]


@contextmanager
def retirement_record(root, binding):
    fd = os.open(protected(root / "retirement.lock"), os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        def read():
            if (root / "recovery-failed.json").exists():
                raise RuntimeError("RECOVERY_FROZEN")
            record = json.loads(protected(root / "retirement.json").read_bytes())
            claim = json.loads(protected(root / "retiring.json").read_bytes())
            info = (root / "retirement.json").stat()
            checksum = hashlib.sha256(json.dumps(record, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            if (record["binding"] != binding or claim["binding"] != binding or claim["phase"] != "complete" or
                claim["record_digest"] != checksum or any(claim["worker"][k] != record["retirer"][k]
                    for k in ("pid", "token", "uid", "ruid", "svuid", "path")) or
                claim["stop"]["at"] != record["revoked_at"] or claim["stop"]["cause"] != record["cause"] or
                stat.S_IMODE(info.st_mode) != 0o640):
                raise RuntimeError("RETIREMENT_INCOMPLETE")
            if (root / "recovery-failed.json").exists():
                raise RuntimeError("RECOVERY_FROZEN")
            return record
        record = read()
        yield record
        if record != read():
            raise RuntimeError("RETIREMENT_CHANGED")
    finally:
        os.close(fd)


def retired(config, request):
    root = protected(Path(config["retirement"]).parent, True)
    with retirement_record(root, config["binding"]) as record:
        return retired_value(root, config, request, dict(record))


def retired_value(root, config, request, record):
    operation = request["operation"]
    if operation in ("retirement", "revoke"):
        if os.geteuid() != 0:
            raise RuntimeError("INDEPENDENT_ROOT_READER")
        script = protected(Path(__file__).with_name("native-supervisor.py"))
        spec = importlib.util.spec_from_file_location("native", script)
        n = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(n)
        if operation == "revoke":
            stop = request["args"]["stop"]
            token = n.read_json(root / "plan.json")["token"]
            n.need(stop["binding"] == config["binding"] and type(stop["at"]) is int and
                   n.stamp(token["issued_at"]) <= stop["at"] <= int(time.time()*1000), "FENCE")
            n.need(stop["cause"] in ("PASS", "TEST", "PREPARATION", "ISOLATION", "CLEANUP", "MISSING", "TIMEOUT", "CANCELLED",
                                    "SUPERVISOR", "WITHDRAWN", "WITNESS", "AUTHORITY_UNAVAILABLE"), "CAUSE")
            cause = "WITHDRAWN" if stop["cause"] in ("PASS", "TEST", "PREPARATION", "ISOLATION", "CLEANUP") else stop["cause"]
            n.fence(root, {"binding": config["binding"]}, cause, stop["at"], time.monotonic()-max(0,(time.time()*1000-stop["at"])/1000))
        stop = n.read_json(root / "stop.json")
        if operation == "revoke":
            return {k: stop[k] for k in ("binding", "cause", "at")}
        kernel = n.Darwin()
        previous = record.pop("retirer")
        current = kernel.read(previous["pid"])
        n.need(current is None or current["token"] != previous["token"], "RETIRER_ALIVE")
        plan = n.read_json(root / "plan.json")
        session = n.read_json(root / "session.json") if (root / "session.json").exists() else {"sid": -1}
        owned, unknown, unchanged = n.partition(kernel.scan(plan["uid"]), plan["baseline"], plan["uid"], session["sid"])
        n.need(not owned and not unknown and unchanged, "RETIREMENT_RESIDUE")
        record.update(revoked_at=stop["at"], cause=stop["cause"], verified_at=int(time.time()*1000))
        n.need(record["verified_at"] <= record["revoked_at"]+120000, "CLEANUP_TIMEOUT")
        return record
    if operation == "fault":
        return {"binding": record["binding"], "cause": record["cause"], "at": record["revoked_at"]}
    if operation == "inventory":
        return []
    def read(name):
        if name in ("processes.json", "observer.json") and (root / ("recovery-"+name)).exists():
            name = "recovery-"+name
        return json.loads(protected(root / name).read_bytes())
    failed = (root / "worker-failure.json").exists() or (root / "recovery-processes.json").exists() and (root / "executed.json").exists() and not (root / "processes.json").exists()
    if operation == "destroy":
        return {"processes": read("processes.json"), "observer": read("observer.json"), "failure": "SUPERVISOR" if failed else None}
    if operation == "observer":
        return read("observer.json")
    if operation == "snapshot":
        return {"binding": config["binding"], "tasks": 0, "unknown": 0, "baseline_unchanged": True}
    if operation == "retire":
        return {"retiring": True}
    if operation in ("read", "poll"):
        if failed:
            raise RuntimeError("WORKER_FAILED")
        run = read("execution.json")
        seal = read("wait-seal.json")
        if seal["record_digest"] != hashlib.sha256(json.dumps(run,sort_keys=True,separators=(",", ":")).encode()).hexdigest():
            raise RuntimeError("SEAL")
        run = {**run, "collected_at": seal["completed_at"], "evidence_digest": hashlib.sha256(json.dumps([run,seal],sort_keys=True,separators=(",", ":")).encode()).hexdigest()}
        return {"binding": config["binding"], "state": "finished", "started_at": run["started_at"],
                "finished_at": run["finished_at"], "collected_at": run["collected_at"], "timed_out": run["timed_out"],
                "observation": {"execution": "started", "exit_code": run["exit_code"], "signal": run["signal"]},
                "evidence_digest": run["evidence_digest"], "run": run}
    raise RuntimeError("RETIRED")


if __name__ == "__main__":
    try:
        if sys.argv[1] == "--peer":
            with socket.socket(fileno=3) as connection:
                uid, gid = peer(connection)
            print(json.dumps({"uid": uid, "gid": gid}))
            sys.exit(0)
        config_path = protected(sys.argv[1])
        config = json.loads(config_path.read_bytes())
        request = json.loads(sys.stdin.buffer.read(65537))
        if config.get("kind") == "custodian":
            if os.getuid() != config["uid"] or os.getgid() != config["gid"]:
                raise RuntimeError("IDENTITY")
            context = ssl.create_default_context(cafile=str(protected(config["ca"])))
            context.load_cert_chain(str(protected(config["cert"])), str(protected(config["private_key"])))
            if not config["url"].startswith("https://"):
                raise RuntimeError("TLS")
            request["role"] = config["role"]
            request["deployment"] = config["deployment"]
            request = urllib.request.Request(config["url"], data=json.dumps(request).encode(), headers={"Content-Type": "application/json"})
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *args):
                    raise RuntimeError("REDIRECT")
            opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=context))
            with opener.open(request, timeout=125) as response:
                value = json.loads(response.read(1048577))
            if not value["ok"]:
                raise RuntimeError("DENIED")
            value = value["value"]
        elif request.get("operation") == "fault" and config["role"] == "custodian" and os.geteuid() == 0:
            path = Path(config["retirement"]).parent / "stop.json"
            value = json.loads(protected(path).read_bytes()) if path.exists() else None
            if value:
                if value["binding"] != config["binding"]:
                    raise RuntimeError("BINDING")
                value = {k: value[k] for k in ("binding", "cause", "at")}
        elif request.get("operation") == "retirement" or not Path(config["socket"]).exists():
            value = retired(config, request)
        else:
            value = exchange(config, request)
        print(json.dumps(value, separators=(",", ":")))
    except Exception:
        print("NATIVE_RPC_DENIED", file=sys.stderr)
        sys.exit(1)
