#!/usr/bin/env python3
"""Temporary, single-lease privileged service. No arbitrary process targets."""
import hashlib
import fcntl
import hmac
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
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
        if (self.root / "retirement.json").exists():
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
        self.collect_worker()
        n.lease_stop(self.root, self.plan, self.clock, require_permit=(self.root / "started.json").exists())
        if self.fault():
            if not (self.root / "executed.json").exists() and not (self.root / "processes.json").exists():
                self.unused()
            if not self.worker and ((self.root / "processes.json").exists() or (self.root / "worker-failure.json").exists()):
                self.dispatch("retire", {})

    def collect_worker(self):
        if not getattr(self, "worker", None):
            return
        pid, status = os.waitpid(self.worker, os.WNOHANG)
        if not pid:
            return
        self.worker = None
        if not os.WIFEXITED(status) or os.WEXITSTATUS(status) != 0 or not (self.root / "processes.json").exists():
            if not (self.root / "stop.json").exists():
                n.lease_stop(self.root, self.plan, self.clock, require_permit=False)
            n.fence(self.root, {"binding": self.binding}, "SUPERVISOR", int(time.time()*1000))
            n.create_record(self.root / "worker-failure.json", {"binding": self.binding, "reaped": True,
                            "exit_code": os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
                            "signal": os.WTERMSIG(status) if os.WIFSIGNALED(status) else None})

    def dispatch(self, operation, args):
        if self.readonly:
            n.need(operation in ("inventory", "snapshot", "observer", "fault"), "READ_ONLY")
        if operation == "inventory":
            if (self.root / "retirement.json").exists():
                with client.retirement_record(self.root, self.binding):
                    return []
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
            gate, release = os.pipe()
            pid = os.fork()
            if pid == 0:
                try:
                    # No inherited service sockets reach the worker or candidate.
                    os.setsid()
                    os.close(release)
                    n.need(os.read(gate, 1) == b"1", "WORKER_GATE")
                    os.close(gate)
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
            os.close(gate)
            try:
                kernel = n.Darwin()
                until = time.monotonic()+1
                while time.monotonic() < until:
                    instance = kernel.read(pid)
                    if instance and instance["sid"] == pid:
                        break
                    time.sleep(0.005)
                else:
                    raise RuntimeError("WORKER_INSTANCE")
                n.create_record(self.root / "worker-instance.json", {"binding": self.binding, "instance": instance})
                os.write(release, b"1")
            finally:
                os.close(release)
            until = time.monotonic()+10
            while time.monotonic() < until:
                if (self.root / "started.json").exists():
                    return {"binding": self.binding, "observation": {"execution": "started", "exit_code": None, "signal": None}}
                self.collect_worker()
                if not self.worker:
                    raise RuntimeError("NOT_STARTED")
                time.sleep(0.01)
            raise RuntimeError("START_TIMEOUT")
        if operation in ("poll", "read"):
            n.need(args["token"] == self.token, "LEASE")
            n.need(not (self.root / "worker-failure.json").exists(), "WORKER_FAILED")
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
                self.collect_worker()
                if not self.worker and (self.root / "worker-failure.json").exists() and not (self.root / "processes.json").exists():
                    self.dispatch("retire", {})
                    raise RuntimeError("RECOVERY_REQUIRED")
                if not self.worker and (self.root / "processes.json").exists():
                    return {"processes": n.read_json(self.root / "processes.json"), "observer": n.read_json(self.root / "observer.json"),
                            "failure": "SUPERVISOR" if (self.root / "worker-failure.json").exists() else None}
                time.sleep(0.02)
            raise RuntimeError("CLEANUP_TIMEOUT")
        if operation == "retire":
            n.need(not self.worker and ((self.root / "processes.json").exists() or (self.root / "worker-failure.json").exists()) and self.fault(), "CLEANUP")
            if not (self.root / "retiring.json").exists():
                pid = os.fork()
                if pid == 0:
                    os.setsid()
                    for fd in [int(name) for name in os.listdir("/dev/fd") if int(name) > 2]:
                        try:
                            os.close(fd)
                        except OSError:
                            pass
                    try:
                        claim_retirement(self)
                        os._exit(0)
                    except Exception:
                        os._exit(1)
            return {"retiring": True}
        raise RuntimeError("OPERATION")


