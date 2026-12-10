from __future__ import annotations

import io
import threading
import time

import pytest
from rich.console import Console

from imy.cli import ImyConsoleOutput
from imy.progress import PLAIN_EVERY_SECONDS, PLAIN_FIRST_SECONDS, format_seconds, is_a_terminal, redraws, working


@pytest.mark.parametrize(
    "seconds, text",
    [(0, "0 s"), (0.4, "0 s"), (7.6, "8 s"), (59.4, "59 s"), (60, "1 min 00 s"), (65.2, "1 min 05 s"), (3725, "62 min 05 s"), (-3, "0 s")],
)
def test_seconds_are_short_enough_for_a_phone(seconds: float, text: str) -> None:
    assert format_seconds(seconds) == text


def test_piped_output_gets_the_timing_and_no_drawing() -> None:
    stream = io.StringIO()
    console = Console(file=stream, force_terminal=False)
    with working(console, "Compiling hello.imy") as elapsed:
        time.sleep(0.05)
        assert 0.04 <= elapsed() < 5
    assert stream.getvalue() == ""
    assert not [thread for thread in threading.enumerate() if thread.name == "imy-progress"]


def test_a_terminal_sees_the_label_and_the_ticker_stops() -> None:
    stream = io.StringIO()
    console = Console(file=stream, force_terminal=True, width=80)
    with working(console, "Compiling hello.imy", hint="free models often take a minute", hint_after=0.0) as elapsed:
        time.sleep(1.3)
        assert elapsed() >= 1.2
    shown = stream.getvalue()
    assert "Compiling hello.imy" in shown
    assert "1 s" in shown and "free models often take a minute" in shown
    assert not [thread for thread in threading.enumerate() if thread.name == "imy-progress"]


def test_an_error_inside_still_stops_the_ticker() -> None:
    console = Console(file=io.StringIO(), force_terminal=True, width=80)
    with pytest.raises(RuntimeError):
        with working(console, "Compiling"):
            raise RuntimeError("the model failed")
    assert not [thread for thread in threading.enumerate() if thread.name == "imy-progress"]


# App Studio (and an agent, and a log) reads IMY through a pipe. A compile on a free model can
# take minutes, and with nothing written all that time the run looked stuck.
def test_a_long_wait_in_a_pipe_says_it_is_alive_in_plain_lines() -> None:
    stream = io.StringIO()
    console = Console(file=stream, force_terminal=False, width=200)
    with working(console, "Compiling hello.imy → python with automa/free", hint="free models often take a minute", plain_first=0.05, plain_every=0.1) as elapsed:
        time.sleep(0.5)
        assert elapsed() >= 0.4
    lines = stream.getvalue().splitlines()
    assert 3 <= len(lines) <= 6
    for line in lines:
        assert line == "Compiling hello.imy → python with automa/free… 0 s (free models often take a minute)"
    # Whole lines, nothing a terminal would have to interpret.
    assert "\x1b" not in stream.getvalue() and "\r" not in stream.getvalue()
    assert not [thread for thread in threading.enumerate() if thread.name == "imy-progress"]


def test_a_short_wait_in_a_pipe_still_writes_nothing() -> None:
    stream = io.StringIO()
    console = Console(file=stream, force_terminal=False)
    with working(console, "Compiling hello.imy", hint="free models often take a minute"):
        time.sleep(0.2)
    assert stream.getvalue() == ""
    # The first plain line waits long enough that a cached run and a quick answer stay silent.
    assert PLAIN_FIRST_SECONDS >= 3 and PLAIN_EVERY_SECONDS >= PLAIN_FIRST_SECONDS


def test_an_error_inside_stops_the_plain_lines_too() -> None:
    stream = io.StringIO()
    console = Console(file=stream, force_terminal=False)
    with pytest.raises(RuntimeError):
        with working(console, "Compiling", plain_first=0.05, plain_every=0.05):
            time.sleep(0.12)
            raise RuntimeError("the model failed")
    written = stream.getvalue()
    time.sleep(0.2)
    assert stream.getvalue() == written
    assert not [thread for thread in threading.enumerate() if thread.name == "imy-progress"]


