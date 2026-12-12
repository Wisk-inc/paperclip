"""Things that used to go wrong quietly: a program only checked was run unchecked, console
programs shared one place in memory, a failed download ended the console, the importer saved
a call as a definition, injecting rewrote a file's line endings, a memory file that is not
UTF-8 ended every command, and model findings written at once were lost."""

from __future__ import annotations

import io
import json
import shutil
import subprocess
import threading
from pathlib import Path

import httpx2
import pytest
from rich.console import Console
from typer.testing import CliRunner

from conftest import FakeLLM, make_compiler, reply, symbol, write
from imy import availability, importer
from imy import workspace as workspace_module
from imy.cli import Session, app, build_with_repair, open_session
from imy.compiler import CompileOptions
from imy.config import EnvView, ImyConfig
from imy.console import ImyConsole
from imy.errors import BuildFailed, MemoryStoreError, RunnerError
from imy.importer import SourceFile, check_reported
from imy.languages import resolve_language
from imy.memory import Memory, MemoryStore
from imy.repo_injector import inject, split_line_endings
from imy.workspace import download

PROGRAM = '# ("prints a greeting to the screen")\nshow ("hello there friend")\n'
BROKEN_JS = 'console.log("hello there friend";\n'
GOOD_JS = 'console.log("hello there friend");\n'

needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="needs node")


@pytest.fixture
def llm(monkeypatch: pytest.MonkeyPatch) -> FakeLLM:
    fake = FakeLLM()
    monkeypatch.setattr("imy.cli.make_client", lambda config, env: fake)
    return fake


def session_with(root: Path, llm: FakeLLM) -> Session:
    compiler = make_compiler(root, llm)
    return Session(config=compiler.config, env=EnvView(values={}), workspace=compiler.workspace, memory=compiler.memory, compiler=compiler)


