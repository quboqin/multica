#!/usr/bin/env python3
"""One approved Darwin task; no shell API, PID kill fallback, or task output."""
import ctypes as C
import errno
import hashlib
import json
import fcntl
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


def immutable_input(source, expected):
    data = source.read(512 * 1024 ** 2 + 1)
    need(len(data) <= 512 * 1024 ** 2 and hashlib.sha256(data).hexdigest() == expected, "PACKAGE")
    return data


def package_members(archive):
    members = archive.getmembers()
    need(len(members) <= 60000 and sum(m.size for m in members) <= 1024 ** 3, "SIZE")
    metadata = {"plan.json", "site.json", "approval.json", "control.json", "go.tar.gz", "native-supervisor.py",
                "native-helper.py", "native-client.py", "runtime.json", "access.json"}
    names = set()
    for item in members:
        path = Path(item.name)
        need(not path.is_absolute() and path.as_posix() == item.name.rstrip("/") and ".." not in path.parts and
             item.name not in names and (item.isfile() or item.isdir()) and
             (item.name in metadata and item.isfile() or path.parts[0] in ("source", "go")), "MEMBER")
        names.add(item.name)
    need(metadata <= names, "PACKAGE_FILES")
    return members


def program_bytes(data, expected, loaded):
    need(hashlib.sha256(data).hexdigest() == expected and data == loaded, "LOADED_PROGRAM")


