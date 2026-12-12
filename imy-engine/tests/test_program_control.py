"""How IMY runs a program and ends it: a time-out stops what the program started too, Ctrl+C
reaches the program once, Ctrl+Z gives the terminal back, and the terminal is left as it was.

The terminal tests run IMY on a pseudo-terminal, where the keys go through the kernel's
line discipline exactly as they do at a real one.
"""

from __future__ import annotations

import os
import select
import signal
import subprocess
import sys
import textwrap
import time
from pathlib import Path

import pytest
from typer.testing import CliRunner

from conftest import write
from imy.cli import app
from imy.languages import resolve_language
from imy.repo_injector import run_in_repo
from imy.runner import BuildArtifact, Toolchain, exit_status, start_program
from imy.workspace import Workspace

posix_only = pytest.mark.skipif(os.name != "posix" or not hasattr(os, "tcsetpgrp"), reason="process groups and terminals")


def running_with(marker: str) -> list[int]:
    """Processes whose command line holds ``marker`` (read from /proc)."""
    found = []
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/cmdline", "rb") as handle:
                command = handle.read()
            with open(f"/proc/{name}/stat", "rb") as handle:
                state = handle.read().rsplit(b")", 1)[1].split()[0]
        except OSError:
            continue
        if marker.encode() in command and state not in (b"Z", b"X"):
            found.append(int(name))
    return found


def python_program(tmp: Path, code: str) -> tuple[BuildArtifact, Workspace]:
    workspace = Workspace(tmp)
    workspace.ensure()
    path = write(workspace.build / "prog.py", textwrap.dedent(code))
    return BuildArtifact(path=path, language=resolve_language("python"), run_dir=tmp, folder=workspace.build), workspace


@posix_only
@pytest.mark.skipif(not Path("/proc").is_dir(), reason="reads /proc")
class TestTimeOut:
    def test_what_the_program_started_is_stopped_with_it(self, tmp_path: Path) -> None:
        marker = f"imy-timeout-probe-{os.getpid()}"
        artifact, workspace = python_program(tmp_path, f"""
            import subprocess, sys, time
            subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)", "{marker}"])
            time.sleep(120)
        """)
        try:
            started = time.monotonic()
            outcome = start_program(Toolchain(run=[sys.executable, str(artifact.path)]), artifact, workspace, timeout=1.0)
            assert outcome.exit_code == 124 and outcome.timed_out
            assert time.monotonic() - started < 10
            time.sleep(0.3)
            assert running_with(marker) == []
        finally:
            for pid in running_with(marker):
                os.kill(pid, signal.SIGKILL)

    def test_a_program_that_ignores_the_request_to_stop_is_made_to(self, tmp_path: Path) -> None:
        artifact, workspace = python_program(tmp_path, """
            import signal, time
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            time.sleep(120)
        """)
        started = time.monotonic()
        outcome = start_program(Toolchain(run=[sys.executable, str(artifact.path)]), artifact, workspace, timeout=0.5)
        assert outcome.timed_out and time.monotonic() - started < 10

    def test_inject_run_stops_its_command_and_what_it_started(self, tmp_path: Path) -> None:
        marker = f"imy-inject-probe-{os.getpid()}"
        script = write(tmp_path / "slow.py", f"""import subprocess, sys, time
subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)", "{marker}"])
time.sleep(120)
""")
        try:
            assert run_in_repo(tmp_path, f"{sys.executable} {script}", timeout=1.0) == 124
            time.sleep(0.3)
            assert running_with(marker) == []
        finally:
            for pid in running_with(marker):
                os.kill(pid, signal.SIGKILL)


class TestExitCodes:
    def test_a_program_ended_by_a_signal_ends_as_a_shell_says_it(self, tmp_path: Path) -> None:
        assert exit_status(-15) == 143 and exit_status(-11) == 139 and exit_status(3) == 3
        if os.name != "posix":
            return
        artifact, workspace = python_program(tmp_path, """
            import os, signal
            os.kill(os.getpid(), signal.SIGTERM)
        """)
        outcome = start_program(Toolchain(run=[sys.executable, str(artifact.path)]), artifact, workspace)
        assert outcome.exit_code == 143

    def test_timeout_and_detach_together_are_refused(self, tmp_path: Path) -> None:
        write(tmp_path / "hello.imy", '# ("prints a greeting on the screen")\nshow ("hi")\n')
        result = CliRunner().invoke(app, ["run", str(tmp_path / "hello.imy"), "--detach", "--timeout", "5"])
        assert result.exit_code != 0 and "--timeout" in result.stderr and "--detach" in result.stderr