@needs_node
class TestCheckedBeforeItRuns:
    def test_a_program_only_compiled_by_imy_check_gets_its_syntax_check_when_run(self, tmp_path: Path) -> None:
        write(tmp_path / "hello.imy", PROGRAM)
        llm = FakeLLM([reply(BROKEN_JS, target="javascript"), reply(GOOD_JS, target="javascript")])
        session = session_with(tmp_path, llm)
        # `imy check`: compiled (and cached), nothing built.
        session.compiler.compile_file(tmp_path / "hello.imy", CompileOptions(target="javascript", save_memory=False))
        # `imy run`: the cached program is node --check'ed first, and corrected.
        cached = session.compiler.compile_file(tmp_path / "hello.imy", CompileOptions(target="javascript"))
        assert cached.from_cache and not cached.verified
        result, _, _ = build_with_repair(session, cached, Console(file=io.StringIO()))
        assert result.code == GOOD_JS and llm.calls == 2
        # Checked now: the next run takes it as it is, without asking again.
        again = session.compiler.compile_file(tmp_path / "hello.imy", CompileOptions(target="javascript"))
        assert again.from_cache and again.verified and again.code == GOOD_JS

    def test_a_correction_cut_short_leaves_a_program_that_is_checked_next_time(self, tmp_path: Path) -> None:
        write(tmp_path / "hello.imy", PROGRAM)

        def interrupted(request: object) -> str:
            raise KeyboardInterrupt

        llm = FakeLLM([reply(BROKEN_JS, target="javascript"), interrupted])
        session = session_with(tmp_path, llm)
        first = session.compiler.compile_file(tmp_path / "hello.imy", CompileOptions(target="javascript"))
        with pytest.raises(KeyboardInterrupt):
            build_with_repair(session, first, Console(file=io.StringIO()))
        llm.queue(reply(GOOD_JS, target="javascript"))
        second = session.compiler.compile_file(tmp_path / "hello.imy", CompileOptions(target="javascript"))
        assert second.from_cache and not second.verified
        result, _, _ = build_with_repair(session, second, Console(file=io.StringIO()))
        assert result.code == GOOD_JS

    def test_a_program_its_tool_refuses_after_every_correction_leaves_the_cache(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("IMY_REPAIR_ATTEMPTS", "0")
        write(tmp_path / "hello.imy", PROGRAM)
        session = session_with(tmp_path, FakeLLM([reply(BROKEN_JS, target="javascript")]))
        session.compiler.config.repair_attempts = 0
        result = session.compiler.compile_file(tmp_path / "hello.imy", CompileOptions(target="javascript"))
        with pytest.raises(BuildFailed):
            build_with_repair(session, result, Console(file=io.StringIO()))
        assert session.compiler.cache().get(result.cache_key) is None


class TestConsolePrograms:
    def make(self, isolated: Path, lines: list[str]) -> tuple[ImyConsole, Console]:
        console = Console(record=True, width=120, force_terminal=False, file=io.StringIO())
        feed = iter(lines)

        def read(prompt: str) -> str:
            try:
                return next(feed)
            except StopIteration:
                raise EOFError from None

        session = open_session(isolated / "console.imy")
        return ImyConsole(lambda p, m: session, target="python", console=console, input_fn=read), console

    def test_a_later_program_gets_what_an_earlier_one_saved(self, isolated: Path, llm: FakeLLM) -> None:
        llm.queue(
            reply('def greet(person):\n    print("Hello, " + person + "!")\n\ngreet("Ava")\n', symbols=[symbol("greet", "function", "prints a greeting", "def greet(person):")]),
            reply('greet("Bo")\n'),
        )
        repl, _ = self.make(isolated, [":example session1", ":run", ":example session2", ":run", ":quit"])
        repl.loop()
        assert "greet (function" in llm.requests[-1].messages[0].content
        origins = {entry.origin for _scope, entry in repl.session.memory.entries()}
        assert len(origins) == 1 and "console.imy" not in next(iter(origins))

    def test_a_failed_download_is_said_and_the_console_goes_on(self, isolated: Path, llm: FakeLLM, monkeypatch: pytest.MonkeyPatch) -> None:
        real_client = httpx2.Client

        def looping(**options: object) -> httpx2.Client:
            options["transport"] = httpx2.MockTransport(lambda request: httpx2.Response(302, headers={"Location": str(request.url)}))
            return real_client(**options)  # type: ignore[arg-type]

        monkeypatch.setattr(workspace_module.httpx2, "Client", looping)
        llm.queue(reply('print("size")\n'))
        repl, console = self.make(isolated, [
            '# ("downloads a data file from the web and prints how many bytes it has")',
            'data = ship ("https://example.com/data.json")',
            "show (size(data))",
            ":run",
            ":show",
            ":quit",
        ])
        repl.loop()
        text = console.export_text()
        assert "from one address to another" in text
        assert "show (size(data))" in text.split("from one address to another", 1)[1]


class TestDownloads:
    def test_a_redirect_loop_and_a_bad_address_are_clean_errors(self, tmp_path: Path) -> None:
        loop = httpx2.MockTransport(lambda request: httpx2.Response(302, headers={"Location": str(request.url)}))
        folder = tmp_path / "web"
        with pytest.raises(RunnerError) as caught:
            download("https://example.com/a.json", folder / "a.json", transport=loop)
        assert "without end" in caught.value.message
        with pytest.raises(RunnerError):
            download("https://exa mple.com/a.json", folder / "b.json", transport=loop)
        assert list(folder.iterdir()) == []


JS_WITH_A_CALL_FIRST = """import { thing } from "./thing.js";

const total = add(1, 2);
console.log(total);

export function add(a, b) {
  return a + b;
}
"""


def js_file(tmp: Path, name: str, text: str) -> SourceFile:
    return SourceFile(path=write(tmp / name, text), relative=name, language=resolve_language("javascript"), text=text, digest="test")


class TestImporterDefinitions:
    def test_a_call_is_never_saved_as_the_definition(self, tmp_path: Path) -> None:
        file = js_file(tmp_path, "math.js", JS_WITH_A_CALL_FIRST)
        kept, skipped = check_reported(file, [importer._ReportedSymbol.model_validate({"name": "add", "kind": "function", "line": 3, "end_line": 3})])
        assert skipped == []
        assert kept[0].line == 6 and kept[0].fragment.startswith("export function add(a, b) {")

    def test_a_name_the_file_only_uses_is_left_out(self, tmp_path: Path) -> None:
        text = "const total = add(1, 2);\nconsole.log(total);\n"
        file = js_file(tmp_path, "use.js", text)
        kept, skipped = check_reported(file, [importer._ReportedSymbol.model_validate({"name": "add", "kind": "function", "line": 1})])
        assert kept == [] and skipped == [("add", "the file uses it but defines it nowhere")]

    @pytest.mark.parametrize(
        "line, name",
        [
            ("def total(a)", "total"), ("function total(a) {", "total"), ("export const total = (a) => a;", "total"),
            ("static int total(int a) {", "total"), ("pub fn total(a: i32) -> i32 {", "total"), ("local function total(a)", "total"),
            ("function M.total(a)", "total"), ("total() {", "total"), ("total <- function(a) a", "total"), ("LIMIT = 5", "LIMIT"),
            ("class Cart extends Base {", "Cart"), ("func (s *Server) Start() error {", "Start"), ("module.exports.total = total;", "total"),
            ("type Point struct {", "Point"),
        ],
    )
    def test_definitions_in_many_languages_are_recognised(self, line: str, name: str) -> None:
        assert importer._defines(line, name)

    @pytest.mark.parametrize(
        "line, name",
        [
            ("const sum = total(1, 2);", "total"), ("return total(a);", "total"), ("print(total(1))", "total"),
            ("cart.total(3)", "total"), ("if total(1) > 2 {", "total"), ("export default total;", "total"), ("total(1, 2);", "total"),
        ],
    )
    def test_uses_are_not_taken_for_definitions(self, line: str, name: str) -> None:
        assert not importer._defines(line, name)


APP_CRLF = "import sys\r\n\r\ndef add(a, b):\r\n    return a + b\r\n\r\nprint(add(2, 3))\r\n"


@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
class TestInjectLineEndings:
    def test_a_windows_file_keeps_its_line_endings(self, tmp_path: Path) -> None:
        repo = tmp_path / "upstream"
        repo.mkdir()
        (repo / "app.py").write_bytes(APP_CRLF.encode())
        git = ["git", "-c", "user.name=IMY Test", "-c", "user.email=imy@example.invalid", "-c", "init.defaultBranch=main", "-c", "core.autocrlf=false"]
        subprocess.run([*git, "init", "-q", str(repo)], check=True)
        subprocess.run([*git, "-C", str(repo), "add", "."], check=True)
        subprocess.run([*git, "-C", str(repo), "commit", "-q", "-m", "demo"], check=True)
        project = tmp_path / "project"
        compiler = make_compiler(project, FakeLLM([reply('total = a + b\nprint("Sum: " + str(total))\n')]))
        imy_file = write(project / "sum.imy", '# ("adds two numbers inside the add helper and prints the sum before returning it")\ntotal = a + b\nshow ("Sum: " + total)\n')
        result = inject(compiler, repo_url=str(repo), target="app.py", imy_file=imy_file, anchor="def add(a, b):")
        written = result.target.read_bytes().decode()
        assert written == "import sys\r\n\r\ndef add(a, b):\r\n    total = a + b\r\n    print(\"Sum: \" + str(total))\r\n    return a + b\r\n\r\nprint(add(2, 3))\r\n"

    def test_each_line_keeps_its_own_ending(self) -> None:
        assert split_line_endings("a\r\nb\nc") == (["a", "b", "c"], ["\r\n", "\n", ""])
        assert split_line_endings("") == ([], [])
        assert split_line_endings("one\n") == (["one"], ["\n"])


class TestMemoryFile:
    def test_a_memory_file_that_is_not_utf8_is_said_plainly_and_can_be_cleared(self, isolated: Path) -> None:
        home = Path(isolated.parent / "imy-home")
        home.mkdir(parents=True, exist_ok=True)
        (home / "memory.json").write_bytes(b'{"symbols": [\xff\xfe]}')
        with pytest.raises(MemoryStoreError) as caught:
            MemoryStore(home / "memory.json", "global").load()
        assert "not UTF-8" in caught.value.message
        listed = CliRunner().invoke(app, ["memory", "list"])
        assert listed.exit_code != 70 and "Internal error" not in listed.stderr and "not UTF-8" in listed.stderr
        cleared = CliRunner().invoke(app, ["memory", "clear", "--yes"])
        assert cleared.exit_code == 0, cleared.stderr
        assert Memory.open(home).global_store.load().symbols == []


class TestModelFindings:
    def test_findings_written_at_the_same_moment_are_all_kept(self, tmp_path: Path) -> None:
        home = tmp_path / "home"
        start = threading.Barrier(8)

        def write_some(worker: int) -> None:
            start.wait()
            for number in range(12):
                availability.note_result(home, "automa", f"free/model-{worker}-{number}", "ok", seconds=0.1)

        threads = [threading.Thread(target=write_some, args=(worker,)) for worker in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        assert len(availability.load_record(home)["automa"]) == 96