def control_instances(helper):
    row = n.read_json(helper.root / "control-processes.json")
    n.need(set(row) == {"processes"} and len(row["processes"]) == 2, "CONTROL_INSTANCES")
    records = list(row["processes"])
    for name in ("worker-instance.json", "observer-instance.json"):
        path = helper.root / name
        if path.exists():
            record = n.read_json(path)
            n.need(record["binding"] == helper.binding, "INSTANCE_BINDING")
            records.append(record["instance"])
    if (helper.root / "executed.json").exists():
        n.need((helper.root / "worker-instance.json").exists(), "WORKER_INSTANCE_UNKNOWN")
    if (helper.root / "execution-phase.json").exists():
        n.need((helper.root / "observer-instance.json").exists(), "OBSERVER_INSTANCE_UNKNOWN")
    for item in records:
        n.need(item["uid"] == item["ruid"] == item["svuid"] == 0 and len(item["token"]) == 8 and
               item["pid"] == item["token"][5], "CONTROL_IDENTITY")
    n.need(len({tuple(x["token"]) for x in records}) == len(records), "DUPLICATE_INSTANCE")
    return records


def recovered_processes(helper, kernel, deadline):
    root, plan = helper.root, helper.plan
    session = n.read_json(root / "session.json") if (root / "session.json").exists() else None
    if session:
        n.need(session["binding"] == helper.binding and session["sid"] == session["instance"]["pid"] and
               session["instance"]["uid"] == session["instance"]["ruid"] == session["instance"]["svuid"] == plan["uid"], "SESSION")
    sid = session["sid"] if session else -1
    primary = n.Reaper(kernel, plan["uid"], sid, plan["baseline"]).finish(deadline)
    # A new independent reader never inherits the candidate or control sockets.
    pid = os.fork()
    if pid == 0:
        try:
            for fd in [int(x) for x in os.listdir("/dev/fd") if int(x) > 2]:
                try:
                    os.close(fd)
                except OSError:
                    pass
            sample = helper.snapshot()
            n.need(sample["tasks"] == sample["unknown"] == 0 and sample["baseline_unchanged"], "INDEPENDENT")
            n.create_record(root / "recovery-observer.json", {"clear": True, "inventory_digest": sample["inventory_digest"],
                            "binding": helper.binding, "at": sample["at"], "role": "observer"})
            os._exit(0)
        except Exception:
            os._exit(1)
    while time.monotonic() < deadline:
        ended, status = os.waitpid(pid, os.WNOHANG)
        if ended:
            break
        time.sleep(0.01)
    else:
        # Only this just-forked child; failure is not retirement evidence.
        instance = kernel.read(pid)
        n.need(instance and instance["uid"] == 0, "INDEPENDENT_INSTANCE")
        kernel.send(instance, signal.SIGKILL)
        os.waitpid(pid, 0)
        raise RuntimeError("INDEPENDENT_TIMEOUT")
    n.need(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, "INDEPENDENT_EXIT")
    observer = n.read_json(root / "recovery-observer.json")
    n.need(primary["inventory_digest"] == observer["inventory_digest"], "DOUBLE_READ")
    if (root / "writable").exists():
        shutil.rmtree(root / "writable")
    n.need(not (root / "permit").exists() and not (root / "writable").exists(), "RESIDUE")
    n.create_record(root / "recovery-processes.json", {"schema": 1, "kind": "native-processes", "binding": helper.binding,
                    "generation": helper.token["generation"], "tested_sha": helper.token["tested_sha"],
                    "policy_digest": plan["policy_digest"], "identity_digest": plan["identity_digest"],
                    "supervisor_digest": n.digest(primary), "observer_digest": n.digest(observer), "primary": primary,
                    "started_at": n.stamp(helper.token["issued_at"]), "verified_at": int(time.time()*1000),
                    "stop": n.read_json(root / "stop.json"), "exit_code": None, "signal": None,
                    "processes_clear": True, "writes_removed": True, "permit_removed": True})


