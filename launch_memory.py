"""Apply a small-page policy only to the launcher process tree, never system-wide."""
import os
import sys


PR_SET_THP_DISABLE = 41
PR_GET_THP_DISABLE = 42
MARKER = "POE_LAUNCHER_THP_DISABLED"


def change_pages(disable):
    """Return True only when we changed the current process's own THP mode."""
    if sys.platform != "linux":
        return False
    try:
        import ctypes
        prctl = ctypes.CDLL(None).prctl
        # Keep a pre-existing full or except-advised opt-out intact.
        if prctl(PR_GET_THP_DISABLE, 0, 0, 0, 0) != (0 if disable else 1):
            return False
        return prctl(PR_SET_THP_DISABLE, int(disable), 0, 0, 0) == 0
    except (ImportError, OSError, AttributeError):
        return False


def watch_directory(folder):
    import ctypes
    libc = ctypes.CDLL(None)
    fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
    if fd < 0:
        raise OSError("inotify unavailable")
    if libc.inotify_add_watch(fd, os.fsencode(folder), 0x80) < 0:  # IN_MOVED_TO
        os.close(fd)
        raise OSError("cannot monitor handoff")
    return fd


def is_client(pid):
    import re
    # Wine can rename its main thread. Inspect only the executable argument,
    # never log or retain the command line (it may contain a login ticket).
    with open(f"/proc/{pid}/cmdline", "rb") as stream:
        args = stream.read(8192).split(b"\0", 2)
    if len(args) < 2:
        return False
    def basename(arg):
        return arg.strip(b'"').replace(b"\\", b"/").rsplit(b"/", 1)[-1].lower()
    name = basename(args[0])
    if re.fullmatch(rb"wine(?:64)?(?:-preloader)?", name) and len(args) == 3:
        name = basename(args[1])
    return bool(re.fullmatch(rb"pathofexile(?:2)?(?:_x64)?(?:_kg)?\.exe", name))


def pin_client(pid):
    # Pin the original Linux process, not a Wine PID or a reusable PID number.
    fd = os.pidfd_open(pid)
    try:
        if not is_client(pid) or readable(fd, timeout=0):
            raise ValueError("client no longer running")
        return fd
    except BaseException:
        os.close(fd)
        raise


def readable(*fds, timeout=None):
    # poll also handles file descriptors beyond select's FD_SETSIZE.
    import select
    poll = select.poll()
    for fd in fds:
        poll.register(fd, select.POLLIN)
    return {fd for fd, _ in poll.poll(timeout)}


def read_marker(path, limit):
    """Read only a small regular file without waiting for a writer."""
    import stat
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except OSError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            return None
        data = os.read(fd, limit + 1)
        return data if len(data) == info.st_size else None
    finally:
        os.close(fd)


def wait_for_commit(child, folder, events, stack):
    import re
    launcher = os.pidfd_open(child.pid)
    stack.callback(os.close, launcher)
    client = token = None

    @stack.callback
    def close_client():
        if client is not None:
            os.close(client)

    request = folder / "request"
    while True:
        ready = readable(events, launcher)
        if launcher in ready:
            if client is None:
                return None
            return client if read_marker(folder / "committed", 32) == token else None
        os.read(events, 65536)
        raw = read_marker(request, 43)
        if not raw:
            continue
        if not re.fullmatch(rb"[1-9][0-9]{0,9}(?: [0-9a-f]{32})?", raw):
            continue
        pid, _, ticket = raw.partition(b" ")
        if token == ticket:
            continue
        try:
            next_client = pin_client(int(pid))
        except (ValueError, OverflowError, OSError):
            # A patcher or a short-lived client can exit before we pin it.
            # Keep listening for the next game, without retaining failed PIDs.
            continue
        if client is not None:
            os.close(client)
        client, token = next_client, ticket
        if token:
            # A delayed acknowledgement cannot validate a later client.
            temporary = folder / "ready.tmp"
            with temporary.open("xb") as stream:
                stream.write(token)
            temporary.replace(folder / "ready")
        else:
            (folder / "ready").touch(exist_ok=False)


