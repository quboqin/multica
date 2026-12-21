"""Portable logic tests only: no Darwin syscalls or candidate execution."""
import copy
import errno
import hashlib
import io
import json
import importlib.util
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import tarfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("native_supervisor", Path(__file__).with_name("native-supervisor.py"))
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


def process(pid=12, sid=10, pgid=12, uid=61298, version=1):
    return dict(pid=pid, sid=sid, pgid=pgid, uid=uid, ruid=uid, svuid=uid,
                token=[0, uid, 0, uid, 0, pid, 0, version], start=[1, 1], path="/bin/sleep", status=2)


class Kernel:
    def __init__(self, rows):
        self.rows, self.sent, self.denied = rows, [], False

    def scan(self, _uid):
        return copy.deepcopy(self.rows)

    def send(self, row, sig):
        if self.denied:
            raise RuntimeError("SIGNAL_DENIED")
        self.sent.append((row["pid"], row["token"][-1], sig))
        if sig == signal.SIGSTOP:
            for item in self.rows:
                if item["token"] == row["token"]:
                    item["status"] = 4
        if sig == signal.SIGKILL:
            self.rows = [item for item in self.rows if item["token"] != row["token"]]


class NativeSupervisor(unittest.TestCase):
    def test_final_candidate_is_external_and_wrong_sha_tree_base_or_input_is_rejected(self):
        now = int(native.time.time()*1000)
        token = {k: "a"*64 for k in ("task_id", "candidate_key", "image_digest", "input_digest", "lease_digest")}
        token.update(tested_sha="b"*40, tree="c"*40, generation=1, command_id="install-v1",
                     issued_at=native.utc(now), expires_at=native.utc(now+21600000))
        candidate = {k: token[k] for k in ("tested_sha", "tree", "command_id", "input_digest")}
        candidate.update(base_sha="d"*40, policy_digest="e"*64)
        plan = dict(schema=1, token=token, binding=hashlib.sha256(json.dumps(token, separators=(",", ":")).encode()).hexdigest(),
                    base_sha=candidate["base_sha"], policy_digest=candidate["policy_digest"], identity_digest="f"*64,
                    uid=61298, gid=61298, baseline=[], site_digest="a"*64, source_tree=token["tree"],
                    source_digest=token["input_digest"], go_archive_digest=native.GO_ARCHIVE, program_digest="b"*64)
        native.validate_plan(plan, candidate)
        for field in ("tested_sha", "tree", "base_sha", "input_digest"):
            wrong = {**candidate, field: "1"*len(candidate[field])}
            with self.assertRaisesRegex(RuntimeError, "APPROVED_CANDIDATE"):
                native.validate_plan(plan, wrong)

    def test_enumeration_clears_errno_at_each_call_and_accepts_real_empty(self):
        kernel = native.Darwin.__new__(native.Darwin)
        kernel.proc = Mock()
        def empty(*_args):
            self.assertEqual(native.C.get_errno(), 0)
            return 0
        kernel.proc.proc_listpids.side_effect = empty
        native.C.set_errno(errno.EACCES)
        self.assertEqual(kernel.scan(61298), [])
        self.assertEqual(kernel.proc.proc_listpids.call_count, 4)

    def test_each_zero_with_errno_is_unknown_not_empty(self):
        for failed in range(4):
            kernel = native.Darwin.__new__(native.Darwin)
            kernel.proc = Mock()
            calls = [0]
            def query(*_args):
                if calls[0] == failed:
                    native.C.set_errno(errno.EACCES)
                calls[0] += 1
                return 0
            kernel.proc.proc_listpids.side_effect = query
            with self.assertRaisesRegex(RuntimeError, "ENUMERATION"):
                kernel.scan(61298)

    def test_hash_and_unpack_retain_one_immutable_input_despite_replacement(self):
        class Replaced(io.BytesIO):
            def read(self, size=-1):
                result = super().read(size)
                self.seek(0)
                self.write(b"different replacement")
                return result
        original = b"approved immutable package"
        snapshot = native.immutable_input(Replaced(original), hashlib.sha256(original).hexdigest())
        self.assertEqual(io.BytesIO(snapshot).read(), original)
        with self.assertRaisesRegex(RuntimeError, "PACKAGE"):
            native.immutable_input(io.BytesIO(b"replacement"), hashlib.sha256(original).hexdigest())

    def test_missing_package_fields_and_loaded_program_swap_are_rejected(self):
        with tarfile.open(fileobj=io.BytesIO(), mode="w") as archive:
            archive.addfile(tarfile.TarInfo("plan.json"), io.BytesIO())
            with self.assertRaisesRegex(RuntimeError, "PACKAGE_FILES"):
                native.package_members(archive)
        original = b"reviewed supervisor bytes"
        expected = hashlib.sha256(original).hexdigest()
        native.program_bytes(original, expected, original)
        for data, loaded in ((b"replacement", original), (original, b"replacement")):
            with self.assertRaisesRegex(RuntimeError, "LOADED_PROGRAM"):
                native.program_bytes(data, expected, loaded)

    def test_authenticated_earlier_stop_wins_without_extending_either_clock(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            read = lambda path: json.loads(Path(path).read_bytes())
            with patch.object(native, "read_json", read):
                plan = {"binding": "a"*64}
                native.fence(root, plan, "WITHDRAWN", 100010, 100.01)
                stop = native.fence(root, plan, "CANCELLED", 100000, 100)
                self.assertEqual((stop["at"], stop["monotonic_at"], stop["cause"]), (100000, 100, "CANCELLED"))
                self.assertEqual(native.fence(root, plan, "WITNESS", 100020, 101), stop)

    def test_exec_wait_receipt_has_no_invented_cases_and_refuses_unproved_exec(self):
        token = {k: "a"*64 for k in ("task_id", "input_digest", "lease_digest", "image_digest")}
        token.update(generation=1, tested_sha="b"*40, command_id="install-v1", expires_at="1970-01-01T06:00:00.000Z")
        runtime = dict(os_version="27.3.0", bash_version="3.2.57", execution_policy="c"*64, tools_digest="d"*64)
        with patch.object(native, "read_json", side_effect=[runtime, {}]), patch.object(native.time, "time", return_value=100), patch.object(native, "create_record") as save:
            record = native.seal_wait(Path("/unused"), {"token": token}, 99000, 0, True)
            self.assertNotIn("cases", record)
            self.assertEqual(record["kind"], "native-exec-wait-v1")
            self.assertTrue(record["exec_success"] and record["waited"])
            self.assertEqual(record["argv"], ["bash", "scripts/install.test.sh"])
            self.assertEqual(record["reason"], "PASS")
            self.assertEqual(save.call_count, 2)
        with self.assertRaisesRegex(RuntimeError, "WAIT"):
            native.seal_wait(Path("/unused"), {"token": token}, 0, 0, False)
        with patch.object(native, "read_json", side_effect=[runtime, {}]), patch.object(native.time, "time", side_effect=[100, 105.001]):
            with self.assertRaisesRegex(RuntimeError, "SEAL_TIMEOUT"):
                native.seal_wait(Path("/unused"), {"token": token}, 99000, 0, True)
        with patch.object(native, "read_json", side_effect=[runtime, {}]), patch.object(native.time, "time", side_effect=[100, 100, 105.001]), patch.object(native, "create_record") as save:
            with self.assertRaisesRegex(RuntimeError, "SEAL_TIMEOUT"):
                native.seal_wait(Path("/unused"), {"token": token}, 99000, 0, True)
            self.assertEqual(save.call_count, 1)  # No valid completion seal after slow I/O.

    def test_private_control_frames_handle_fragmentation_and_eof(self):
        first, second = socket.socketpair()
        try:
            first.sendall(b"PI")
            first.sendall(b"NG\n")
            self.assertEqual(native.receive_message(second), b"PING")
            first.shutdown(socket.SHUT_WR)
            self.assertEqual(native.receive_message(second), b"")
        finally:
            first.close()
            second.close()

    def test_administrator_staging_refuses_low_privilege_before_writing(self):
        result = subprocess.run([sys.executable, str(Path(__file__).with_name("native-stage.py")),
                                 "/untrusted/package", "f" * 64], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("root-owned", result.stderr)

    def test_cleanup_keeps_original_monotonic_deadline_after_clock_change(self):
        stop = {"at": 100000, "monotonic_at": 100}
        self.assertEqual(native.cleanup_deadline(stop, wall=lambda: 1000, monotonic=lambda: 150), 220)
        self.assertEqual(native.cleanup_deadline(stop, wall=lambda: 221000, monotonic=lambda: 150), 150)

    def test_monotonic_heartbeat_survives_wall_clock_rollback(self):
        wall, mono = [0], [0]
        token = {"issued_at": "1970-01-01T00:00:00.000Z", "expires_at": "1970-01-01T06:00:00.000Z"}
        clock = native.LeaseClock(token, wall=lambda: wall[0], monotonic=lambda: mono[0])
        wall[0], mono[0] = 1000, 91
        self.assertTrue(clock.update(0))
        self.assertTrue(clock.update(1000))
        self.assertEqual(clock.last, 0)

    def test_renew_only_before_expiry_and_never_extend_hard_deadline(self):
        wall, mono = [0], [0]
        token = {"issued_at": "1970-01-01T00:00:00.000Z", "expires_at": "1970-01-01T00:02:00.000Z"}
        clock = native.LeaseClock(token, wall=lambda: wall[0], monotonic=lambda: mono[0])
        wall[0], mono[0] = 80000, 80
        self.assertFalse(clock.update(80000))
        self.assertEqual(clock.until_mono, 120)
        wall[0], mono[0] = 120000, 120
        self.assertTrue(clock.update(120000))
        with self.assertRaisesRegex(RuntimeError, "CONTROL"):
            clock.update(120001)

    def test_kernel_send_never_falls_back_after_instance_swap(self):
        kernel = native.Darwin.__new__(native.Darwin)
        kernel.proc = Mock()
        kernel.read = lambda _pid: process(version=2)
        with self.assertRaisesRegex(RuntimeError, "INSTANCE_CHANGED"):
            kernel.send(process(), signal.SIGTERM)
        kernel.proc.proc_signal_with_audittoken.assert_not_called()

    def test_original_group_empty_other_group_survives(self):
        kernel = Kernel([process(pgid=12)])
        reaper = native.Reaper(kernel, 61298, 10, [], now=lambda: 1)
        self.assertFalse(reaper.step(0))
        self.assertFalse(reaper.step(0))
        self.assertTrue(reaper.step(0))
        self.assertEqual([s[2] for s in kernel.sent], [signal.SIGSTOP, signal.SIGKILL])

    def test_refork_during_reaping_is_discovered(self):
        kernel = Kernel([process()])
        reaper = native.Reaper(kernel, 61298, 10, [], now=lambda: 1)
        reaper.step(0)
        kernel.rows.append(process(pid=13, pgid=13))
        reaper.step(0)
        reaper.step(0)
        self.assertTrue(reaper.step(0))
        self.assertEqual({s[0] for s in kernel.sent}, {12, 13})

    def test_preserve_baseline_and_do_not_kill_unknown_session(self):
        baseline = process(pid=4, sid=4)
        kernel = Kernel([baseline, process(), process(pid=14, sid=14)])
        reaper = native.Reaper(kernel, 61298, 10, [baseline], now=lambda: 1)
        self.assertFalse(reaper.step(0))
        self.assertEqual([s[0] for s in kernel.sent], [12])
        self.assertEqual(reaper.first, "UNATTRIBUTED")

    def test_reused_pid_is_a_new_instance_and_old_token_never_reused(self):
        kernel = Kernel([process()])
        reaper = native.Reaper(kernel, 61298, 10, [], now=lambda: 1)
        reaper.step(0)
        kernel.rows = [process(version=2)]
        reaper.step(0)
        self.assertEqual([s[1] for s in kernel.sent], [1, 2])

    def test_image_or_identity_drift_blocks_success(self):
        kernel = Kernel([process()])
        reaper = native.Reaper(kernel, 61298, 10, [], now=lambda: 1)
        reaper.step(0)
        kernel.rows[0]["path"] = "/other"
        reaper.step(0)
        self.assertEqual(len(kernel.sent), 1)
        self.assertEqual(reaper.first, "INSTANCE_CHANGED")

    def test_signal_rejection_keeps_first_failure(self):
        kernel = Kernel([process()])
        kernel.denied = True
        reaper = native.Reaper(kernel, 61298, 10, [], now=lambda: 1)
        reaper.step(0)
        kernel.rows.clear()
        self.assertFalse(reaper.step(0))
        self.assertEqual(reaper.first, "SIGNAL_DENIED")

    def test_baseline_service_disappearance_is_unknown(self):
        reaper = native.Reaper(Kernel([]), 61298, 10, [process(pid=4, sid=4)], now=lambda: 1)
        self.assertFalse(reaper.step(0))
        self.assertEqual(reaper.first, "UNATTRIBUTED")

    def test_term_precedes_freeze_and_kill(self):
        kernel = Kernel([process()])
        clock = [0]
        reaper = native.Reaper(kernel, 61298, 10, [], now=lambda: clock[0])
        reaper.step(0)
        clock[0] = 0.3
        reaper.step(0)
        reaper.step(0)
        self.assertEqual([s[2] for s in kernel.sent], [signal.SIGTERM, signal.SIGSTOP, signal.SIGKILL])

    def test_uid_union_and_new_session_remain_unknown(self):
        row = process()
        row["uid"] = 99
        self.assertEqual(native.partition([row], [], 61298, 10)[1], [row])
        row = process(sid=99)
        self.assertEqual(native.partition([row], [], 61298, 10)[1], [row])

    def test_sandbox_has_no_network_or_mach_delegation_allow(self):
        profile = native.sandbox_profile(Path("/sealed/task"))
        self.assertIn("(deny default)", profile)
        self.assertNotIn("allow network", profile)
        self.assertNotIn("allow mach", profile)
        self.assertEqual(set(native.COMMANDS), {"install-v1", "processtree-v1"})


if __name__ == "__main__":
    unittest.main()
