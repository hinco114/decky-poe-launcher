"""Run the actual selector in Bash against isolated Steam tool fixtures."""
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from manager import STEAM_SELECTION


@unittest.skipUnless(shutil.which("bash"), "Bash")
class SteamSelectionTests(unittest.TestCase):
    def select(self, *args):
        with tempfile.TemporaryDirectory(prefix="Steam Library ") as folder:
            root = Path(folder)
            for name in ("GE-Proton11-20/proton", "DW-Proton Latest/proton",
                         "CachyOS 11/proton", "steamrt64/steam-launch-wrapper", "steamrt64/reaper",
                         "SteamLinuxRuntime_4/_v2-entry-point"):
                path = root / name
                path.parent.mkdir(exist_ok=True)
                path.write_text("#!/bin/bash\nexit 99\n")
                path.chmod(0o700)
            (root / "SteamLinuxRuntime_empty/_v2-entry-point").mkdir(parents=True)
            body = r"""
set -e
base=$PWD
export STEAM_COMPAT_CLIENT_INSTALL_PATH="$PWD" POE_PROTON_PATH=default
slr_entry=sniper
args_in=()
for arg in "$@"; do args_in+=("${arg/#ROOT/$PWD}"); done
set -- --steam-command "${args_in[@]}"
exec() { echo forwarded; exit; }
""" + STEAM_SELECTION + '\nprintf "%s\\n" "$POE_PROTON_PATH" "$slr_entry" "$POE_PROTON_PINNED" "$#"'
            return subprocess.run(["bash", "-c", body, "test", *args], cwd=folder,
                                  text=True, capture_output=True)

    def test_selected_proton_and_runtime(self):
        for name in ("GE-Proton11-20", "DW-Proton Latest", "CachyOS 11"):
            result = self.select("~/.lsfg", "ROOT/SteamLinuxRuntime_4/_v2-entry-point", "--verb=run",
                                 "--", f"ROOT/{name}/proton", "waitforexitandrun", "/usr/bin/bash")
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = result.stdout.splitlines()
            self.assertTrue(lines[0].endswith(f"/{name}/proton"))
            self.assertTrue(lines[1].endswith("/SteamLinuxRuntime_4/_v2-entry-point"))
            self.assertEqual(lines[2:], ["1", "0"])

    def test_missing_tool_and_runtime_directory_fail_before_launch(self):
        for args in (["ROOT/Missing/proton", "run"],
                     ["ROOT/SteamLinuxRuntime_empty/_v2-entry-point", "ROOT/CachyOS 11/proton", "run"],
                     ["ROOT/CachyOS 11/proton", "invalid"]):
            self.assertEqual(self.select(*args, "/bin/bash").returncode, 64)

    def test_steam_alias_keeps_gamescope_wrapper(self):
        result = self.select("ROOT/./steamrt64/steam-launch-wrapper", "--oom-score-adjust", "900", "--",
                             "ROOT/./steamrt64/reaper", "SteamLaunch", "AppId=123", "--", "/bin/bash")
        self.assertEqual(result.stdout.strip(), "forwarded", result.stderr)