def session(command, folder, events, restored):
    import subprocess
    import time
    import contextlib
    env = dict(os.environ, POE_SLEEP_DIR=str(folder), POE_RETURN=str(restored),
               POE_HANDOFF_VERSION="2")
    child = subprocess.Popen(command, env=env)
    with contextlib.ExitStack() as stack:
        try:
            client = wait_for_commit(child, folder, events, stack)
        except (OSError, ValueError, OverflowError):
            return child.wait(), False
        if client is None:
            return child.wait(), False
        status = child.wait()
        # No periodic process scans. Steam still owns this foreground helper.
        readable(client)
        ended = time.time_ns() // 1000000
        time.sleep(3)
        pad = os.environ.get("POE_GAMEPAD_STATE")
        if pad and os.path.isabs(pad):
            try:
                os.unlink(pad + ".paused")
            except OSError:
                pass
        return status, ended


def lock_folder(folder):
    import fcntl
    fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except BaseException:
        os.close(fd)
        raise


def prune_abandoned(base):
    """Only reap this helper's private, unlocked, flat session directories."""
    import re
    import stat
    allowed = {"managed-v2", "request", "ready.tmp", "ready", "committed", "reports.json", "pid.tmp"}
    try:
        candidates = os.listdir(base)
    except OSError:
        return
    for name in candidates:
        if not re.fullmatch(r"\.poe-sleep-[a-z0-9_]{8}", name):
            continue
        folder = os.path.join(base, name)
        try:
            fd = lock_folder(folder)
            try:
                info = os.fstat(fd)
                if info.st_uid != os.getuid() or info.st_mode & 0o077:
                    continue
                files = set(os.listdir(fd))
                if "managed-v2" not in files or not files <= allowed:
                    continue
                if not all(stat.S_ISREG(os.stat(f, dir_fd=fd, follow_symlinks=False).st_mode)
                           for f in files):
                    continue
                for f in files - {"managed-v2"}:
                    os.unlink(f, dir_fd=fd)
                os.unlink("managed-v2", dir_fd=fd)
                os.rmdir(folder)
            finally:
                os.close(fd)
        except OSError:
            # A parallel live session holds its lock. Never interrupt launch.
            continue


def supervise(command, base):
    import tempfile
    from pathlib import Path
    restored = 0
    import contextlib
    with contextlib.ExitStack() as stack:
        try:
            prune_abandoned(base)
            work = stack.enter_context(tempfile.TemporaryDirectory(prefix=".poe-sleep-", dir=base))
            folder = Path(work)
            # Hosts without directory locks keep normal handoff, but opt out
            # of reclamation after an uncatchable Steam force-stop.
            try:
                lock = lock_folder(folder)
                stack.callback(os.close, lock)
                (folder / "managed-v2").touch(exist_ok=False)
            except OSError:
                pass
            events = watch_directory(folder)
        except (OSError, AttributeError):
            stack.close()
            return os.execv(command[0], command)
        try:
            while True:
                status, restored = session(command, folder, events, restored)
                if not restored:
                    return status
                for name in ("request", "ready", "committed"):
                    (folder / name).unlink(missing_ok=True)
        finally:
            os.close(events)


def run(mode, command):
    if mode not in ("launcher", "game") or not command or not os.path.isabs(command[0]):
        raise SystemExit(2)
    owned = os.environ.pop(MARKER, None) == "1"
    if mode == "launcher":
        if change_pages(True):
            os.environ[MARKER] = "1"
        base = os.environ.get("POE_LAUNCHER_BASE", "")
        if (sys.platform == "linux" and hasattr(os, "pidfd_open") and
                os.path.isabs(base) and len(command) >= 3 and command[1] == "run" and
                os.path.basename(command[2]) == "POE2 Unofficial Launcher.exe"):
            raise SystemExit(supervise(command, base))
    elif owned:
        # fork/exec inherits the launcher's mode. Restore it before starting
        # Proton, including for the patcher and any frame-generation children.
        change_pages(False)
    os.execv(command[0], command)


if __name__ == "__main__":
    run(sys.argv[1] if len(sys.argv) > 1 else "", sys.argv[2:])
