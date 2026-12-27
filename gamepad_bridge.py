"""Read Linux joystick input without grabbing the controller from Steam."""
import os
import sys

def follow_parent():
    # SIGKILL skips the wrapper's EXIT trap. Linux keeps this signal across
    # the unprivileged exec below, so the bridge cannot sleep indefinitely.
    parent = os.getppid()
    try:
        import ctypes
        import signal
        if ctypes.CDLL(None).prctl(1, signal.SIGTERM, 0, 0, 0) == 0:
            if os.getppid() != parent:
                raise SystemExit(0)
    except (AttributeError, ImportError, OSError):
        pass


if __name__ == "__main__":
    follow_parent()

# Re-exec once so the interpreter's own allocations also use small pages.
# The isolated child skips this branch and never starts another helper.
if __name__ == "__main__" and not sys.flags.isolated:
    try:
        from launch_memory import change_pages
        if change_pages(True):
            os.execv(sys.executable, [sys.executable, "-I", "-S", *sys.argv])
    except (ImportError, OSError):
        pass

import array
import fcntl
import json
from pathlib import Path
import select
import signal
import struct
import time

EVENT = struct.Struct("IhBB")
BUTTONS = {304: 0, 305: 1, 310: 4, 311: 5, 544: 12, 545: 13, 546: 14, 547: 15}


def wait_for_resume(paused):
    """Sleep on the private directory until the launcher removes its marker."""
    try:
        import ctypes
        libc = ctypes.CDLL(None)
        fd = libc.inotify_init1(os.O_CLOEXEC)
        if fd < 0:
            raise OSError("inotify unavailable")
        try:
            # Deletion and rename both resume input. Check after installing the
            # watch so a fast game exit can never strand the bridge asleep.
            mask = 0x200 | 0x40 | 0x400 | 0x800
            if libc.inotify_add_watch(fd, os.fsencode(paused.parent), mask) < 0:
                raise OSError("watch unavailable")
            while paused.exists():
                if not os.read(fd, 4096):
                    raise OSError("watch ended")
        finally:
            os.close(fd)
    except (ImportError, AttributeError, OSError):
        # Keep controller recovery available on systems without inotify.
        while paused.exists():
            time.sleep(0.5)


def run(output):
    temporary = output.with_suffix(".tmp")
    paused = output.with_suffix(".json.paused")
    while True:
        if paused.exists():
            output.unlink(missing_ok=True)
            wait_for_resume(paused)
            continue
        for device in sorted(Path("/dev/input").glob("js*")):
            if paused.exists():
                break
            try:
                with device.open("rb", buffering=0) as joystick:
                    axes = array.array("B", [0] * 64)
                    buttons = array.array("H", [0] * 512)
                    fcntl.ioctl(joystick, 0x80406A32, axes)
                    fcntl.ioctl(joystick, 0x84006A34, buttons)
                    if 304 not in buttons or 305 not in buttons:
                        continue
                    state = [False] * 16
                    sticks = [0.0, 0.0]
                    next_pause_check = 0.0
                    last_state = None
                    refresh = 0.0
                    while True:
                        now = time.monotonic()
                        if now >= next_pause_check:
                            if paused.exists():
                                break
                            next_pause_check = now + 0.25
                        readable, _, _ = select.select([joystick], [], [], 0.25)
                        if readable:
                            data = joystick.read(EVENT.size)
                            if len(data) != EVENT.size:
                                break
                            _, value, kind, index = EVENT.unpack(data)
                            kind &= 0x7F
                            if kind == 1 and buttons[index] in BUTTONS:
                                state[BUTTONS[buttons[index]]] = bool(value)
                            elif kind == 2 and index < len(axes):
                                axis = axes[index]
                                if axis in (0, 1):
                                    sticks[axis] = value / 32768
                                elif axis in (16, 17):
                                    negative, positive = (14, 15) if axis == 16 else (12, 13)
                                    state[negative], state[positive] = value < 0, value > 0
                        # main.ts drops samples after 1.5 seconds. Publish edges
                        # immediately, but do not rewrite idle/duplicate input.
                        snapshot = (tuple(state), tuple(sticks))
                        now = time.monotonic()
                        if snapshot != last_state or now >= refresh:
                            temporary.write_text(json.dumps({"buttons": state, "axes": sticks}))
                            temporary.replace(output)
                            last_state = snapshot
                            refresh = now + 0.65
            except OSError:
                pass
            output.unlink(missing_ok=True)
        if not paused.exists():
            time.sleep(1)


if __name__ == "__main__":
    output = Path(sys.argv[1])

    def stop(_signal, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    try:
        run(output)
    finally:
        output.with_suffix(".json.paused").unlink(missing_ok=True)
