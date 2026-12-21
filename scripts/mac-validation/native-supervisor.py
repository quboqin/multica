#!/usr/bin/env python3
"""One approved Darwin task; no shell API, PID kill fallback, or task output."""
import ctypes as C
import errno
import hashlib
import json
import os
from pathlib import Path
import platform
import select
import shutil
import signal
import socket
import stat
import sys
import time

HEAD = "83c9e48475c04adb9877e72aabf98a97f7f96d21"
BASE = "7ebe9efc862d37a7615f9548ef94babc1fc0f9fb"
GO_ARCHIVE = "91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4"
PREFIX = Path("/Library/PrivilegedHelperTools/multica-native")
COMMANDS = {
    "install-v1": (".", ["/bin/bash", "scripts/install.test.sh"]),
    "processtree-v1": ("server", ["go/bin/go", "test", "./internal/daemon/processtree/",
                               "-v", "-count=3", "-timeout=5m"]),
}
SYSTEM_TOOLS = (
    "/bin/bash", "/bin/sh", "/bin/sleep", "/bin/mkdir", "/bin/cat", "/bin/chmod", "/bin/rm", "/bin/cp", "/bin/mv", "/bin/ln",
    "/usr/bin/env", "/usr/bin/mktemp", "/usr/bin/bsdtar", "/usr/bin/gzip", "/usr/bin/grep", "/usr/bin/sed", "/usr/bin/awk",
    "/usr/bin/cut", "/usr/bin/tr", "/usr/bin/head", "/usr/bin/tail", "/usr/bin/od", "/usr/bin/uname", "/usr/bin/dirname",
    "/usr/bin/basename", "/usr/bin/wc", "/usr/bin/sort", "/usr/bin/readlink", "/usr/bin/which", "/usr/bin/touch",
    "/usr/bin/xargs", "/usr/bin/find", "/usr/bin/true", "/usr/bin/false",
)
SYSTEM_ALIASES = {"/usr/bin/tar": "/usr/bin/bsdtar"}


def need(ok, code):
    if not ok:
        raise RuntimeError(code)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def hex64(value):
    return isinstance(value, str) and len(value) == 64 and all(c in "0123456789abcdef" for c in value) and value != "0" * 64


def protected(path, directory=False):
    path = Path(path)
    need(path.is_absolute() and str(path.resolve()) == str(path), "PATH")
    for item in [path, *path.parents]:
        st = item.lstat()
        need(not stat.S_ISLNK(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022, "OWNERSHIP")
    st = path.stat()
    need(stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode), "TYPE")
    return path


def read_json(path):
    with protected(path).open("rb") as stream:
        data = stream.read(1024 * 1024 + 1)
    need(len(data) <= 1024 * 1024, "SIZE")
    return json.loads(data)


