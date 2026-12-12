#!/usr/bin/env python3
"""A tiny PTY relay so a real terminal program (Claude Code, Codex, a shell)
can run under Automa and stream to a browser.

    pty-relay.py <cols> <rows> -- <command> [args...]

- Keystrokes arrive on stdin (raw bytes) and go to the program's PTY.
- The program's output is written to stdout (raw bytes).
- Resize messages arrive on fd 3 as JSON lines: {"cols":120,"rows":40}\n
- The relay exits with the program's exit code (128+signal when it was killed).
- When Automa stops the session (SIGHUP or SIGTERM to the relay) or goes away
  (its end of stdin closes, or stdout breaks), the program and its process
  group get a hangup, and a kill after a short grace period: nothing is left
  running that nobody can see or stop.

No third-party packages: only the standard library, so it runs the same in
Termux and in a proot Debian container.
"""
import json
import os
import pty
import select
import signal
import stat
import struct
import sys
import termios
import time
import fcntl


def set_winsize(fd, cols, rows):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


# How long a program gets to end after a hangup before it is killed. Below the
# server's own two seconds before it kills the relay, so the relay always gets
# to kill what is left.
END_GRACE_SECONDS = 1.5


class Ended(Exception):
    """The relay was told to stop (SIGHUP or SIGTERM from the server)."""

    def __init__(self, signum):
        super().__init__(signum)
        self.signum = signum


def group_alive(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return False


def end_program(pid, master):
    """Ends the program and what it started in its process group: a hangup,
    then, past the grace period, a kill. The program used to outlive the
    relay (and Automa): it kept running with nobody reading it."""
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGPIPE):
        try:
            signal.signal(sig, signal.SIG_IGN)
        except (OSError, ValueError):
            pass
    try:
        os.close(master)
    except OSError:
        pass
    try:
        os.killpg(pid, signal.SIGHUP)
    except OSError:
        pass
    deadline = time.monotonic() + END_GRACE_SECONDS
    reaped = False
    while time.monotonic() < deadline:
        if not reaped:
            try:
                done, _ = os.waitpid(pid, os.WNOHANG)
                reaped = done != 0
            except ChildProcessError:
                reaped = True
        if reaped and not group_alive(pid):
            return
        time.sleep(0.05)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass
    if not reaped:
        try:
            os.waitpid(pid, 0)
        except OSError:
            pass


def is_pipe(fd):
    """Whether fd is open and a pipe or socket (what Automa's resize channel is)."""
    try:
        mode = os.fstat(fd).st_mode
    except OSError:
        return False
    return stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode)


def write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        view = view[written:]


def main():
    argv = sys.argv[1:]
    if len(argv) < 4 or argv[2] != "--":
        sys.stderr.write("usage: pty-relay.py <cols> <rows> -- <command> [args...]\n")
        return 2
    try:
        cols = max(1, min(1000, int(argv[0])))
        rows = max(1, min(1000, int(argv[1])))
    except ValueError:
        cols, rows = 80, 24
    command = argv[3:]

    # The resize side channel, absent when the parent did not open fd 3. Looked
    # for before the terminal is opened: without it, the terminal itself took
    # fd 3, and its output was read as resize messages and thrown away.
    control_fd = 3 if is_pipe(3) else -1

    pid, master = pty.fork()
    if pid == 0:
        # Child: become the program. A sane TERM so TUIs draw in colour. The
        # resize channel is Automa's, not the program's.
        if control_fd >= 0:
            try:
                os.close(control_fd)
            except OSError:
                pass
        os.environ.setdefault("TERM", "xterm-256color")
        try:
            os.execvp(command[0], command)
        except OSError as error:
            sys.stderr.write(f"could not start {command[0]}: {error}\n")
            os._exit(127)
        return 127

    def on_stop(signum, _frame):
        raise Ended(signum)

    signal.signal(signal.SIGHUP, on_stop)
    signal.signal(signal.SIGTERM, on_stop)

    set_winsize(master, cols, rows)
    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    control_buf = b""
    stdin_open = True
    # Keystrokes (a paste) the program's terminal has not taken yet. A write to
    # the terminal takes what fits (about 4 KB on Linux) and the rest used to
    # be dropped, so a long paste arrived cut and spliced.
    pending = b""
    # Automa is gone (its end of stdin closed, or stdout broken): end the program.
    server_gone = False

    for fd in (stdin_fd, master) + ((control_fd,) if control_fd >= 0 else ()):
        flags = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

    try:
        while True:
            # A closed pipe reads as ready forever: once stdin or the resize channel
            # ends it is no longer watched, or this loop would spin a CPU core.
            # While keystrokes wait, no more are read: Automa's pipe holds them.
            watch = [master] + ([stdin_fd] if stdin_open and not pending else []) + ([control_fd] if control_fd >= 0 else [])
            try:
                readable, writable, _ = select.select(watch, [master] if pending else [], [])
            except (InterruptedError, OSError):
                continue
            if master in readable:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    data = b""
                if not data:
                    break
                try:
                    write_all(stdout_fd, data)
                except OSError:
                    server_gone = True
                    break
            if pending and master in writable:
                try:
                    pending = pending[os.write(master, pending):]
                except BlockingIOError:
                    pass
                except OSError:
                    pending = b""
            if stdin_fd in readable:
                try:
                    data = os.read(stdin_fd, 65536)
                except BlockingIOError:
                    data = None
                except OSError:
                    data = b""
                if data:
                    try:
                        pending = data[os.write(master, data):]
                    except BlockingIOError:
                        pending = data
                    except OSError:
                        pending = b""
                elif data is not None:
                    # Automa keeps this pipe open for the whole session: its end
                    # closing means Automa stopped (or crashed).
                    stdin_open = False
                    server_gone = True
                    break
            if control_fd >= 0 and control_fd in readable:
                try:
                    chunk = os.read(control_fd, 4096)
                except BlockingIOError:
                    chunk = None
                except OSError:
                    chunk = b""
                if chunk == b"":
                    control_fd = -1
                elif chunk:
                    control_buf += chunk
                    while b"\n" in control_buf:
                        line, control_buf = control_buf.split(b"\n", 1)
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            message = json.loads(line)
                            set_winsize(master, int(message["cols"]), int(message["rows"]))
                        except (ValueError, KeyError, TypeError):
                            pass

        if server_gone:
            end_program(pid, master)
            return 128 + signal.SIGHUP

        try:
            _, status = os.waitpid(pid, 0)
        except OSError:
            return 0
    except Ended as ended:
        end_program(pid, master)
        return 128 + ended.signum
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return os.WEXITSTATUS(status)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
