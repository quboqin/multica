"""Portable authenticated IPC logic. No Darwin operations or real keys."""
import hashlib
import hmac
import importlib.util
import json
from pathlib import Path
import tempfile
import subprocess
import time
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("helper", Path(__file__).with_name("native-helper.py"))
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
spec = importlib.util.spec_from_file_location("prepare", Path(__file__).with_name("native-prepare.py"))
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class HelperProtocol(unittest.TestCase):
    def test_staged_but_unprepared_service_still_has_an_independent_lease_clock(self):
        with tempfile.TemporaryDirectory() as directory:
            subject = self.subject(Path(directory))
            subject.plan, subject.clock = {}, Mock()
            subject.fault = lambda: None
            with patch.object(helper.n, "lease_stop", return_value=None) as clock:
                subject.sweep()
                clock.assert_called_once_with(subject.root, subject.plan, subject.clock, require_permit=False)
            subject.readonly = True
            with self.assertRaisesRegex(RuntimeError, "READ_ONLY"):
                subject.sweep()

    def test_registration_is_not_readiness_both_authenticated_endpoints_must_reply(self):
        with patch.object(prepare.n, "protected", side_effect=lambda path: path), patch.object(prepare.subprocess, "run") as run, patch.object(prepare.time, "sleep"):
            run.side_effect = [subprocess.CalledProcessError(1, "synthetic"), Mock(stdout="null"), Mock(stdout="null")]
            prepare.wait_ready(["primary", "independent"])
            self.assertEqual(run.call_count, 3)
            self.assertEqual([call.args[0][-1] for call in run.call_args_list], ["primary", "primary", "independent"])
            run.side_effect = None
            run.return_value = Mock(stdout='{"cause":"CANCELLED"}')
            with self.assertRaisesRegex(RuntimeError, "FENCED"):
                prepare.wait_ready(["primary", "independent"])

    def subject(self, root):
        subject = helper.Helper.__new__(helper.Helper)
        subject.root, subject.readonly, subject.binding = root, False, "a"*64
        subject.token = {"expires_at": helper.n.utc(int(time.time()*1000)+60000)}
        subject.access = {"manager": {"uid": 61298, "gid": 61298, "deployment": "b"*64, "key": "c"*64}}
        return subject

    def test_one_use_connection_challenge_binds_role_kernel_peer_deployment_and_lease(self):
        with tempfile.TemporaryDirectory() as directory:
            subject = self.subject(Path(directory))
            challenge = "d"*64
            request = dict(role="manager", deployment="b"*64, binding="a"*64, challenge=challenge, operation="prepare", args={})
            def check(row, actual=(61298, 61298), ch=challenge):
                raw = json.dumps(row)
                mac = hmac.new(bytes.fromhex("c"*64), ("request\n"+raw).encode(), hashlib.sha256).hexdigest()
                return subject.authenticate(row, mac, raw, ch, actual)
            for change in ({"binding": "e"*64}, {"deployment": "e"*64}, {"challenge": "e"*64}):
                with self.assertRaisesRegex(RuntimeError, "PEER"):
                    check({**request, **change})
            for actual in ((0, 61298), (61298, 0)):
                with self.assertRaisesRegex(RuntimeError, "PEER"):
                    check(request, actual)
            self.assertEqual(check(request), bytes.fromhex("c"*64))
            with self.assertRaises(FileExistsError):
                check(request)

    def test_prepare_is_inert_and_observer_cannot_execute(self):
        with tempfile.TemporaryDirectory() as directory:
            subject = self.subject(Path(directory))
            subject.readonly = True
            with patch.object(helper.os, "fork") as fork:
                for operation in ("prepare", "execute", "poll", "revoke", "retire"):
                    with self.assertRaisesRegex(RuntimeError, "READ_ONLY"):
                        subject.dispatch(operation, {})
                fork.assert_not_called()
            subject.readonly = False
            subject.plan = {"token": subject.token}
            subject.runtime = {"isolation": {"kind": "native-v1"}}
            subject.fault = lambda: None
            with patch.object(helper.n, "read_json", return_value={"candidate": {}}), patch.object(helper.n, "validate_plan"), patch.object(helper.os, "fork") as fork:
                prepared = subject.dispatch("prepare", {"token": subject.token})
                self.assertEqual(prepared["binding"], subject.binding)
                self.assertFalse((subject.root / "executed.json").exists())
                fork.assert_not_called()

    def test_only_real_running_poll_updates_heartbeat(self):
        with tempfile.TemporaryDirectory() as directory:
            subject = self.subject(Path(directory))
            subject.plan, subject.clock = {}, Mock()
            subject.fault = lambda: None
            (subject.root / "started.json").write_text("{}")
            with patch.object(helper.n, "read_json", return_value={"heartbeat": 0}), patch.object(helper.n, "lease_stop", return_value=None), patch.object(helper, "replace") as save:
                self.assertEqual(subject.dispatch("read", {"token": subject.token})["state"], "running")
                save.assert_not_called()
                subject.dispatch("poll", {"token": subject.token})
                self.assertGreater(save.call_args.args[2]["heartbeat"], 0)
                subject.fault = lambda: {"cause": "CANCELLED"}
                with self.assertRaisesRegex(RuntimeError, "FENCED"):
                    subject.dispatch("poll", {"token": subject.token})
                self.assertEqual(save.call_count, 1)


if __name__ == "__main__":
    unittest.main()