DRIVER = """
import os, sys, termios
sys.path[:0] = {paths!r}
from pathlib import Path
from imy.languages import resolve_language
from imy.runner import BuildArtifact, Toolchain, start_program
from imy.workspace import Workspace
work = Path({work!r})
workspace = Workspace(work)
workspace.ensure()
program = Path({program!r})
artifact = BuildArtifact(path=program, language=resolve_language("python"), run_dir=work, folder=workspace.build)
before = termios.tcgetattr(0)
outcome = start_program(Toolchain(run=[sys.executable, str(program), *sys.argv[1:]]), artifact, workspace, timeout={timeout})
after = termios.tcgetattr(0)
print("IMY-EXIT", outcome.exit_code, "SETTINGS-KEPT", before == after, "IN-FRONT", os.tcgetpgrp(0) == os.getpgrp(), flush=True)
"""


def at_a_terminal(tmp: Path, program: str, *, timeout: float | None = None, keys: list[tuple[str, bytes]] = (), args: list[str] = ()) -> tuple[str, int]:
    """Run start_program in a child on a pseudo-terminal; send each key once its output says the word before it."""
    import pty

    source = write(tmp / "program.py", textwrap.dedent(program))
    driver = write(tmp / "driver.py", DRIVER.format(paths=sys.path, work=str(tmp), program=str(source), timeout=timeout))
    pid, master = pty.fork()
    if pid == 0:
        os.execv(sys.executable, [sys.executable, str(driver), *args])
    output = b""
    waiting = list(keys)
    deadline = time.monotonic() + 30
    status = None
    while time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], 0.1)
        if ready:
            try:
                chunk = os.read(master, 4096)
            except OSError:
                chunk = b""
            if not chunk:
                break
            output += chunk
        while waiting and waiting[0][0].encode() in output:
            os.write(master, waiting.pop(0)[1])
        done, status = os.waitpid(pid, os.WNOHANG)
        if done and not ready:
            break
    else:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        pytest.fail("IMY did not end at the terminal: " + output.decode(errors="replace"))
    if status is None or not done:
        _, status = os.waitpid(pid, 0)
    os.close(master)
    return output.decode(errors="replace"), os.waitstatus_to_exitcode(status)


@posix_only
class TestAtATerminal:
    def test_ctrl_c_reaches_the_program_once_and_its_own_handling_finishes(self, tmp_path: Path) -> None:
        saved = tmp_path / "saved.txt"
        text, code = at_a_terminal(tmp_path, f"""
            import time
            print("READY", flush=True)
            try:
                while True:
                    time.sleep(0.1)
            except KeyboardInterrupt:
                time.sleep(0.5)
                open({str(saved)!r}, "w").write("saved")
                print("SAVED", flush=True)
        """, keys=[("READY", b"\x03")])
        assert saved.read_text() == "saved", text
        assert "IMY-EXIT 0" in text and "SETTINGS-KEPT True" in text and "IN-FRONT True" in text and code == 0

    def test_the_terminal_gets_its_settings_back_after_a_time_out(self, tmp_path: Path) -> None:
        text, code = at_a_terminal(tmp_path, """
            import sys, time, tty
            tty.setraw(sys.stdin.fileno())
            print("RAW", flush=True)
            time.sleep(120)
        """, timeout=1.5)
        assert "IMY-EXIT 124" in text and "SETTINGS-KEPT True" in text and "IN-FRONT True" in text, text

    def test_ctrl_z_never_leaves_imy_waiting_on_a_stopped_program(self, tmp_path: Path) -> None:
        text, code = at_a_terminal(tmp_path, """
            import time
            print("READY", flush=True)
            for _ in range(30):
                time.sleep(0.1)
            print("FINISHED", flush=True)
        """, keys=[("READY", b"\x1a")])
        assert "FINISHED" in text and "IMY-EXIT 0" in text and "IN-FRONT True" in text, text


@posix_only
class TestWithoutATerminal:
    def test_an_interrupt_to_the_whole_group_is_not_passed_on_a_second_time(self, tmp_path: Path) -> None:
        saved = tmp_path / "saved.txt"
        program = write(tmp_path / "program.py", f"""import time
try:
    while True:
        time.sleep(0.1)
except KeyboardInterrupt:
    time.sleep(0.5)
    open({str(saved)!r}, "w").write("saved")
""")
        driver = write(tmp_path / "driver.py", DRIVER.replace("before = termios.tcgetattr(0)", "before = None").replace(
            "after = termios.tcgetattr(0)", "after = None").replace(
            'print("IMY-EXIT", outcome.exit_code, "SETTINGS-KEPT", before == after, "IN-FRONT", os.tcgetpgrp(0) == os.getpgrp(), flush=True)',
            'print("IMY-EXIT", outcome.exit_code, flush=True)',
        ).format(paths=sys.path, work=str(tmp_path), program=str(program), timeout=None))
        proc = subprocess.Popen([sys.executable, str(driver)], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        time.sleep(1.5)
        os.killpg(proc.pid, signal.SIGINT)  # what a terminal's Ctrl+C does to a group that shares it
        out, _ = proc.communicate(timeout=30)
        assert saved.exists(), out
        assert "IMY-EXIT 0" in out