def create_record(path, value):
    # First writer wins. A restart cannot reset either deadline or permission.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb", closefd=False) as stream:
            stream.write(json.dumps(value, sort_keys=True).encode())
            stream.flush()
            os.fsync(fd)
    finally:
        os.close(fd)
    fd = os.open(Path(path).parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class BSDInfo(C.Structure):
    _fields_ = [(name, C.c_uint32) for name in
                "flags status xstatus pid ppid uid gid ruid rgid svuid svgid reserved".split()] + [
        ("comm", C.c_char * 16), ("name", C.c_char * 32)] + [
        (name, C.c_uint32) for name in "nfiles pgid jobc tdev tpgid nice".split()] + [
        ("seconds", C.c_uint64), ("micros", C.c_uint64)]


class Darwin:
    """Private SPI: unavailable or denied is unknown, never a bare PID retry."""
    def __init__(self):
        need(sys.platform == "darwin" and platform.machine() == "arm64" and C.sizeof(BSDInfo) == 136, "DARWIN_ABI")
        self.lib = C.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        self.proc = C.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        signatures = {
            "proc_listpids": ([C.c_uint32, C.c_uint32, C.c_void_p, C.c_int], C.c_int),
            "proc_pidinfo": ([C.c_int, C.c_int, C.c_uint64, C.c_void_p, C.c_int], C.c_int),
            "task_name_for_pid": ([C.c_uint, C.c_int, C.POINTER(C.c_uint)], C.c_int),
            "task_info": ([C.c_uint, C.c_int, C.c_void_p, C.POINTER(C.c_uint)], C.c_int),
            "mach_port_deallocate": ([C.c_uint, C.c_uint], C.c_int),
            "proc_pidpath_audittoken": ([C.c_void_p, C.c_void_p, C.c_uint32], C.c_int),
            "proc_signal_with_audittoken": ([C.c_void_p, C.c_int], C.c_int),
        }
        for name, (args, result) in signatures.items():
            fn = getattr(self.proc if name.startswith("proc_") else self.lib, name)
            fn.argtypes, fn.restype = args, result
        self.task = C.c_uint.in_dll(self.lib, "mach_task_self_").value

    def audit(self, pid):
        port, count, token = C.c_uint(), C.c_uint(8), (C.c_uint32 * 8)()
        need(self.lib.task_name_for_pid(self.task, pid, C.byref(port)) == 0, "AUDIT_PERMISSION")
        try:
            need(self.lib.task_info(port.value, 15, token, C.byref(count)) == 0 and count.value == 8, "AUDIT_TOKEN")
        finally:
            self.lib.mach_port_deallocate(self.task, port.value)
        need(token[5] == pid, "AUDIT_PID")
        return list(token)

    def read(self, pid):
        info = BSDInfo()
        C.set_errno(0)
        size = self.proc.proc_pidinfo(pid, 3, 0, C.byref(info), C.sizeof(info))
        if size <= 0 and C.get_errno() == errno.ESRCH:
            return None
        need(size == C.sizeof(info) and info.pid == pid, "PROCESS_READ")
        token = self.audit(pid)
        path = C.create_string_buffer(4096)
        native = (C.c_uint32 * 8)(*token)
        need(self.proc.proc_pidpath_audittoken(native, path, len(path)) > 0, "IMAGE_READ")
        sid = os.getsid(pid)
        after = BSDInfo()
        need(self.proc.proc_pidinfo(pid, 3, 0, C.byref(after), C.sizeof(after)) == C.sizeof(after) and
             [getattr(info, field) for field in ("pid", "uid", "ruid", "svuid", "seconds", "micros")] ==
             [getattr(after, field) for field in ("pid", "uid", "ruid", "svuid", "seconds", "micros")], "INSTANCE_CHANGED")
        need(self.audit(pid) == token, "INSTANCE_CHANGED")
        return {"pid": pid, "token": token, "uid": info.uid, "ruid": info.ruid,
                "svuid": info.svuid, "sid": sid, "pgid": info.pgid,
                "start": [info.seconds, info.micros], "path": os.fsdecode(path.value), "status": info.status}

    def scan(self, uid):
        ids = set()
        for flavor in (4, 5):  # PROC_UID_ONLY and PROC_RUID_ONLY, union.
            capacity = self.proc.proc_listpids(flavor, uid, None, 0)
            need(0 <= capacity < 4 * 65536, "ENUMERATION")
            buf = (C.c_int * (capacity // 4 + 256))()
            size = self.proc.proc_listpids(flavor, uid, buf, C.sizeof(buf))
            need(0 <= size < C.sizeof(buf) and size % 4 == 0, "ENUMERATION")
            ids.update(p for p in list(buf)[:size // 4] if p > 0)
        result = []
        for pid in sorted(ids):
            item = self.read(pid)
            if item is not None:
                need(uid in (item["uid"], item["ruid"]), "IDENTITY_CHANGED")
                result.append(item)
        return result

    def send(self, item, sig):
        current = self.read(item["pid"])
        if current is None:
            return
        need(identity(current) == identity(item), "INSTANCE_CHANGED")
        token = (C.c_uint32 * 8)(*item["token"])
        C.set_errno(0)
        result = self.proc.proc_signal_with_audittoken(token, sig)
        need(result == 0 or C.get_errno() == errno.ESRCH, "SIGNAL_DENIED")


def identity(item):
    return {key: item[key] for key in ("token", "uid", "ruid", "svuid", "start", "path", "sid")}


def partition(rows, baseline, uid, sid):
    preserved = {tuple(x["token"]): identity(x) for x in baseline}
    seen, owned, unknown = set(), [], []
    for row in rows:
        token = tuple(row["token"])
        if token in preserved:
            if identity(row) != preserved[token]:
                unknown.append(row)
            seen.add(token)
        elif row["uid"] == uid == row["ruid"] == row["svuid"] and row["sid"] == sid:
            owned.append(row)
        else:
            unknown.append(row)
    return owned, unknown, seen == set(preserved)


class Reaper:
    def __init__(self, kernel, uid, sid, baseline, now=time.monotonic):
        self.kernel, self.uid, self.sid, self.baseline, self.now = kernel, uid, sid, baseline, now
        self.known = {}
        self.first = None

    def step(self, began):
        rows = self.kernel.scan(self.uid)
        owned, unknown, unchanged = partition(rows, self.baseline, self.uid, self.sid)
        if unknown or not unchanged:
            self.first = self.first or "UNATTRIBUTED"
        # Keep stopping attributable instances even when unrelated evidence fails.
        for row in owned:
            key = tuple(row["token"])
            if key in self.known and identity(row) != self.known[key]:
                self.first = self.first or "INSTANCE_CHANGED"
                continue
            self.known[key] = identity(row)
            try:
                if self.now() - began < 0.25:
                    self.kernel.send(row, signal.SIGTERM)
                elif row["status"] != 4:  # SSTOP; freeze before rescanning births.
                    self.kernel.send(row, signal.SIGSTOP)
                else:
                    self.kernel.send(row, signal.SIGKILL)
            except RuntimeError as error:
                self.first = self.first or str(error)
        return not owned and not unknown and unchanged and self.first is None

    def finish(self, deadline):
        began, empty = self.now(), 0
        while self.now() <= deadline:
            empty = empty + 1 if self.step(began) else 0
            if empty == 2:
                rows = self.kernel.scan(self.uid)
                if partition(rows, self.baseline, self.uid, self.sid) != ([], [], True):
                    empty = 0
                    continue
                return {"clear": True, "inventory_digest": digest([identity(x) for x in rows])}
            time.sleep(0.02)
        raise RuntimeError(self.first or "CLEANUP_TIMEOUT")


def validate_plan(plan):
    fields = "schema binding token base_sha policy_digest identity_digest uid gid baseline site_digest source_tree source_digest go_archive_digest program_digest".split()
    need(set(plan) == set(fields) and plan["schema"] == 1 and plan["base_sha"] == BASE, "PLAN")
    token = plan["token"]
    need(set(token) == set("task_id candidate_key generation tested_sha tree command_id image_digest input_digest lease_digest issued_at expires_at".split()) and
         all(hex64(token[key]) for key in ("task_id", "candidate_key", "image_digest", "input_digest", "lease_digest")), "TOKEN")
    need(token["tested_sha"] == HEAD and token["command_id"] in COMMANDS and
         isinstance(token["generation"], int) and token["generation"] > 0, "CANDIDATE")
    # Same JSON byte order as policy.mjs digest(token), retained by connector.
    need(hashlib.sha256(json.dumps(token, separators=(",", ":")).encode()).hexdigest() == plan["binding"], "BINDING")
    for key in "binding policy_digest identity_digest site_digest source_digest go_archive_digest program_digest".split():
        need(hex64(plan[key]), "DIGEST")
    need(plan["go_archive_digest"] == GO_ARCHIVE and plan["source_tree"] == token["tree"] and
         plan["source_digest"] == token["input_digest"], "INPUT")
    need(type(plan["uid"]) is int and type(plan["gid"]) is int and plan["uid"] > 0 and plan["gid"] > 0, "IDENTITY")
    issued, hard = stamp(token["issued_at"]), stamp(token["expires_at"])
    need(0 <= time.time() * 1000 - issued < 90000 and hard - issued == 21600000, "DEADLINE")


def stamp(value):
    from datetime import datetime
    return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)


def source_hash(root):
    def tree(path):
        entries = []
        for child in path.iterdir():
            st = child.lstat()
            need(st.st_uid == 0 and not st.st_mode & 0o222 and not child.is_symlink(), "SOURCE_MODE")
            if child.is_dir():
                mode, value, sort = b"40000", tree(child), child.name + "/"
            else:
                need(child.is_file(), "SOURCE_TYPE")
                data = child.read_bytes()
                value = hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).digest()
                mode, sort = (b"100755" if st.st_mode & 0o111 else b"100644"), child.name
            entries.append((os.fsencode(sort), mode + b" " + os.fsencode(child.name) + b"\0" + value))
        data = b"".join(value for _, value in sorted(entries))
        return hashlib.sha1(b"tree " + str(len(data)).encode() + b"\0" + data).digest()
    return tree(root).hex()


def sandbox_profile(root):
    # Deny network, Mach/XPC lookup, user homes and arbitrary file writes by default.
    q = json.dumps(str(root))
    executables = " ".join(f"(literal {json.dumps(path)})" for path in (*SYSTEM_TOOLS, *SYSTEM_ALIASES))
    return f'''(version 1) (deny default)
    (allow process-fork sysctl-read)
    (allow process-exec {executables} (subpath "{root}/source")
      (subpath "{root}/go") (subpath "{root}/writable"))
    (allow process-info* signal (target same-sandbox))
    (allow file-read* (subpath "/System/Library") (subpath "/usr/lib")
      (subpath "/usr/share") (subpath "/bin") (subpath "/usr/bin")
      (subpath "/dev") (subpath {q}))
    (allow file-write* (subpath "{root}/writable") (literal "/dev/null"))'''


def child_exec(root, plan, gate):
    os.setsid()
    os.setgroups([])
    os.setgid(plan["gid"])
    os.setuid(plan["uid"])
    need(os.getuid() == os.geteuid() == plan["uid"] and not os.getgroups(), "DROP")
    need(os.read(gate, 1) == b"1", "PERMIT")
    os.close(gate)
    sandbox = C.CDLL("/usr/lib/libsandbox.1.dylib", use_errno=True)
    sandbox.sandbox_init.argtypes = [C.c_char_p, C.c_uint64, C.POINTER(C.c_char_p)]
    sandbox.sandbox_init.restype = C.c_int
    error = C.c_char_p()
    need(sandbox.sandbox_init(sandbox_profile(root).encode(), 0, C.byref(error)) == 0, "SANDBOX")
    cwd, args = COMMANDS[plan["token"]["command_id"]]
    args = list(args)
    if args[0] == "go/bin/go":
        args[0] = str(root / args[0])
    os.chdir(root / "source" / cwd)
    writable = root / "writable"
    env = {"PATH": f"{root}/go/bin:/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(writable / "home"),
           "TMPDIR": str(writable / "tmp"), "GOCACHE": str(writable / "cache"), "GOPATH": str(writable / "go"),
           "GOENV": "off", "GOWORK": "off", "GOTOOLCHAIN": "local", "GOPROXY": "off", "GOSUMDB": "off",
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "LANG": "C", "TZ": "UTC"}
    fd = os.open("/dev/null", os.O_RDWR)
    for number in range(3):
        os.dup2(fd, number)
    for name in os.listdir("/dev/fd"):
        number = int(name)
        if number > 2:
            try:
                os.close(number)
            except OSError as error:
                need(error.errno == errno.EBADF, "DESCRIPTOR_CLOSE")
    os.execve(args[0], args, env)


def fence(root, plan, cause, at, monotonic_at=None):
    stop = root / "stop.json"
    try:
        try:
            create_record(stop, {"binding": plan["binding"], "cause": cause, "at": at,
                                 "monotonic_at": time.monotonic() if monotonic_at is None else monotonic_at})
        except FileExistsError:
            pass
    finally:
        (root / "permit").unlink(missing_ok=True)
    return read_json(stop)


def cleanup_deadline(stop, wall=lambda: time.time() * 1000, monotonic=time.monotonic):
    return min(stop["monotonic_at"] + 120, monotonic() + max(0, (stop["at"] + 120000 - wall()) / 1000))


class LeaseClock:
    def __init__(self, token, wall=lambda: time.time() * 1000, monotonic=time.monotonic):
        self.wall, self.monotonic = wall, monotonic
        self.last = stamp(token["issued_at"])
        self.hard = stamp(token["expires_at"])
        self.hard_mono = monotonic() + max(0, (self.hard - wall()) / 1000)
        self.until_mono = monotonic() + max(0, (self.last + 90000 - wall()) / 1000)

    def update(self, beat):
        need(type(beat) is int and self.last <= beat <= self.wall(), "CONTROL")
        # An arriving renewal cannot revive an already expired permission.
        expired = self.wall() >= min(self.last + 90000, self.hard) or self.monotonic() >= min(self.until_mono, self.hard_mono)
        if beat > self.last and not expired:
            self.until_mono = min(self.hard_mono, self.monotonic() + max(0, (beat + 90000 - self.wall()) / 1000))
            self.last = beat
        return expired or self.wall() >= min(self.last + 90000, self.hard) or self.monotonic() >= min(self.until_mono, self.hard_mono)


def lease_stop(root, plan, clock):
    if (root / "stop.json").exists():
        stop = read_json(root / "stop.json")
        need(stop["binding"] == plan["binding"], "FENCE")
        return stop
    control = read_json(root / "control.json")
    need(set(control) == {"binding", "heartbeat", "revoked"} and control["binding"] == plan["binding"] and
         type(control["revoked"]) is bool, "CONTROL")
    expired = clock.update(control["heartbeat"])
    at = min(clock.last + 90000, clock.hard)
    if control["revoked"] or expired or not (root / "permit").exists():
        cause = "CANCELLED" if control["revoked"] else "TIMEOUT" if at == clock.hard else "MISSING"
        original = min(clock.until_mono, clock.hard_mono, clock.monotonic()) if expired else clock.monotonic()
        return fence(root, plan, cause, min(at, int(clock.wall())), original)
    return None


def send_message(connection, message):
    connection.sendall(message + b"\n")


def receive_message(connection):
    message = bytearray()
    while len(message) <= 1024:
        byte = connection.recv(1)
        if not byte:
            need(not message, "TRUNCATED_CONTROL")
            return b""
        if byte == b"\n":
            return bytes(message)
        message.extend(byte)
    raise RuntimeError("CONTROL_SIZE")


def observe(root, plan, connection, baseline):
    kernel = Darwin()
    for tool in SYSTEM_TOOLS:
        need(not protected(tool).stat().st_mode & 0o6000, "SETUGID_TOOL")
    for alias, target in SYSTEM_ALIASES.items():
        info = Path(alias).lstat()
        protected(Path(alias).parent, True)
        need(info.st_uid == 0 and Path(alias).is_symlink() and
             str(Path(alias).resolve()) == target, "TOOL_ALIAS")
    connection.settimeout(5)
    message = json.loads(receive_message(connection))
    sid = message["sid"]
    reaper = Reaper(kernel, plan["uid"], sid, baseline)
    need(partition(kernel.scan(plan["uid"]), baseline, plan["uid"], sid)[1:] == ([], True), "OBSERVER_BASELINE")
    send_message(connection, b"READY")
    clock = LeaseClock(plan["token"])
    while True:
        ready, _, _ = select.select([connection], [], [], 0.1)
        if ready:
            message = receive_message(connection)
            if message == b"CLEAN" or not message:
                stop = fence(root, plan, "SUPERVISOR", int(time.time() * 1000))
                break
            need(message == b"PING", "OBSERVER_PROTOCOL")
            send_message(connection, b"ALIVE")
        try:
            stop = lease_stop(root, plan, clock)
        except Exception:
            stop = fence(root, plan, "WITNESS", int(time.time() * 1000))
        if stop:
            break
    deadline = cleanup_deadline(stop)
    proof = reaper.finish(deadline)
    if message == b"":
        # A lost supervisor cannot produce two-reader approval. Still remove
        # the task's writable state after our own process reclamation.
        shutil.rmtree(root / "writable", ignore_errors=False)
    proof.update(binding=plan["binding"], at=int(time.time() * 1000), role="observer")
    create_record(root / "observer.json", proof)


def run(root):
    need(os.getuid() == os.geteuid() == 0 and sys.platform == "darwin" and platform.machine() == "arm64", "PLATFORM")
    root = protected(root, True)
    need(root.parent == PREFIX and hex64(root.name), "SLOT")
    plan, approval, site = read_json(root / "plan.json"), read_json(root / "approval.json"), read_json(root / "site.json")
    validate_plan(plan)
    need(plan["binding"] == root.name and approval == {"plan_digest": digest(plan), "program_digest": plan["program_digest"],
         "site_digest": plan["site_digest"]} and digest(site) == plan["site_digest"], "APPROVAL")
    need(set(site) == {"identity_digest", "exclusive_until", "evidence"} and site["identity_digest"] == plan["identity_digest"] and
         stamp(site["exclusive_until"]) >= stamp(plan["token"]["expires_at"]), "SITE")
    required = {"exclusive_identity", "no_external_starters", "protected_services", "sandbox_denials", "spi_cross_uid", "protected_probe"}
    need(set(site["evidence"]) == required and all(hex64(x) for x in site["evidence"].values()), "SITE_EVIDENCE")
    need(hashlib.sha256(protected(__file__).read_bytes()).hexdigest() == plan["program_digest"], "PROGRAM")
    need(source_hash(protected(root / "source", True)) == plan["source_tree"], "SOURCE")
    need(hashlib.sha256(protected(root / "go.tar.gz").read_bytes()).hexdigest() == GO_ARCHIVE, "GO_ARCHIVE")
    # Sealed tool tree is compared with the prefetched official archive before use.
    import tarfile
    with tarfile.open(root / "go.tar.gz", "r:gz") as archive:
        members = archive.getmembers()
        expected = set()
        for item in members:
            need(item.name.startswith("go/") and ".." not in Path(item.name).parts and (item.isfile() or item.isdir()), "GO_MEMBER")
            dest = protected(root / item.name, item.isdir())
            expected.add(dest.relative_to(root).as_posix().rstrip("/"))
            need(not dest.stat().st_mode & 0o222, "TOOL_MODE")
            if item.isfile():
                need(dest.read_bytes() == archive.extractfile(item).read(), "TOOL_BYTES")
        actual = {p.relative_to(root).as_posix() for p in (root / "go").rglob("*")} | {"go"}
        need(actual == expected, "TOOL_EXTRA")
    kernel = Darwin()
    baseline = kernel.scan(plan["uid"])
    need([identity(x) for x in baseline] == [identity(x) for x in plan["baseline"]], "BASELINE_CHANGED")
    create_record(root / "claimed.json", {"binding": plan["binding"], "issued_at": plan["token"]["issued_at"]})
    create_record(root / "permit", {"binding": plan["binding"]})
    writable = root / "writable"
    writable.mkdir(mode=0o711)
    for name in ("home", "tmp", "cache", "go"):
        path = writable / name
        path.mkdir(mode=0o700)
        os.chown(path, plan["uid"], plan["gid"])
    supervisor, observer = socket.socketpair()
    observer_pid = os.fork()
    if observer_pid == 0:
        supervisor.close()
        try:
            os.setsid()
            observe(root, plan, observer, baseline)
            os._exit(0)
        except Exception:
            fence(root, plan, "SUPERVISOR", int(time.time() * 1000))
            os._exit(1)
    observer.close()
    read_gate, write_gate = os.pipe()
    pid = os.fork()
    if pid == 0:
        supervisor.close()
        os.close(write_gate)
        try:
            child_exec(root, plan, read_gate)
        except Exception:
            os._exit(125)
    os.close(read_gate)
    supervisor.settimeout(5)
    stop, status = None, None
    started = int(time.time() * 1000)
    try:
        # Child is still blocked; audit both endpoints before releasing permission.
        sid = None
        for _ in range(100):
            current = kernel.read(pid)
            if current and current["sid"] == pid and current["uid"] == current["ruid"] == plan["uid"]:
                sid = pid
                break
            time.sleep(0.01)
        need(sid is not None, "START_HANDSHAKE")
        send_message(supervisor, json.dumps({"sid": sid}).encode())
        need(receive_message(supervisor) == b"READY", "OBSERVER")
        clock = LeaseClock(plan["token"])
        stop = lease_stop(root, plan, clock)
        need(not stop, "FENCED")
        os.write(write_gate, b"1")
        while not stop:
            waited, result = os.waitpid(pid, os.WNOHANG)
            if waited:
                status = result
                stop = fence(root, plan, "WITHDRAWN", int(time.time() * 1000))
                break
            stop = lease_stop(root, plan, clock)
            send_message(supervisor, b"PING")
            need(receive_message(supervisor) == b"ALIVE", "OBSERVER")
            time.sleep(0.1)
    except Exception:
        stop = fence(root, plan, "SUPERVISOR", int(time.time() * 1000))
    finally:
        os.close(write_gate)
        try:
            send_message(supervisor, b"CLEAN")
        except OSError:
            pass
        supervisor.close()  # EOF independently fences the observer.
    need(sid is not None, "UNCLAIMED_START")
    deadline = cleanup_deadline(stop)
    reaper = Reaper(kernel, plan["uid"], sid, baseline)
    # Reap our leader while iterating; zombies are never treated as disappeared.
    while time.monotonic() <= deadline:
        if status is None:
            waited, result = os.waitpid(pid, os.WNOHANG)
            if waited:
                status = result
        if reaper.step(deadline - 120) and (root / "observer.json").exists():
            break
        time.sleep(0.02)
    primary = reaper.finish(deadline)
    independent = read_json(root / "observer.json")
    need(independent["clear"] and independent["binding"] == plan["binding"] and
         independent["inventory_digest"] == primary["inventory_digest"], "DOUBLE_READ")
    waited, result = os.waitpid(observer_pid, os.WNOHANG)
    while not waited and time.monotonic() < deadline:
        time.sleep(0.01)
        waited, result = os.waitpid(observer_pid, os.WNOHANG)
    need(waited == observer_pid and os.WIFEXITED(result) and os.WEXITSTATUS(result) == 0, "OBSERVER_EXIT")
    shutil.rmtree(writable)
    need(not writable.exists() and not (root / "permit").exists(), "WRITE_RESIDUE")
    proof = {"schema": 1, "kind": "native-processes", "binding": plan["binding"], "generation": plan["token"]["generation"],
             "tested_sha": HEAD, "policy_digest": plan["policy_digest"], "identity_digest": plan["identity_digest"],
             "supervisor_digest": digest(primary), "observer_digest": digest(independent),
             "primary": primary,
             "started_at": started, "verified_at": int(time.time() * 1000), "stop": stop,
             "exit_code": os.WEXITSTATUS(status) if status is not None and os.WIFEXITED(status) else None,
             "signal": os.WTERMSIG(status) if status is not None and os.WIFSIGNALED(status) else None,
             "processes_clear": True, "writes_removed": True, "permit_removed": True}
    need(proof["verified_at"] <= stop["at"] + 120000, "CLEANUP_TIMEOUT")
    create_record(root / "processes.json", proof)
    # This is not a passing test receipt or launchd/service removal evidence.
    print(json.dumps({"binding": plan["binding"], "evidence_digest": digest(proof), "reason": "PROBE_AND_RETIREMENT_REQUIRED"}))


if __name__ == "__main__":
    try:
        need(len(sys.argv) == 2, "ARGUMENTS")
        run(Path(sys.argv[1]))
    except Exception as failure:
        # Never print OS errors, paths, tokens, UIDs, task output, or tracebacks.
        print(json.dumps({"outcome": "STOP", "reason": str(failure) if type(failure) is RuntimeError else "NATIVE_UNKNOWN"}))
        sys.exit(1)
