"""Linux-only event and idle behavior. No controller device is opened."""
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch


@unittest.skipUnless(sys.platform == "linux", "requires the Linux bridge")
class BridgeTests(unittest.TestCase):
    def setUp(self):
        import gamepad_bridge
        self.bridge = gamepad_bridge
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.pause = self.folder / "state.json.paused"

    def test_parent_exit_releases_paused_bridge(self):
        import subprocess
        import select
        # The stand-in parent exits without the shell trap. A pipe held by
        # the waiting child must close before the timeout, with no pad access.
        child = """
from pathlib import Path
import sys, gamepad_bridge as bridge
bridge.follow_parent()
print("armed", flush=True)
bridge.wait_for_resume(Path(sys.argv[1]))
"""
        parent = """
import subprocess,sys
subprocess.Popen([sys.executable, '-B', '-c', sys.argv[1], sys.argv[2]], stdin=subprocess.DEVNULL)
sys.stdin.read()
"""
        self.pause.touch()
        with subprocess.Popen([sys.executable, "-B", "-c", parent, child, str(self.pause)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
            try:
                self.assertTrue(select.select([proc.stdout], [], [], 3)[0])
                self.assertEqual(proc.stdout.readline(), b"armed\n")
                proc.stdin.close()
                self.assertEqual(proc.wait(timeout=3), 0)
                self.assertTrue(select.select([proc.stdout], [], [], 3)[0])
                self.assertEqual(proc.stdout.read(1), b"")
            finally:
                self.pause.unlink(missing_ok=True)
                proc.stdin.close()

    def test_wakes_on_rename_or_removal_without_polling(self):
        before = len(os.listdir("/proc/self/fd"))
        for action in ("delete", "rename", "already-resumed") * 4:
            if action != "already-resumed":
                self.pause.touch()
            done = threading.Event()
            def run():
                self.bridge.wait_for_resume(self.pause)
                done.set()
            thread = threading.Thread(target=run, daemon=True)
            thread.start()
            if action != "already-resumed":
                self.assertFalse(done.wait(.05))
                # Unrelated files can cause a wakeup but may not resume input.
                other = self.folder / "state.tmp"
                other.touch()
                other.unlink()
                self.assertFalse(done.wait(.01))
                if action == "delete":
                    self.pause.unlink()
                else:
                    self.pause.replace(self.folder / "old")
            self.assertTrue(done.wait(.4))
            thread.join(1)
        self.assertEqual(len(os.listdir("/proc/self/fd")), before)

    def test_fallback_recovers_when_creation_of_watch_fails(self):
        self.pause.touch()
        with patch("ctypes.CDLL") as lib, patch("time.sleep", side_effect=lambda _: self.pause.unlink()) as wait:
            lib.return_value.inotify_init1.return_value = -1
            self.bridge.wait_for_resume(self.pause)
            wait.assert_called_once_with(.5)

    def test_publishes_edges_and_heartbeat_not_duplicate_events(self):
        b = self.bridge
        output = self.folder / "state.json"
        joystick = self.folder / "js0"
        samples = [0, 0, 1, 1, 0, 0, 0, 0, 0, 0]
        joystick.write_bytes(b"".join(b.EVENT.pack(0, value, 1, 0) for value in samples))
        def ioctl(_fd, _, array):
            if len(array) == 512:
                array[0], array[1] = 304, 305
        def ticks():
            for i in range(12):
                yield i * .15
                yield i * .15
        published = []
        with patch.object(Path, "glob", return_value=[joystick]), patch.object(b.fcntl, "ioctl", ioctl), \
             patch.object(b.select, "select", return_value=(True, None, None)), \
             patch.object(b.time, "monotonic", side_effect=ticks()), \
             patch.object(b.time, "sleep", side_effect=SystemExit), \
             patch.object(Path, "replace", lambda p, dest: published.append(b.json.loads(p.read_text())["buttons"][0])):
            with self.assertRaises(SystemExit):
                b.run(output)
        self.assertEqual(published, [False, True, False, False])
