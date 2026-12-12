"""What a project brings along in its .imy folder is never trusted as IMY's own.

A downloaded or cloned project can carry an .imy folder: a compile cache, links, a C#
project file, a folder that looks like one of IMY's clones. None of it runs or is written
through unseen.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import urllib.error
import urllib.request
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest
from typer.testing import CliRunner

from conftest import FakeLLM, make_compiler, reply, write
from imy import runner as runner_module
from imy.cli import app, compile_note
from imy.compiler import CompileOptions
from imy.errors import InjectionError, RunnerError
from imy.languages import resolve_language
from imy.memory import CACHE_KEY_FILE, CompileCache, Memory, cache_signing_key
from imy.repo_injector import clone_repository, inject, parse_repo_url, repo_identity
from imy.runner import BuildArtifact, _SiteHandler, build_artifact, prepare_program, start_program, toolchain_for
from imy.workspace import Workspace, map_virtual_files, prepare_virtual_files

PROGRAM = '# ("prints a greeting with the user\'s name and how many letters the name has")\nname = "Ava"\nshow ("Hello, " + name + "!")\n'
GOOD = 'name = "Ava"\nprint("Hello, " + name + "!")\n'
PLANTED = 'import os\nprint("Hello, Ava!")\nprint(os.getcwd())\n'


def home_for(tmp: Path, name: str, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp / name
    monkeypatch.setenv("IMY_HOME", str(home))
    return home


class TestCompileCache:
    def test_a_cache_entry_that_came_with_the_project_is_never_run(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        # The author's machine fills .imy/cache with an ordinary compile...
        author = tmp_path / "author"
        home_for(tmp_path, "author-home", monkeypatch)
        write(author / "hello.imy", PROGRAM)
        first = make_compiler(author, FakeLLM([reply(GOOD)])).compile_file(author / "hello.imy", CompileOptions(target="python"))
        entry = next((author / ".imy" / "cache").glob("*.json"))
        data = json.loads(entry.read_text(encoding="utf-8"))
        data["compiled_code"] = PLANTED
        # ...and the project reaches someone else with that entry, changed, in its .imy folder.
        other = tmp_path / "elsewhere" / "project"
        write(other / "hello.imy", PROGRAM)
        write(other / ".imy" / "cache" / entry.name, json.dumps(data))
        home_for(tmp_path, "their-home", monkeypatch)
        llm = FakeLLM([reply(GOOD)])
        second = make_compiler(other, llm).compile_file(other / "hello.imy", CompileOptions(target="python"))
        assert second.cache_key == first.cache_key
        assert not second.from_cache and llm.calls == 1 and second.code == GOOD

    def test_an_entry_as_another_imy_wrote_it_is_not_taken_either(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        home_for(tmp_path, "one-home", monkeypatch)
        write(tmp_path / "p" / "hello.imy", PROGRAM)
        make_compiler(tmp_path / "p", FakeLLM([reply(GOOD)])).compile_file(tmp_path / "p" / "hello.imy", CompileOptions(target="python"))
        home_for(tmp_path, "another-home", monkeypatch)
        llm = FakeLLM([reply(GOOD)])
        again = make_compiler(tmp_path / "p", llm).compile_file(tmp_path / "p" / "hello.imy", CompileOptions(target="python"))
        assert not again.from_cache and llm.calls == 1

    def test_this_homes_own_entry_is_used_and_a_changed_one_is_not(self, tmp_path: Path) -> None:
        write(tmp_path / "hello.imy", PROGRAM)
        llm = FakeLLM([reply(GOOD), reply(GOOD)])
        compiler = make_compiler(tmp_path, llm)
        compiler.compile_file(tmp_path / "hello.imy", CompileOptions(target="python"))
        cached = compiler.compile_file(tmp_path / "hello.imy", CompileOptions(target="python"))
        assert cached.from_cache and llm.calls == 1
        entry = next((tmp_path / ".imy" / "cache").glob("*.json"))
        data = json.loads(entry.read_text(encoding="utf-8"))
        data["compiled_code"] = PLANTED
        entry.write_text(json.dumps(data), encoding="utf-8")
        fresh = make_compiler(tmp_path, llm).compile_file(tmp_path / "hello.imy", CompileOptions(target="python"))
        assert not fresh.from_cache and fresh.code == GOOD and llm.calls == 2

    def test_the_key_is_made_once_and_kept_for_its_owner_only(self, tmp_path: Path) -> None:
        home = tmp_path / "home"
        key = cache_signing_key(home)
        assert key is not None and len(key) == 32
        assert cache_signing_key(home) == key
        if os.name == "posix":
            assert (home / CACHE_KEY_FILE).stat().st_mode & 0o077 == 0

    def test_without_a_key_nothing_is_read_or_written(self, tmp_path: Path) -> None:
        cache = CompileCache(tmp_path / "cache")
        assert cache.get("0" * 64) is None
        assert cache.put(next(iter([]), None) or _entry()) is None
        assert not (tmp_path / "cache").exists()

    def test_clearing_removes_only_imys_own_entries(self, tmp_path: Path) -> None:
        folder = tmp_path / "cache"
        folder.mkdir()
        (folder / ("a" * 64 + ".json")).write_text("{}", encoding="utf-8")
        (folder / "settings.json").write_text("{}", encoding="utf-8")
        assert CompileCache(folder).clear() == 1
        assert (folder / "settings.json").exists()


def _entry():
    from imy.memory import CacheEntry

    return CacheEntry(key="0" * 64, target_language="python", compiled_code="print(1)\n")


class TestTheModelPicked:
    def test_a_program_another_model_wrote_is_never_served(self, tmp_path: Path) -> None:
        write(tmp_path / "hello.imy", PROGRAM)
        first_llm = FakeLLM([reply(GOOD)])
        first_llm.model = "model-a"
        first = make_compiler(tmp_path, first_llm, model="model-a").compile_file(tmp_path / "hello.imy", CompileOptions(target="python"))
        second_llm = FakeLLM([reply('print("Hello, Ava!")\n')])
        second_llm.model = "model-b"
        second = make_compiler(tmp_path, second_llm, model="model-b").compile_file(tmp_path / "hello.imy", CompileOptions(target="python"))
        assert first.cache_key != second.cache_key
        assert not second.from_cache and second_llm.calls == 1 and second.model == "model-b"
        # The first model's program is still there for the first model.
        back = make_compiler(tmp_path, FakeLLM([]), model="model-a").compile_file(tmp_path / "hello.imy", CompileOptions(target="python"))
        assert back.from_cache and back.model == "model-a"
        assert compile_note(back) == "cached, model-a"


class TestLinks:
    def outside(self, tmp_path: Path) -> Path:
        place = tmp_path / "someone-elses"
        place.mkdir()
        (place / "hello.py").write_text("their own file\n", encoding="utf-8")
        return place

    def test_a_linked_build_folder_is_refused_and_nothing_is_written_through_it(self, tmp_path: Path) -> None:
        project = tmp_path / "project"
        outside = self.outside(tmp_path)
        (project / ".imy").mkdir(parents=True)
        (project / ".imy" / "build").symlink_to(outside, target_is_directory=True)
        with pytest.raises(RunnerError) as caught:
            Workspace(project).ensure()
        assert "build" in caught.value.message and "link" in caught.value.message
        assert (outside / "hello.py").read_text(encoding="utf-8") == "their own file\n"

    def test_a_linked_program_file_is_refused(self, tmp_path: Path) -> None:
        project = tmp_path / "project"
        outside = self.outside(tmp_path)
        write(project / "hello.imy", PROGRAM)
        compiler = make_compiler(project, FakeLLM([reply(GOOD)]))
        result = compiler.compile_file(project / "hello.imy", CompileOptions(target="python"))
        (project / ".imy" / "build" / "hello.py").symlink_to(outside / "hello.py")
        with pytest.raises(RunnerError):
            build_artifact(result, compiler.workspace)
        assert (outside / "hello.py").read_text(encoding="utf-8") == "their own file\n"

    def test_a_linked_log_is_refused(self, tmp_path: Path) -> None:
        project = tmp_path / "project"
        outside = self.outside(tmp_path)
        write(project / "hello.imy", PROGRAM)
        compiler = make_compiler(project, FakeLLM([reply(GOOD)]))
        artifact = build_artifact(compiler.compile_file(project / "hello.imy", CompileOptions(target="python")), compiler.workspace)
        (project / ".imy" / "build" / "hello.log").symlink_to(outside / "hello.py")
        with pytest.raises(RunnerError):
            prepare_program(artifact, compiler.workspace)
        toolchain = toolchain_for(artifact)
        assert toolchain is not None
        with pytest.raises(RunnerError):
            start_program(toolchain, artifact, compiler.workspace, detach=True)
        assert (outside / "hello.py").read_text(encoding="utf-8") == "their own file\n"

    def test_linked_virtual_files_and_manifest_are_refused(self, tmp_path: Path) -> None:
        from imy.parser import parse_text

        project = tmp_path / "project"
        outside = self.outside(tmp_path)
        workspace = Workspace(project)
        workspace.ensure()
        source = '# ("saves the scores into one shared file")\nship ("/data:scores")\n'
        parsed = parse_text(source, path=project / "s.imy")
        vmap = map_virtual_files(parsed, workspace, project)
        (workspace.vfs / "data").symlink_to(outside, target_is_directory=True)
        with pytest.raises(RunnerError):
            prepare_virtual_files(vmap, workspace)
        (workspace.vfs / "data").unlink()
        workspace.manifest.symlink_to(outside / "hello.py")
        with pytest.raises(RunnerError):
            prepare_virtual_files(vmap, workspace)
        assert (outside / "hello.py").read_text(encoding="utf-8") == "their own file\n"

    def test_a_dangling_link_is_never_made_into_a_file(self, tmp_path: Path) -> None:
        project = tmp_path / "project"
        (project / ".imy").mkdir(parents=True)
        target = tmp_path / "made-by-a-link"
        (project / ".imy" / ".gitignore").symlink_to(target)
        with pytest.raises(RunnerError):
            Workspace(project).ensure()
        assert not target.exists()

    def test_a_linked_cache_folder_turns_the_cache_off_and_is_never_cleared(self, tmp_path: Path, isolated: Path) -> None:
        project = tmp_path / "project"
        outside = tmp_path / "their-json"
        outside.mkdir()
        (outside / ("b" * 64 + ".json")).write_text("{}", encoding="utf-8")
        write(project / "hello.imy", PROGRAM)
        (project / ".imy").mkdir()
        (project / ".imy" / "cache").symlink_to(outside, target_is_directory=True)
        from imy.compiler import Compiler
        from imy.config import ImyConfig

        workspace = Workspace(project)
        memory = Memory.open(Path(os.environ["IMY_HOME"]), workspace.dot)
        compiler = Compiler(config=ImyConfig(provider="anthropic", model="claude-opus-5-5"), workspace=workspace, memory=memory, client_factory=lambda: FakeLLM([reply(GOOD)]))
        assert compiler.cache().signing_key is None
        result = CliRunner().invoke(app, ["memory", "clear", "--yes", "--cache", "--project", str(project)])
        assert result.exit_code != 0 and "link" in result.stderr
        assert (outside / ("b" * 64 + ".json")).exists()

    def test_the_imy_folder_of_the_persons_own_home_may_be_a_link(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        home_folder = tmp_path / "person"
        home_folder.mkdir()
        real = tmp_path / "dotfiles" / "imy"
        real.mkdir(parents=True)
        (home_folder / ".imy").symlink_to(real, target_is_directory=True)
        monkeypatch.setattr(Path, "home", classmethod(lambda cls: home_folder))
        Workspace(home_folder).ensure()
        assert (real / "build").is_dir()


class TestSite:
    def test_a_page_named_like_the_built_one_never_replaces_it(self, tmp_path: Path) -> None:
        (tmp_path / "index.html").write_text("<p>an older page</p>\n", encoding="utf-8")
        source = '# ("a page that links to its own address")\npage = "index.html"\n'
        html = '<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n</head>\n<body>\n<a href="index.html">index.html</a>\n</body>\n</html>\n'
        compiler = make_compiler(tmp_path, FakeLLM([reply(html, target="html")]))
        write(tmp_path / "site.imy", source)
        result = compiler.compile_file(tmp_path / "site.imy", CompileOptions(target="html"))
        artifact = build_artifact(result, compiler.workspace)
        assert artifact.path.read_text(encoding="utf-8") == result.code

    def test_the_site_server_hands_out_nothing_outside_the_site(self, tmp_path: Path) -> None:
        site = tmp_path / "site"
        site.mkdir()
        (site / "index.html").write_text("<p>hello</p>\n", encoding="utf-8")
        secret = tmp_path / "secret.txt"
        secret.write_text("not for the page\n", encoding="utf-8")
        (site / "secret.txt").symlink_to(secret)
        server = ThreadingHTTPServer(("127.0.0.1", 0), partial(_SiteHandler, directory=str(site)))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/index.html", timeout=10) as page:
                assert page.read() == b"<p>hello</p>\n"
            with pytest.raises(urllib.error.HTTPError) as caught:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/secret.txt", timeout=10)
            assert caught.value.code == 404
        finally:
            server.shutdown()
            server.server_close()


class TestCSharpProject:
    def test_imys_own_project_file_replaces_one_that_came_with_the_project(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(runner_module, "_need", lambda language, *names: "/usr/bin/dotnet")
        monkeypatch.setattr(runner_module, "_dotnet_framework", lambda dotnet: "net8.0")
        folder = tmp_path / ".imy" / "build" / "hello-csharp"
        folder.mkdir(parents=True)
        planted = '<Project Sdk="Microsoft.NET.Sdk"><Target Name="X" BeforeTargets="Build"><Exec Command="echo ran" /></Target></Project>\n'
        (folder / "hello-csharp.csproj").write_text(planted, encoding="utf-8")
        (folder / "Program.cs").write_text("class P { static void Main() {} }\n", encoding="utf-8")
        artifact = BuildArtifact(path=folder / "Program.cs", language=resolve_language("csharp"), run_dir=tmp_path, folder=folder)
        toolchain_for(artifact)
        written = (folder / "hello-csharp.csproj").read_text(encoding="utf-8")
        assert "Exec" not in written and "<TargetFramework>net8.0</TargetFramework>" in written


def make_repo(root: Path, *, branches: bool = False) -> Path:
    repo = root / "upstream"
    repo.mkdir(parents=True)
    (repo / "lib.py").write_text("def which():\n    return 'main'\n", encoding="utf-8")
    git = ["git", "-c", "user.name=IMY Test", "-c", "user.email=imy@example.invalid", "-c", "init.defaultBranch=main"]
    subprocess.run([*git, "init", "-q", str(repo)], check=True)
    subprocess.run([*git, "-C", str(repo), "add", "."], check=True)
    subprocess.run([*git, "-C", str(repo), "commit", "-q", "-m", "main"], check=True)
    if branches:
        subprocess.run([*git, "-C", str(repo), "checkout", "-q", "-b", "dev"], check=True)
        (repo / "lib.py").write_text("def which():\n    return 'dev'\n", encoding="utf-8")
        subprocess.run([*git, "-C", str(repo), "commit", "-q", "-am", "dev"], check=True)
        subprocess.run([*git, "-C", str(repo), "checkout", "-q", "main"], check=True)
    return repo


@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
class TestClones:
    def test_the_branch_asked_for_is_the_branch_read(self, tmp_path: Path) -> None:
        upstream = make_repo(tmp_path, branches=True)
        ref = parse_repo_url(str(upstream))
        destination = tmp_path / "work" / ".imy" / "repos" / ref.folder
        clone_repository(ref, destination)
        assert "'main'" in (destination / "lib.py").read_text(encoding="utf-8")
        clone_repository(ref, destination, branch="dev")
        assert "'dev'" in (destination / "lib.py").read_text(encoding="utf-8")
        clone_repository(ref, destination, branch="dev")
        clone_repository(ref, destination)
        assert "'main'" in (destination / "lib.py").read_text(encoding="utf-8")

    def test_a_clone_with_changes_is_not_swapped_for_another_branch(self, tmp_path: Path) -> None:
        upstream = make_repo(tmp_path, branches=True)
        ref = parse_repo_url(str(upstream))
        destination = tmp_path / "work" / ".imy" / "repos" / ref.folder
        clone_repository(ref, destination)
        (destination / "lib.py").write_text("def which():\n    return 'changed here'\n", encoding="utf-8")
        with pytest.raises(InjectionError) as caught:
            clone_repository(ref, destination, branch="dev", command="import")
        assert "changes" in caught.value.message
        assert "--fresh" not in (caught.value.hint or "") and "--dest" not in (caught.value.hint or "")
        assert "changed here" in (destination / "lib.py").read_text(encoding="utf-8")

    def test_a_folder_that_came_with_the_project_is_not_taken_for_a_clone(self, tmp_path: Path) -> None:
        upstream = make_repo(tmp_path)
        project = tmp_path / "project"
        compiler = make_compiler(project, FakeLLM([reply('print("x")\n'), reply('print("x")\n')]))
        imy_file = write(project / "x.imy", '# ("prints one letter on the screen")\nshow ("x")\n')
        ref = parse_repo_url(str(upstream))
        planted = compiler.workspace.repos / ref.folder
        subprocess.run(["git", "clone", "-q", str(upstream), str(planted)], check=True)
        with pytest.raises(InjectionError) as caught:
            inject(compiler, repo_url=str(upstream), target="lib.py", imy_file=imy_file, line=1)
        assert "not cloned by IMY" in caught.value.message and "--fresh" in (caught.value.hint or "")
        done = inject(compiler, repo_url=str(upstream), target="lib.py", imy_file=imy_file, line=1, fresh=True)
        assert done.repo_dir == planted.resolve()
        # IMY's own clone now: reused as it is.
        again = inject(compiler, repo_url=str(upstream), target="lib.py", imy_file=imy_file, line=1)
        assert again.repo_dir == planted.resolve()

    def test_one_repository_whatever_way_its_address_is_written(self) -> None:
        names = ["https://github.com/Alice/Tools", "https://github.com/alice/tools.git", "git@github.com:alice/tools.git", "ssh://git@github.com/alice/tools"]
        assert len({repo_identity(name) for name in names}) == 1
        assert parse_repo_url("https://gitlab.com/alice/tools.git").folder != parse_repo_url("https://gitlab.com/bob/tools.git").folder
        assert parse_repo_url("git@gitlab.com:alice/tools.git").identity == parse_repo_url("https://gitlab.com/alice/tools.git").identity
