"""Synthetic foreground child only; no launcher privileges or actual grants."""
import contextlib
import datetime
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import unittest

spec = importlib.util.spec_from_file_location("release_launcher", Path(__file__).with_name("native-launch.py"))
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class ReleaseLauncher(unittest.TestCase):
    def exercise(self, records, good=True):
        until = (datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(seconds=5)).isoformat()
        args = ["a"*40, "v0.10.1", until]
        ready = {"ready": True, "head": args[0], "tag": args[1], "until": until}
        wire = "".join(json.dumps(ready if r == "ready" else r)+"\n" for r in records)
        child = subprocess.Popen([sys.executable, "-c", "import sys;sys.stdout.write(sys.argv[1]);sys.stdout.flush()", wire], stdout=subprocess.PIPE)
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                if good:
                    result = launcher.release_output(child, args)
                    self.assertEqual(json.loads(result), {"phase": "complete", "complete": True})
                else:
                    with self.assertRaises(RuntimeError):
                        launcher.release_output(child, args)
            if good:
                self.assertEqual(json.loads(out.getvalue()), ready)
        finally:
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=2)
            child.stdout.close()

    def test_preflight_ready_and_final_are_distinct(self):
        self.exercise(["ready", {"phase": "complete", "complete": True}])

    def test_missing_final_is_not_success(self):
        self.exercise(["ready"], False)

    def test_untrusted_ready_is_not_printed(self):
        self.exercise([{"ready": True, "head": "wrong"}], False)

    def test_extra_or_failed_final_is_refused(self):
        for result in [{"complete": False}, {"complete": True}, {"phase": "complete", "complete": True, "override": True}]:
            self.exercise(["ready", result], False)


if __name__ == "__main__":
    unittest.main()
