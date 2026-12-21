#!/usr/bin/env python3
"""Administrator's offline template builder. Never launches a candidate."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tarfile

spec = importlib.util.spec_from_file_location("native", Path(__file__).with_name("native-supervisor.py"))
n = importlib.util.module_from_spec(spec)
spec.loader.exec_module(n)


def package(config, destination):
    n.need(os.geteuid() == 0 and sys.platform == "darwin" and platform.machine() == "arm64", "ADMIN")
    n.need(config["reviewed"] is True and config["candidate"]["command_id"] in n.COMMANDS, "REVIEW")
    candidate = config["candidate"]
    source = n.protected(config["source"], True)
    n.need(n.source_hash(source) == candidate["tree"], "SOURCE_TREE")
    go = n.protected(config["go_archive"])
    go_bytes = go.read_bytes()
    n.need(hashlib.sha256(go_bytes).hexdigest() == n.GO_ARCHIVE, "GO_ARCHIVE")
    site = n.read_json(config["site"])
    n.need(set(site["evidence"]) == {"exclusive_identity", "no_external_starters", "protected_services", "sandbox_denials", "spi_cross_uid"} and
           all(n.hex64(value) for value in site["evidence"].values()), "REAL_SITE_EVIDENCE")
    tools_digest = n.tool_digest()
    programs = {"native-"+name+".py": n.protected(Path(__file__).with_name("native-"+name+".py")).read_bytes()
                for name in ("supervisor", "helper", "client")}
    hashes = {name: hashlib.sha256(data).hexdigest() for name, data in programs.items()}
    n.need(all(config["programs"][name] == value for name, value in hashes.items()), "REVIEWED_PROGRAMS")
    baseline = n.Darwin().scan(config["uid"])
    plan = {"schema": 1, "binding": None, "token": None, "base_sha": candidate["base_sha"], "policy_digest": candidate["policy_digest"],
            "identity_digest": site["identity_digest"], "uid": config["uid"], "gid": config["gid"], "baseline": baseline,
            "site_digest": n.digest(site), "source_tree": candidate["tree"], "source_digest": candidate["input_digest"],
            "go_archive_digest": n.GO_ARCHIVE, "program_digest": hashes["native-supervisor.py"]}
    version = subprocess.run(["/bin/bash", "--version"], capture_output=True, check=True, text=True).stdout.splitlines()[0].split()[3].split("(")[0]
    proof = {"kind": "native-v1", "image_digest": config["image_digest"], "host_arch": "arm64", "os": "darwin", "arch": "arm64",
             "os_version": platform.mac_ver()[0], "go_version": "1.27.4", "bash_version": version, "bsd_tools": True, "binding": None,
             "policy_digest": candidate["policy_digest"], "identity_digest": site["identity_digest"], "site_digest": n.digest(site),
             "supervisor": None, "observer": None, "offline": True, "private_user": True, "no_credentials": True, "fresh": True,
             "read_only": True, "no_delegation": True, "exclusive_identity": True, "clean_sentinel": True,
             "execution_policy": config["execution_policy"], "tools_digest": tools_digest}
    runtime = {"isolation": proof, "execution_policy": config["execution_policy"], "tools_digest": tools_digest,
               "os_version": proof["os_version"], "bash_version": version, "helper_digest": hashes["native-helper.py"], "client_digest": hashes["native-client.py"]}
    approval = {"candidate": candidate, "plan_digest": None, "site_digest": plan["site_digest"], "program_digest": plan["program_digest"]}
    n.protected(Path(destination).parent, True)
    with n.protected(Path(destination).parent, True).joinpath(Path(destination).name).open("xb") as output:
        os.fchmod(output.fileno(), 0o600)
        with tarfile.open(fileobj=output, mode="w") as archive:
            def add(name, data, mode=0o444):
                item = tarfile.TarInfo(name)
                item.mode, item.size = mode, len(data)
                archive.addfile(item, io.BytesIO(data))
            for name, data in {"plan.json": plan, "site.json": site, "approval.json": approval, "runtime.json": runtime, "access.json": {}, "control.json": {}}.items():
                add(name, json.dumps(data, separators=(",", ":")).encode(), 0o600)
            for name, data in programs.items():
                add(name, data, 0o600)
            add("go.tar.gz", go_bytes, 0o600)
            with tarfile.open(fileobj=io.BytesIO(go_bytes), mode="r:gz") as go_archive:
                for item in go_archive.getmembers():
                    n.need(item.name.startswith("go/") and ".." not in Path(item.name).parts and (item.isfile() or item.isdir()), "GO_MEMBER")
                    archive.addfile(item, go_archive.extractfile(item) if item.isfile() else None)
            for path in sorted(source.rglob("*")):
                if path.is_file():
                    add("source/"+path.relative_to(source).as_posix(), path.read_bytes(), 0o555 if path.stat().st_mode & 0o111 else 0o444)
        output.flush()
        os.fsync(output.fileno())
    return {"template_digest": hashlib.sha256(Path(destination).read_bytes()).hexdigest(), "tools_digest": tools_digest}


if __name__ == "__main__":
    try:
        config = n.read_json(sys.argv[1])
        print(json.dumps(package(config, sys.argv[2])))
    except Exception:
        print("NATIVE_PACKAGE_DENIED", file=sys.stderr)
        sys.exit(1)