# Many tools set FORCE_COLOR=0 to turn colour off (App Studio did for what it runs), and Rich
# reads any value of it as "this is a terminal": IMY drew its spinner into the pipe, one frame a line.
@pytest.mark.parametrize("value", ["0", "false", "no", ""])
def test_force_color_set_to_no_does_not_make_a_pipe_a_terminal(value: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FORCE_COLOR", value)
    monkeypatch.delenv("TTY_COMPATIBLE", raising=False)
    stream = io.StringIO()
    if value:
        # Rich's own console is what IMY's is being held against.
        assert Console(file=stream).is_terminal is True
    console = ImyConsoleOutput(file=stream)
    assert console.is_terminal is False and console.redraws is False
    with working(console, "Compiling hello.imy", plain_first=0.05, plain_every=0.1):
        time.sleep(0.3)
    shown = stream.getvalue()
    assert "\x1b" not in shown and "⠋" not in shown and "\r" not in shown
    assert shown.splitlines() and all(line == "Compiling hello.imy… 0 s" for line in shown.splitlines())


# FORCE_COLOR=1 is how a CI log asks for colour. It gets colour, never the animation.
@pytest.mark.parametrize("value", ["1", "true", "3"])
def test_colour_forced_into_a_pipe_is_colour_and_no_animation(value: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FORCE_COLOR", value)
    monkeypatch.delenv("TTY_COMPATIBLE", raising=False)
    monkeypatch.delenv("NO_COLOR", raising=False)
    stream = io.StringIO()
    console = ImyConsoleOutput(file=stream)
    assert console.is_terminal is True and console.redraws is False
    with working(console, "Compiling hello.imy", plain_first=0.05, plain_every=0.1):
        time.sleep(0.3)
    waited = stream.getvalue()
    # No spinner frame, nothing that moves or hides the cursor, no line drawn over.
    assert not any(frame in waited for frame in "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏")
    assert "\x1b[?25" not in waited and "\x1b[2K" not in waited and "\x1b[1A" not in waited and "\r" not in waited
    assert [line for line in waited.splitlines() if line] and all(line == "Compiling hello.imy… 0 s" for line in waited.splitlines())
    # What was asked for is there: colour.
    console.print("[green]done[/green]")
    assert "\x1b[32mdone" in stream.getvalue()


def test_a_console_still_draws_where_it_is_told_to_or_the_reader_is_a_terminal(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("FORCE_COLOR", raising=False)
    monkeypatch.delenv("TTY_COMPATIBLE", raising=False)
    plain = ImyConsoleOutput(file=io.StringIO())
    assert plain.is_terminal is False and plain.redraws is False
    forced = ImyConsoleOutput(file=io.StringIO(), force_terminal=True)
    assert forced.is_terminal is True and forced.redraws is True
    refused = ImyConsoleOutput(file=io.StringIO(), force_terminal=False)
    assert refused.is_terminal is False and refused.redraws is False

    class Terminal(io.StringIO):
        def isatty(self) -> bool:
            return True

    real = ImyConsoleOutput(file=Terminal())
    assert real.is_terminal is True and real.redraws is True
    # A real terminal keeps its line whatever FORCE_COLOR says.
    monkeypatch.setenv("FORCE_COLOR", "0")
    assert ImyConsoleOutput(file=Terminal()).redraws is True
    monkeypatch.delenv("FORCE_COLOR")
    # The reader says it understands a terminal's codes, or that it does not (Rich's own switch).
    monkeypatch.setenv("TTY_COMPATIBLE", "1")
    told = ImyConsoleOutput(file=io.StringIO())
    assert told.is_terminal is True and told.redraws is True
    monkeypatch.setenv("TTY_COMPATIBLE", "0")
    assert ImyConsoleOutput(file=Terminal()).redraws is False


def test_any_other_console_is_taken_at_its_word() -> None:
    assert redraws(Console(file=io.StringIO(), force_terminal=True)) is True
    assert redraws(Console(file=io.StringIO(), force_terminal=False)) is False


def test_a_stream_is_a_terminal_by_its_own_word() -> None:
    class Closed:
        def isatty(self) -> bool:
            raise ValueError("I/O operation on closed file")

    assert is_a_terminal(io.StringIO()) is False
    assert is_a_terminal(Closed()) is False
    assert is_a_terminal(object()) is False
