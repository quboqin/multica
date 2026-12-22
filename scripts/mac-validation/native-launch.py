#!/usr/bin/env python3
"""Operator's foreground launcher; one FD3 grant for one pinned bootstrap."""
import json
import os
from pathlib import Path
import select
import ssl
import subprocess
import sys
import time
import urllib.request


def protected(path):
    p = Path(path)
    if not p.is_absolute() or p.resolve() != p:
        raise RuntimeError("PATH")
    for item in (p, *p.parents):
        info = item.lstat()
        if info.st_uid != 0 or info.st_mode & 0o022 or item.is_symlink():
            raise RuntimeError("OWNER")
    return p


def request(config, route, packet):
    context = ssl.create_default_context(cafile=str(protected(config["ca"])))
    context.load_cert_chain(str(protected(config["cert"])), str(protected(config["private_key"])))
    if not config["url"].startswith("https://"):
        raise RuntimeError("TLS")
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            raise RuntimeError("REDIRECT")
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=context))
    wire = urllib.request.Request(config["url"].rstrip("/")+route, data=json.dumps(packet).encode(), headers={"Content-Type": "application/json"})
    with opener.open(wire, timeout=15) as response:
        result = json.loads(response.read(65537))
    if not result["ok"]:
        raise RuntimeError("DENIED")
    return result["value"]


def launch(config, role, action, arguments):
    identity = config["roles"][role]
    if identity["uid"] <= 0 or identity["gid"] <= 0:
        raise RuntimeError("ROLE")
    root = Path("/Library/MulticaMac")
    read, write = os.pipe()
    if read != 3:
        os.close(read)
        os.close(write)
        raise RuntimeError("FD3_BUSY")
    child = None
    try:
        child = subprocess.Popen([str(protected(root / "node")), str(protected(root / "bootstrap.mjs")), role, action, *arguments],
                                 user=identity["uid"], group=identity["gid"], extra_groups=[], cwd=root,
                                 env={"PATH": "/usr/bin:/bin", "LANG": "C", "TZ": "UTC"},
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, pass_fds=(read,))
        os.close(read)
        read = None
        data = bytearray()
        until = time.monotonic()+15
        while b"\n" not in data:
            ready, _, _ = select.select([child.stdout], [], [], max(0, until-time.monotonic()))
            if not ready or len(data) > 65536:
                raise RuntimeError("BOOTSTRAP_CHALLENGE")
            byte = os.read(child.stdout.fileno(), 1)
            if not byte:
                raise RuntimeError("BOOTSTRAP_EXIT")
            data.extend(byte)
        packet = json.loads(data)
        if packet["role"] != role or packet["actual"]["uid"] != identity["uid"] or packet["operation"] != {"action": action, "args": arguments}:
            raise RuntimeError("INVOCATION")
        grant = json.dumps(request(config, "/grant", packet)).encode()
        with os.fdopen(write, "wb") as control:
            write = None
            control.write(grant)
        # A serving manager intentionally keeps this explicit foreground job.
        # No shell, arbitrary command, secret environment or candidate output.
        output, _ = child.communicate()
        if len(output) > 65536:
            raise RuntimeError("RESULT_SIZE")
        if child.returncode != 0:
            raise RuntimeError("COMMAND_REFUSED")
        print(json.dumps(json.loads(output), separators=(",", ":")))
    finally:
        for fd in (read, write):
            if fd is not None:
                os.close(fd)
        if child and child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


if __name__ == "__main__":
    try:
        if os.geteuid() != 0 or sys.platform != "darwin":
            raise RuntimeError("ADMIN")
        config = json.loads(protected(sys.argv[1]).read_bytes())
        if config.get("state") != "provisioned":
            raise RuntimeError("UNPROVISIONED")
        if sys.argv[2] == "control":
            print(json.dumps(request(config, "/control", {"action": sys.argv[3], "sha": config["approved_sha"],
                             "subject": None if sys.argv[3] in ("manual", "pr42") else sys.argv[4]})))
        else:
            launch(config, sys.argv[2], sys.argv[3], sys.argv[4:])
    except Exception:
        print("NATIVE_LAUNCH_DENIED", file=sys.stderr)
        sys.exit(1)