def claim_retirement(helper, recovery=False):
    # The fd is opened in the actor (after fork), never inherited from the
    # helper. A shared reader cannot observe publication until this actor has
    # completed all fallible work and released its exclusive lock.
    root = helper.root
    fd = os.open(root / "retirement.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        os.fchown(fd, 0, helper.access["manager"]["gid"])
        os.fchmod(fd, 0o640)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False  # Another authenticated actor owns this inode.
        n.need(not (root / "recovery-failed.json").exists(), "RECOVERY_FROZEN")
        stop = n.read_json(root / "stop.json")
        n.need(time.monotonic() < n.cleanup_deadline(stop), "CLEANUP_TIMEOUT")
        claim = root / "retiring.json"
        if claim.exists():
            old = n.read_json(claim)
            n.need(old["binding"] == helper.binding and old["stop"] == stop, "CLAIM_BINDING")
            if old["phase"] == "complete":
                return True
            # The exclusive fd proves no actor can transition this reserved
            # claim. Running/legacy/unknown claims may already have signalled;
            # even a dead recorded worker is never permission to repeat that.
            n.need(old["phase"] == "reserved" and set(old) == {"binding", "stop", "phase"}, "RECOVERY_FROZEN")
        else:
            publish(root, "retiring.json", {"binding": helper.binding, "stop": stop, "phase": "reserved"}, helper.access["manager"]["gid"])
        worker = n.Darwin().read(os.getpid())
        n.need(worker and worker["uid"] == worker["ruid"] == worker["svuid"] == 0 and
               worker["pid"] == os.getpid() == worker["token"][5] and len(worker["token"]) == 8, "RETIRER_INSTANCE")
        running = {"binding": helper.binding, "stop": stop, "phase": "running", "worker": worker}
        # No signals, removals or forked scanners are allowed before this
        # durable transition. A crash from this point requires manual review.
        publish(root, "retiring.json", running, helper.access["manager"]["gid"])
        try:
            record = retire(helper, recovery)
            completed = {**running, "phase": "complete", "record_digest": n.digest(record)}
            publish(root, "retiring.json", completed, helper.access["manager"]["gid"])
            publish(root, "retirement.json", record, helper.access["manager"]["gid"], final=True)
        except Exception:
            # Keep the lock until the failure marker is durable. If writing
            # it also fails, a non-complete claim or missing publication still
            # prevents success. No failed attempt is repeated.
            n.create_record(root / "recovery-failed.json", {"binding": helper.binding, "reason": "RETIREMENT_UNKNOWN"})
            raise
        return True
    finally:
        os.close(fd)


def publish(root, name, record, gid=None, final=False):
    path = root / (name + "." + secrets.token_hex(16))
    n.create_record(path, record)
    if gid is not None:
        os.chown(path, 0, gid)
        os.chmod(path, 0o640)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    fd = os.open(root, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    # Success publication is the last fallible operation. A crash may lose an
    # unflushed rename (which freezes as missing), never expose success before
    # a later permission/fsync failure. Shared readers remain locked out.
    os.replace(path, root / name)
    if not final:
        fd = os.open(root, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def retire(helper, recovery=False):
    root, plan = helper.root, helper.plan
    kernel = n.Darwin()
    control = control_instances(helper)
    deadline = n.cleanup_deadline(n.read_json(root / "stop.json"))
    n.need(time.monotonic() < deadline, "CLEANUP_TIMEOUT")
    for item in control:
        kernel.send(item, signal.SIGTERM)
    if recovery or not (root / "processes.json").exists():
        recovered_processes(helper, kernel, deadline)
    label = "system/xyz.multica.native."+helper.binding
    result = subprocess.run(["/bin/launchctl", "bootout", label], stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=max(0.01, deadline-time.monotonic()))
    n.need(result.returncode == 0, "SERVICE_RETIREMENT")
    while time.monotonic() < deadline:
        sample = helper.snapshot()
        processes = [kernel.read(x["pid"]) for x in control]
        if sample["tasks"] == sample["unknown"] == 0 and sample["baseline_unchanged"] and not any(
                x and x["token"] == old["token"] for x, old in zip(processes, control)):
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
    for name in ("processes.json", "observer.json", "recovery-processes.json", "recovery-observer.json", "execution.json", "wait-seal.json"):
        path = root / name
        if path.exists():
            os.chown(path, 0, helper.access["manager"]["gid"])
            os.chmod(path, 0o640)
    record = {"binding": helper.binding, "supervisor": helper.runtime["isolation"]["supervisor"],
              "observer": helper.runtime["isolation"]["observer"], "verified_at": int(time.time()*1000),
              "service_removed": True, "next_clean": True, "driver": [], "independent": [], "retirer": kernel.read(os.getpid())}
    stop = n.read_json(root / "stop.json")
    n.need(record["verified_at"] <= stop["at"]+120000, "CLEANUP_TIMEOUT")
    record.update(revoked_at=stop["at"], cause=stop["cause"])
    return record


def takeover(request):
    n.need(os.geteuid() == 0 and sys.platform == "darwin", "ADMIN")
    token = request["token"]
    binding = hashlib.sha256(json.dumps(token, separators=(",", ":")).encode()).hexdigest()
    root = n.protected(n.PREFIX / binding, True)
    helper = Helper(root)
    n.need(helper.token == token and helper.binding == binding, "BINDING")
    approval = n.read_json(root / "approval.json")
    n.validate_plan(helper.plan, approval["candidate"], fresh=False)
    n.need(request["stop"]["binding"] == binding, "FENCE")
    n.need(approval["plan_digest"] == n.digest(helper.plan) and approval["candidate"]["tested_sha"] == token["tested_sha"] and
           all(approval["candidate"][k] == token[k] for k in ("tree", "input_digest", "command_id")), "APPROVAL")
    for name in ("native-helper.py", "native-supervisor.py", "native-client.py"):
        n.need(hashlib.sha256(n.protected(root / name).read_bytes()).hexdigest() == request["programs"][name] and
               (root / name).read_bytes() == n.protected(Path(__file__).with_name(name)).read_bytes(), "APPROVED_BYTES")
    control_instances(helper)  # Missing attribution stops before any signals or claim.
    control = n.read_json(root / "control.json")
    at = min(request["stop"]["at"], control["heartbeat"]+90000, n.stamp(token["expires_at"]))
    cause = "TIMEOUT" if at == n.stamp(token["expires_at"]) else "MISSING" if at == control["heartbeat"]+90000 else request["stop"]["cause"]
    helper.stop({"binding": binding, "cause": cause, "at": at})
    deadline = n.cleanup_deadline(n.read_json(root / "stop.json"))
    n.need(time.monotonic() < deadline, "CLEANUP_TIMEOUT")
    n.need(not (root / "recovery-failed.json").exists(), "RECOVERY_FROZEN")
    while not (root / "retirement.json").exists() and time.monotonic() < deadline:
        claim_retirement(helper, recovery=True)
        if (root / "retirement.json").exists():
            break
        time.sleep(0.02)
    n.need((root / "retirement.json").exists(), "RECOVERY_FROZEN")
    with client.retirement_record(root, binding):
        pass
    prefix = "recovery-" if (root / "recovery-processes.json").exists() else ""
    material = {"token": helper.token, "isolation": helper.runtime["isolation"], "resources": helper.resources(),
                "approved": approval["candidate"], "primary": str(root / "manager-client.json"),
                "observer": str(root / "observer-client.json"), "control": str(root / "custodian-client.json")}
    failure = n.read_json(root / "worker-failure.json") if (root / "worker-failure.json").exists() else None
    n.need(failure is None or failure["binding"] == binding, "FAILURE_BINDING")
    failed = failure is not None or (root / "executed.json").exists() and not (root / "processes.json").exists()
    return {"binding": binding, "material": material, "failure": "SUPERVISOR" if failed else None, "processes": n.read_json(root / (prefix+"processes.json")),
            "observer": n.read_json(root / (prefix+"observer.json"))}


def journal_instance(request):
    n.need(os.geteuid() == 0 and sys.platform == "darwin", "ADMIN")
    node = n.protected(Path("/Library/MulticaMac/node"))
    n.need(hashlib.sha256(node.read_bytes()).hexdigest() == request["node_digest"], "APPROVED_NODE")
    kernel = n.Darwin()
    if request["action"] == "capture":
        instance = kernel.read(request["pid"])
        n.need(instance and instance["uid"] == instance["ruid"] == instance["svuid"] == request["uid"] and
               instance["path"] == str(node), "JOURNAL_INSTANCE")
        return instance
    n.need(request["action"] == "retired", "OPERATION")
    before = request["instance"]
    n.need(before["uid"] == before["ruid"] == before["svuid"] == request["uid"] and before["path"] == str(node), "JOURNAL_INSTANCE")
    current = kernel.read(before["pid"])
    return current is None or current["token"] != before["token"]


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
        if sys.argv[1] == "--journal":
            print(json.dumps(journal_instance(json.loads(sys.stdin.buffer.read(16385)))))
        elif sys.argv[1] == "--recover":
            request = json.loads(sys.stdin.buffer.read(32769))
            os.setsid()
            print(json.dumps(takeover(request), separators=(",", ":")))
        else:
            serve(Path(sys.argv[1]))
    except Exception:
        sys.exit(1)
