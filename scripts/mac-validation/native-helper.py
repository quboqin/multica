#!/usr/bin/env python3
"""Temporary, single-lease privileged service. No arbitrary process targets."""
import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import secrets
import select
import signal
import socket
import subprocess
import sys
import time

spec = importlib.util.spec_from_file_location("native", Path(__file__).with_name("native-supervisor.py"))
n = importlib.util.module_from_spec(spec)
spec.loader.exec_module(n)
spec = importlib.util.spec_from_file_location("client", Path(__file__).with_name("native-client.py"))
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)


def replace(root, name, record):
    path = root / (name + ".next")
    n.create_record(path, record)
    os.replace(path, root / name)
    fd = os.open(root, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Helper:
    def __init__(self, root, readonly=False):
        self.root, self.readonly = root, readonly
        self.plan = n.read_json(root / "plan.json")
        self.runtime = n.read_json(root / "runtime.json")
        self.access = n.read_json(root / "access.json")
        self.token, self.binding = self.plan["token"], self.plan["binding"]
        self.worker = None
        self.clock = n.LeaseClock(self.token)

    def authenticate(self, request, mac, raw, challenge, actual):
        role = request["role"]
        credential = self.access[role]
        n.need(request["challenge"] == challenge and request["deployment"] == credential["deployment"] and
               request["binding"] == self.binding and tuple(actual) == (credential["uid"], credential["gid"]) and
               request["role"] in (("observer", "custodian") if self.readonly else ("manager", "custodian")) and
               int(time.time()*1000) <= n.stamp(self.token["expires_at"]) + 120000, "PEER")
        expected = hmac.new(bytes.fromhex(credential["key"]), ("request\n"+raw).encode(), hashlib.sha256).hexdigest()
        n.need(hmac.compare_digest(expected, mac), "SIGNATURE")
        # The challenge is created by this accepted socket and consumed once.
        n.create_record(self.root / ("challenge-"+challenge), {"role": role})
        return bytes.fromhex(credential["key"])

    def inventory(self):
        if (self.root / "retirement.json").exists() or not (self.root / "prepared.json").exists():
            return []
        return [self.resources()]

    def resources(self):
        return {"kind": "native-v1", **{k: n.digest([self.binding, k]) for k in ("permit", "workspace", "service")}}

    def fault(self):
        if (self.root / "stop.json").exists():
            row = n.read_json(self.root / "stop.json")
            return {k: row[k] for k in ("binding", "cause", "at")}
        return None

    def stop(self, record):
        n.need(set(record) == {"binding", "cause", "at"} and record["binding"] == self.binding and type(record["at"]) is int and
               n.stamp(self.token["issued_at"]) <= record["at"] <= int(time.time()*1000), "FENCE")
        cause = record["cause"]
        n.need(cause in ("PASS", "TEST", "PREPARATION", "ISOLATION", "CLEANUP", "MISSING", "TIMEOUT", "CANCELLED",
                         "WITHDRAWN", "SUPERVISOR", "WITNESS", "AUTHORITY_UNAVAILABLE"), "CAUSE")
        if cause in ("PASS", "TEST", "PREPARATION", "ISOLATION", "CLEANUP"):
            record = {**record, "cause": "WITHDRAWN"}
        current = n.read_json(self.root / "control.json")
        old = current["stop"]
        if old is None or record["at"] < old["at"]:
            current["stop"] = record
            replace(self.root, "control.json", current)
        n.fence(self.root, self.plan, record["cause"], record["at"],
                self.clock.monotonic() - max(0, (self.clock.wall()-record["at"])/1000))

    def snapshot(self):
        kernel = n.Darwin()
        rows = kernel.scan(self.plan["uid"])
        start = n.read_json(self.root / "session.json") if (self.root / "session.json").exists() else None
        sid = start["sid"] if start else -1
        owned, unknown, unchanged = n.partition(rows, self.plan["baseline"], self.plan["uid"], sid)
        return {"binding": self.binding, "at": int(time.time()*1000), "tasks": len(owned), "unknown": len(unknown),
                "baseline_unchanged": unchanged, "inventory_digest": n.digest([n.identity(x) for x in rows])}

    def unused(self):
        # No candidate was forked. Two privileged processes still read the
        # exclusive identity; absence of execute is not a cleanup assertion.
        n.need(not (self.root / "executed.json").exists(), "EXECUTED")
        child = os.fork()
        if child == 0:
            try:
                sample = self.snapshot()
                n.need(sample["tasks"] == sample["unknown"] == 0 and sample["baseline_unchanged"], "BASELINE")
                n.create_record(self.root / "observer.json", {"clear": True, "inventory_digest": sample["inventory_digest"],
                                "binding": self.binding, "at": sample["at"], "role": "observer"})
                os._exit(0)
            except Exception:
                os._exit(1)
        waited, status = os.waitpid(child, 0)
        n.need(waited == child and os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, "OBSERVER_EXIT")
        sample = self.snapshot()
        second = n.read_json(self.root / "observer.json")
        n.need(sample["tasks"] == sample["unknown"] == 0 and sample["baseline_unchanged"] and
               second["inventory_digest"] == sample["inventory_digest"] and
               not (self.root / "permit").exists() and not (self.root / "writable").exists(), "UNUSED_RESIDUE")
        primary = {"clear": True, "inventory_digest": sample["inventory_digest"]}
        n.create_record(self.root / "processes.json", {"schema": 1, "kind": "native-processes", "binding": self.binding,
                        "generation": self.token["generation"], "tested_sha": self.token["tested_sha"],
                        "policy_digest": self.plan["policy_digest"], "identity_digest": self.plan["identity_digest"],
                        "supervisor_digest": n.digest(primary), "observer_digest": n.digest(second), "primary": primary,
                        "started_at": n.stamp(self.token["issued_at"]), "verified_at": sample["at"],
                        "stop": n.read_json(self.root / "stop.json"), "exit_code": None, "signal": None,
                        "processes_clear": True, "writes_removed": True, "permit_removed": True})

    def sweep(self):
        n.need(not self.readonly, "READ_ONLY")
        # Staging allocates a service before prepare; a lost caller must not
        # leave that service live until the six-hour command deadline.
        n.lease_stop(self.root, self.plan, self.clock, require_permit=(self.root / "executed.json").exists())
        if self.fault():
            if not (self.root / "executed.json").exists() and not (self.root / "processes.json").exists():
                self.unused()
            if self.worker:
                pid, status = os.waitpid(self.worker, os.WNOHANG)
                if pid:
                    self.worker = None
                    n.need(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, "WORKER_FAILED")
            if not self.worker and (self.root / "processes.json").exists():
                self.dispatch("retire", {})

    def dispatch(self, operation, args):
        if self.readonly:
            n.need(operation in ("inventory", "snapshot", "observer", "fault"), "READ_ONLY")
        if operation == "inventory":
            return self.inventory()
        if operation == "snapshot":
            return self.snapshot()
        if operation == "observer":
            return n.read_json(self.root / "observer.json")
        if operation == "fault":
            return self.fault()
        if operation == "prepare":
            n.need(args["token"] == self.token and not self.fault() and not (self.root / "executed.json").exists(), "LEASE")
            n.validate_plan(self.plan, n.read_json(self.root / "approval.json")["candidate"])
            if not (self.root / "prepared.json").exists():
                n.create_record(self.root / "prepared.json", {"binding": self.binding})
            return {"binding": self.binding, "resources": self.resources(), "isolation": self.runtime["isolation"]}
        if operation == "execute":
            n.need(args["token"] == self.token and (self.root / "prepared.json").exists() and not self.fault(), "LEASE")
            n.create_record(self.root / "executed.json", {"binding": self.binding})
            pid = os.fork()
            if pid == 0:
                try:
                    # No inherited service sockets reach the worker or candidate.
                    os.setsid()
                    for fd in [int(name) for name in os.listdir("/dev/fd") if int(name) > 2]:
                        try:
                            os.close(fd)
                        except OSError:
                            pass
                    n.run(self.root)
                    os._exit(0)
                except Exception:
                    os._exit(1)
            self.worker = pid
            until = time.monotonic()+10
            while time.monotonic() < until:
                if (self.root / "started.json").exists():
                    return {"binding": self.binding, "observation": {"execution": "started", "exit_code": None, "signal": None}}
                ended, status = os.waitpid(pid, os.WNOHANG)
                if ended:
                    self.worker = None
                    raise RuntimeError("NOT_STARTED")
                time.sleep(0.01)
            raise RuntimeError("START_TIMEOUT")
        if operation in ("poll", "read"):
            n.need(args["token"] == self.token, "LEASE")
            if (self.root / "execution.json").exists():
                until = time.monotonic()+5
                while not (self.root / "wait-seal.json").exists() and time.monotonic() < until:
                    time.sleep(0.005)
                run = n.read_run(self.root)
                return {"binding": self.binding, "state": "finished", "started_at": run["started_at"],
                        "finished_at": run["finished_at"], "collected_at": run["collected_at"], "timed_out": run["timed_out"],
                        "observation": {"execution": "started", "exit_code": run["exit_code"], "signal": run["signal"]},
                        "evidence_digest": run["evidence_digest"], "run": run}
            n.need((self.root / "started.json").exists(), "NOT_STARTED")
            if operation == "poll":
                n.need(not self.fault(), "FENCED")
                current = n.read_json(self.root / "control.json")
                n.need(not n.lease_stop(self.root, self.plan, self.clock), "EXPIRED")
                current["heartbeat"] = int(time.time()*1000)
                replace(self.root, "control.json", current)
            return {"binding": self.binding, "state": "running"}
        if operation == "revoke":
            self.stop(args["stop"])
            return self.fault()
        if operation == "destroy":
            self.stop(args["stop"])
            if not (self.root / "executed.json").exists() and not (self.root / "processes.json").exists():
                self.unused()
            deadline = n.cleanup_deadline(n.read_json(self.root / "stop.json"))
            while time.monotonic() < deadline:
                if self.worker:
                    pid, status = os.waitpid(self.worker, os.WNOHANG)
                    if pid:
                        self.worker = None
                        n.need(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, "WORKER_FAILED")
                if not self.worker and (self.root / "processes.json").exists():
                    return {"processes": n.read_json(self.root / "processes.json"), "observer": n.read_json(self.root / "observer.json")}
                time.sleep(0.02)
            raise RuntimeError("CLEANUP_TIMEOUT")
        if operation == "retire":
            n.need(not self.worker and (self.root / "processes.json").exists() and self.fault(), "CLEANUP")
            if not (self.root / "retiring.json").exists():
                n.create_record(self.root / "retiring.json", {"binding": self.binding})
                pid = os.fork()
                if pid == 0:
                    os.setsid()
                    for fd in [int(name) for name in os.listdir("/dev/fd") if int(name) > 2]:
                        try:
                            os.close(fd)
                        except OSError:
                            pass
                    try:
                        retire(self)
                        os._exit(0)
                    except Exception:
                        os._exit(1)
            return {"retiring": True}
        raise RuntimeError("OPERATION")


def retire(helper):
    root, plan = helper.root, helper.plan
    kernel = n.Darwin()
    control = n.read_json(root / "control-processes.json")
    deadline = n.cleanup_deadline(n.read_json(root / "stop.json"))
    # Only this fixed label and the two recorded, just-revalidated instances.
    for item in control["processes"]:
        kernel.send(item, signal.SIGTERM)
    label = "system/xyz.multica.native."+helper.binding
    result = subprocess.run(["/bin/launchctl", "bootout", label], stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=max(0.01, deadline-time.monotonic()))
    n.need(result.returncode == 0, "SERVICE_RETIREMENT")
    while time.monotonic() < deadline:
        left = [x for x in kernel.scan(plan["uid"]) if tuple(x["token"]) not in {tuple(b["token"]) for b in plan["baseline"]}]
        processes = [kernel.read(x["pid"]) for x in control["processes"]]
        if not left and not any(x and x["token"] == old["token"] for x, old in zip(processes, control["processes"])):
            break
        time.sleep(0.01)
    else:
        raise RuntimeError("RETIREMENT_TIMEOUT")
    n.need(not (root / "permit").exists() and not (root / "writable").exists(), "RESIDUE")
    fresh = root / "next-context"
    fresh.mkdir(mode=0o700)
    n.need(not list(fresh.iterdir()), "SENTINEL")
    fresh.rmdir()
    for suffix in ("m", "o"):
        Path("/private/var/run/mc-"+helper.binding+"-"+suffix+".sock").unlink(missing_ok=True)
    for name in ("processes.json", "observer.json", "execution.json", "wait-seal.json"):
        path = root / name
        if path.exists():
            os.chown(path, 0, helper.access["manager"]["gid"])
            os.chmod(path, 0o640)
    record = {"binding": helper.binding, "supervisor": helper.runtime["isolation"]["supervisor"],
              "observer": helper.runtime["isolation"]["observer"], "verified_at": int(time.time()*1000),
              "service_removed": True, "next_clean": True, "driver": [], "independent": [], "retirer": kernel.read(os.getpid())}
    stop = n.read_json(root / "stop.json")
    record.update(revoked_at=stop["at"], cause=stop["cause"])
    n.create_record(root / "retirement.json", record)
    os.chown(root / "retirement.json", 0, helper.access["manager"]["gid"])
    os.chmod(root / "retirement.json", 0o640)


def serve(root, readonly=False):
    n.need(sys.platform == "darwin" and os.geteuid() == 0, "PLATFORM")
    n.protected(root, True)
    helper = Helper(root, readonly)
    address = Path("/private/var/run") / ("mc-"+helper.binding+("-o.sock" if readonly else "-m.sock"))
    n.need(len(str(address).encode()) <= 103, "SOCKET_PATH")
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(str(address))
    os.chown(address, 0, helper.access["observer" if readonly else "manager"]["gid"])
    os.chmod(address, 0o660)
    listener.listen(2)
    if not readonly:
        reader = os.fork()
        if reader == 0:
            listener.close()
            serve(root, True)
            os._exit(0)
        kernel = n.Darwin()
        processes = [kernel.read(os.getpid()), kernel.read(reader)]
        n.need(all(processes), "CONTROL_INSTANCES")
        n.create_record(root / "control-processes.json", {"processes": processes})
    while time.time()*1000 <= n.stamp(helper.token["expires_at"])+120000:
        ready, _, _ = select.select([listener], [], [], 0.1)
        if not ready:
            if not readonly:
                helper.sweep()
            continue
        connection, _ = listener.accept()
        with connection:
            connection.settimeout(5)
            challenge = secrets.token_hex(32)
            connection.sendall((json.dumps({"challenge": challenge})+"\n").encode())
            try:
                frame = client.read_frame(connection)
                request = json.loads(frame["body"])
                key = helper.authenticate(request, frame["mac"], frame["body"], challenge, client.peer(connection))
                try:
                    value = helper.dispatch(request["operation"], request.get("args", {}))
                    response = {"ok": True, "value": value}
                except Exception:
                    response = {"ok": False, "value": None}
                response.update(challenge=challenge, binding=helper.binding)
                body = json.dumps(response, separators=(",", ":"))
                mac = hmac.new(key, ("response\n"+body).encode(), hashlib.sha256).hexdigest()
                connection.sendall((json.dumps({"body": body, "mac": mac})+"\n").encode())
            except Exception:
                pass


if __name__ == "__main__":
    try:
        serve(Path(sys.argv[1]))
    except Exception:
        sys.exit(1)