def tool_digest():
    tools = {path: hashlib.sha256(protected(path).read_bytes()).hexdigest() for path in SYSTEM_TOOLS}
    for path, target in SYSTEM_ALIASES.items():
        need(Path(path).resolve() == Path(target), "TOOL_ALIAS")
        tools[path] = tools[target]
    return digest({"go_archive": GO_ARCHIVE, "system": tools})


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
            C.set_errno(0)
            capacity = self.proc.proc_listpids(flavor, uid, None, 0)
            error = C.get_errno()
            need(error == 0 and 0 <= capacity < 4 * 65536, "ENUMERATION")
            buf = (C.c_int * (capacity // 4 + 256))()
            C.set_errno(0)
            size = self.proc.proc_listpids(flavor, uid, buf, C.sizeof(buf))
            error = C.get_errno()
            need(error == 0 and 0 <= size < C.sizeof(buf) and size % 4 == 0, "ENUMERATION")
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


def validate_plan(plan, approved, fresh=True):
    fields = "schema binding token base_sha policy_digest identity_digest uid gid baseline site_digest source_tree source_digest go_archive_digest program_digest".split()
    need(set(plan) == set(fields) and plan["schema"] == 1, "PLAN")
    token = plan["token"]
    need(set(token) == set("task_id candidate_key generation tested_sha tree command_id image_digest input_digest lease_digest issued_at expires_at".split()) and
         all(hex64(token[key]) for key in ("task_id", "candidate_key", "image_digest", "input_digest", "lease_digest")), "TOKEN")
    need(set(approved) == {"tested_sha", "tree", "base_sha", "command_id", "input_digest", "policy_digest"} and
         all(isinstance(approved[k], str) and len(approved[k]) == 40 and all(c in "0123456789abcdef" for c in approved[k]) and approved[k] != "0"*40 for k in ("tested_sha", "tree", "base_sha")) and
         all(token[k] == approved[k] for k in ("tested_sha", "tree", "command_id", "input_digest")) and
         plan["base_sha"] == approved["base_sha"] and plan["policy_digest"] == approved["policy_digest"], "APPROVED_CANDIDATE")
    need(token["command_id"] in COMMANDS and
         isinstance(token["generation"], int) and token["generation"] > 0, "CANDIDATE")
    # Same JSON byte order as policy.mjs digest(token), retained by connector.
    need(hashlib.sha256(json.dumps(token, separators=(",", ":")).encode()).hexdigest() == plan["binding"], "BINDING")
    for key in "binding policy_digest identity_digest site_digest source_digest go_archive_digest program_digest".split():
        need(hex64(plan[key]), "DIGEST")
    need(plan["go_archive_digest"] == GO_ARCHIVE and plan["source_tree"] == token["tree"] and
         plan["source_digest"] == token["input_digest"], "INPUT")
    need(type(plan["uid"]) is int and type(plan["gid"]) is int and plan["uid"] > 0 and plan["gid"] > 0, "IDENTITY")
    issued, hard = stamp(token["issued_at"]), stamp(token["expires_at"])
    need(0 <= time.time() * 1000 - issued and (not fresh or time.time()*1000-issued < 90000) and hard-issued == 21600000, "DEADLINE")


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
    ; libignition opens only the root vnode as its openat anchor before main.
    (allow file-read-data (literal "/"))
    (allow file-write* (subpath "{root}/writable") (literal "/dev/null"))'''


def child_exec(root, plan, gate, error_fd=None):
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
        if number > 2 and number != error_fd:
            try:
                os.close(number)
            except OSError as error:
                need(error.errno == errno.EBADF, "DESCRIPTOR_CLOSE")
    os.execve(args[0], args, env)


def fence(root, plan, cause, at, monotonic_at=None):
    stop = root / "stop.json"
    # Separate privileged readers may discover an older authenticated stop.
    # Serialize the minimum; a later discovery cannot reset either deadline.
    fd = os.open(root / "stop.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        row = {"binding": plan["binding"], "cause": cause, "at": at,
               "monotonic_at": time.monotonic() if monotonic_at is None else monotonic_at}
        previous = read_json(stop) if stop.exists() else None
        if previous is None:
            create_record(stop, row)
        elif at < previous["at"]:
            row["monotonic_at"] = min(row["monotonic_at"], previous["monotonic_at"])
            temp = root / "stop.next"
            create_record(temp, row)
            os.replace(temp, stop)
            parent = os.open(root, os.O_RDONLY)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)
    finally:
        try:
            (root / "permit").unlink(missing_ok=True)
        finally:
            os.close(fd)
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


def lease_stop(root, plan, clock, require_permit=True):
    if (root / "stop.json").exists():
        stop = read_json(root / "stop.json")
        need(stop["binding"] == plan["binding"], "FENCE")
        return stop
    control = read_json(root / "control.json")
    need(set(control) == {"binding", "heartbeat", "stop"} and control["binding"] == plan["binding"], "CONTROL")
    if control["stop"] is not None:
        stop = control["stop"]
        need(set(stop) == {"binding", "cause", "at"} and stop["binding"] == plan["binding"] and
             stop["cause"] in ("WITNESS", "MISSING", "TIMEOUT", "SUPERVISOR", "AUTHORITY_UNAVAILABLE", "WITHDRAWN", "CANCELLED", "ISOLATION", "PREPARATION", "TEST", "PASS") and
             type(stop["at"]) is int and stamp(plan["token"]["issued_at"]) <= stop["at"] <= clock.wall(), "FENCE")
        return fence(root, plan, stop["cause"], stop["at"], clock.monotonic() - max(0, (clock.wall() - stop["at"]) / 1000))
    expired = clock.update(control["heartbeat"])
    at = min(clock.last + 90000, clock.hard)
    if expired or require_permit and not (root / "permit").exists():
        cause = "TIMEOUT" if at == clock.hard else "MISSING"
        original = min(clock.until_mono, clock.hard_mono, clock.monotonic()) if expired else clock.monotonic()
        return fence(root, plan, cause, min(at, int(clock.wall())), original)
    return None


def utc(value):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(value / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def seal_wait(root, plan, started, status, exec_success):
    anchor = time.monotonic()
    ended = int(time.time() * 1000)
    need(exec_success and (os.WIFEXITED(status) or os.WIFSIGNALED(status)), "WAIT")
    runtime = read_json(root / "runtime.json")
    scope = plan["token"]["command_id"]
    cwd, argv = COMMANDS[scope]
    public = ["bash", "scripts/install.test.sh"] if scope == "install-v1" else ["go", *argv[1:]]
    code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else None
    sig = os.WTERMSIG(status) if os.WIFSIGNALED(status) else None
    timed = ended > stamp(plan["token"]["expires_at"])
    token = plan["token"]
    record = {k: token[k] for k in ("task_id", "generation", "tested_sha", "input_digest", "lease_digest", "image_digest")}
    record.update(kind="native-exec-wait-v1", schema=1, os="darwin", arch="arm64", os_version=runtime["os_version"],
                  bash_version=runtime["bash_version"], go_version="1.27.4", cwd=cwd, argv=public,
                  started_at=utc(started), finished_at=utc(ended), collected_at=utc(int(time.time()*1000)),
                  duration_ms=ended-started, exit_code=code, signal=sig, timed_out=timed,
                  reason="PASS" if code == 0 and sig is None and not timed else "TEST",
                  execution_policy=runtime["execution_policy"], tools_digest=runtime["tools_digest"],
                  approval_digest=digest(read_json(root / "approval.json")),
                  executable="/bin/bash" if scope == "install-v1" else str(root / "go/bin/go"), exec_success=True, waited=True)
    record["evidence_digest"] = digest(record)
    need(stamp(record["collected_at"]) <= ended + 5000, "SEAL_TIMEOUT")
    create_record(root / "execution.json", record)
    # Publication requires a separate completion attestation. The socket must
    # not expose a valid-looking frame while its data write is still pending.
    completed = int(time.time()*1000)
    need(completed <= ended+5000 and time.monotonic()-anchor <= 5, "SEAL_TIMEOUT")
    create_record(root / "wait-seal.json", {"record_digest": digest(record), "completed_at": utc(completed)})
    return record


def read_run(root):
    record = read_json(root / "execution.json")
    seal = read_json(root / "wait-seal.json")
    need(set(seal) == {"record_digest", "completed_at"} and seal["record_digest"] == digest(record) and
         stamp(record["collected_at"]) <= stamp(seal["completed_at"]) <= stamp(record["finished_at"])+5000, "SEAL")
    return {**record, "collected_at": seal["completed_at"], "evidence_digest": digest([record, seal])}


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
    validate_plan(plan, approval["candidate"])
    need(plan["binding"] == root.name and set(approval) == {"plan_digest", "program_digest", "site_digest", "candidate"} and
         approval["plan_digest"] == digest(plan) and approval["program_digest"] == plan["program_digest"] and
         approval["site_digest"] == plan["site_digest"] and digest(site) == plan["site_digest"], "APPROVAL")
    need(set(site) == {"identity_digest", "exclusive_until", "evidence"} and site["identity_digest"] == plan["identity_digest"] and
         stamp(site["exclusive_until"]) >= stamp(plan["token"]["expires_at"]), "SITE")
    required = {"exclusive_identity", "no_external_starters", "protected_services", "sandbox_denials", "spi_cross_uid"}
    need(set(site["evidence"]) == required and all(hex64(x) for x in site["evidence"].values()), "SITE_EVIDENCE")
    need(hashlib.sha256(protected(__file__).read_bytes()).hexdigest() == plan["program_digest"], "PROGRAM")
    runtime = read_json(root / "runtime.json")
    need(tool_digest() == runtime["tools_digest"] == runtime["isolation"]["tools_digest"] and
         runtime["os_version"] == platform.mac_ver()[0], "ACTUAL_TOOLS")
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
    create_record(root / "execution-phase.json", {"binding": plan["binding"], "observer_may_exist": True})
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
    until = time.monotonic()+1
    while time.monotonic() < until:
        instance = kernel.read(observer_pid)
        if instance and instance["sid"] == observer_pid:
            break
        time.sleep(0.005)
    else:
        raise RuntimeError("OBSERVER_INSTANCE")
    create_record(root / "observer-instance.json", {"binding": plan["binding"], "instance": instance})
    read_gate, write_gate = os.pipe()
    error_read, error_write = os.pipe()
    pid = os.fork()
    if pid == 0:
        supervisor.close()
        os.close(write_gate)
        os.close(error_read)
        try:
            child_exec(root, plan, read_gate, error_write)
        except Exception:
            os.write(error_write, b"EXEC_FAILED")
            os._exit(125)
    os.close(read_gate)
    os.close(error_write)
    supervisor.settimeout(5)
    stop, status, executed = None, None, False
    exec_queue = select.kqueue()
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
        create_record(root / "session.json", {"sid": sid, "binding": plan["binding"], "instance": current})
        send_message(supervisor, json.dumps({"sid": sid}).encode())
        need(receive_message(supervisor) == b"READY", "OBSERVER")
        clock = LeaseClock(plan["token"])
        stop = lease_stop(root, plan, clock)
        need(not stop, "FENCED")
        exec_queue.control([select.kevent(pid, filter=select.KQ_FILTER_PROC,
                           flags=select.KQ_EV_ADD | select.KQ_EV_ENABLE,
                           fflags=select.KQ_NOTE_EXEC | select.KQ_NOTE_EXIT)], 0, 0)
        os.write(write_gate, b"1")
        ready, _, _ = select.select([error_read], [], [], 5)
        need(ready and os.read(error_read, 64) == b"", "EXEC_FAILED")
        events = exec_queue.control(None, 2, 5)
        need(any(event.ident == pid and event.fflags & select.KQ_NOTE_EXEC and
                 not event.flags & select.KQ_EV_ERROR for event in events), "EXEC_UNPROVEN")
        executed = True
        create_record(root / "started.json", {"binding": plan["binding"], "started_at": utc(started), "exec_success": True})
        while not stop:
            waited, result = os.waitpid(pid, os.WNOHANG)
            if waited:
                status = result
                seal_wait(root, plan, started, status, executed)
                stop = fence(root, plan, "WITHDRAWN", int(time.time() * 1000))
                break
            stop = lease_stop(root, plan, clock)
            send_message(supervisor, b"PING")
            need(receive_message(supervisor) == b"ALIVE", "OBSERVER")
            time.sleep(0.1)
    except Exception:
        stop = fence(root, plan, "SUPERVISOR", int(time.time() * 1000))
    finally:
        exec_queue.close()
        os.close(write_gate)
        os.close(error_read)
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
                if executed and not (root / "execution.json").exists():
                    seal_wait(root, plan, started, status, executed)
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
             "tested_sha": plan["token"]["tested_sha"], "policy_digest": plan["policy_digest"], "identity_digest": plan["identity_digest"],
             "supervisor_digest": digest(primary), "observer_digest": digest(independent),
             "primary": primary,
             "started_at": started, "verified_at": int(time.time() * 1000), "stop": stop,
             "exit_code": os.WEXITSTATUS(status) if status is not None and os.WIFEXITED(status) else None,
             "signal": os.WTERMSIG(status) if status is not None and os.WIFSIGNALED(status) else None,
             "processes_clear": True, "writes_removed": True, "permit_removed": True}
    need(proof["verified_at"] <= stop["at"] + 120000, "CLEANUP_TIMEOUT")
    create_record(root / "processes.json", proof)
    # This is not a passing test receipt or launchd/service removal evidence.
    print(json.dumps({"binding": plan["binding"], "evidence_digest": digest(proof), "reason": "RETIREMENT_REQUIRED"}))


if __name__ == "__main__":
    try:
        need(len(sys.argv) == 2, "ARGUMENTS")
        run(Path(sys.argv[1]))
    except Exception as failure:
        # Never print OS errors, paths, tokens, UIDs, task output, or tracebacks.
        print(json.dumps({"outcome": "STOP", "reason": str(failure) if type(failure) is RuntimeError else "NATIVE_UNKNOWN"}))
        sys.exit(1)
