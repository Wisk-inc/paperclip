"""Background execution: writes compiled code into .imy/build/ and runs it.

The user's .imy file is only ever read. Programs run in the folder that holds
the .imy file, with the user's own environment minus IMY's key variable.
"""

from __future__ import annotations

import contextlib
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from .compiler import CompileResult
from .errors import BuildFailed, RunnerError
from .languages import Language
from .workspace import Workspace, refuse_links, write_atomic

INSTALL_HINTS: dict[str, str] = {
    "javascript": "Install Node.js (Debian/Ubuntu: sudo apt install nodejs; macOS: brew install node).",
    "typescript": "Install Node.js 22 or newer, or `npm install -g tsx`.",
    "lua": "Install Lua (Debian/Ubuntu: sudo apt install lua5.4; macOS: brew install lua).",
    "ruby": "Install Ruby (Debian/Ubuntu: sudo apt install ruby).",
    "php": "Install PHP (Debian/Ubuntu: sudo apt install php-cli).",
    "perl": "Install Perl (Debian/Ubuntu: sudo apt install perl).",
    "bash": "Install bash.",
    "powershell": "Install PowerShell (pwsh).",
    "r": "Install R (Debian/Ubuntu: sudo apt install r-base).",
    "julia": "Install Julia from julialang.org.",
    "go": "Install Go (Debian/Ubuntu: sudo apt install golang).",
    "rust": "Install Rust from rustup.rs.",
    "c": "Install a C compiler (Debian/Ubuntu: sudo apt install build-essential).",
    "cpp": "Install a C++ compiler (Debian/Ubuntu: sudo apt install build-essential).",
    "java": "Install Java 17 or newer (Debian/Ubuntu: sudo apt install default-jdk).",
    "kotlin": "Install the Kotlin compiler (kotlinc) and Java.",
    "csharp": "Install the .NET SDK from dot.net.",
    "swift": "Install Swift from swift.org.",
    "dart": "Install Dart from dart.dev.",
    "scala": "Install scala-cli from scala-cli.virtuslab.org.",
    "sql": "Install SQLite (Debian/Ubuntu: sudo apt install sqlite3).",
    "elixir": "Install Elixir from elixir-lang.org.",
    "haskell": "Install GHC (runghc) from haskell.org.",
    "nim": "Install Nim from nim-lang.org.",
    "zig": "Install Zig from ziglang.org.",
    "crystal": "Install Crystal from crystal-lang.org.",
    "groovy": "Install Groovy from groovy-lang.org.",
    "ocaml": "Install OCaml from ocaml.org.",
    "fsharp": "Install the .NET SDK from dot.net.",
    "asm": "Install a C compiler, which assembles and links (Debian/Ubuntu: sudo apt install build-essential).",
    "d": "Install a D compiler (Debian/Ubuntu: sudo apt install ldc, or dmd from dlang.org).",
    "fortran": "Install GNU Fortran (Debian/Ubuntu: sudo apt install gfortran).",
    "pascal": "Install Free Pascal (Debian/Ubuntu: sudo apt install fp-compiler).",
    "cobol": "Install GnuCOBOL (Debian/Ubuntu: sudo apt install gnucobol).",
    "clojure": "Install Clojure from clojure.org, or Babashka (bb).",
    "scheme": "Install Guile (Debian/Ubuntu: sudo apt install guile-3.0).",
    "lisp": "Install SBCL (Debian/Ubuntu: sudo apt install sbcl).",
    "tcl": "Install Tcl (Debian/Ubuntu: sudo apt install tcl).",
    "awk": "Install awk (Debian/Ubuntu: sudo apt install gawk).",
    "v": "Install V from vlang.io.",
    "odin": "Install Odin from odin-lang.org.",
}

# The programs each language runs with, first found wins. `imy languages` reads this to say
# what is ready on this machine; toolchain_for below is what actually builds and runs.
RUNNER_TOOLS: dict[str, tuple[str, ...]] = {
    "python": ("python3", "python"),
    "javascript": ("node", "nodejs"),
    "typescript": ("tsx", "node", "nodejs"),
    "lua": ("lua", "lua5.4", "lua5.3", "luajit"),
    "ruby": ("ruby",),
    "php": ("php",),
    "perl": ("perl",),
    "julia": ("julia",),
    "elixir": ("elixir",),
    "groovy": ("groovy",),
    "ocaml": ("ocaml",),
    "bash": ("bash", "sh"),
    "powershell": ("pwsh", "powershell"),
    "r": ("Rscript",),
    "swift": ("swift",),
    "dart": ("dart",),
    "haskell": ("runghc", "runhaskell"),
    "nim": ("nim",),
    "zig": ("zig",),
    "crystal": ("crystal",),
    "fsharp": ("dotnet",),
    "scala": ("scala-cli", "scala"),
    "sql": ("sqlite3",),
    "go": ("go",),
    "java": ("java",),
    "rust": ("rustc",),
    "c": ("cc", "gcc", "clang"),
    "cpp": ("c++", "g++", "clang++"),
    "kotlin": ("kotlinc",),
    "csharp": ("dotnet",),
    "asm": ("cc", "gcc", "clang"),
    "d": ("rdmd", "dmd", "ldc2", "gdc"),
    "fortran": ("gfortran",),
    "pascal": ("fpc",),
    "cobol": ("cobc",),
    "clojure": ("clojure", "clj", "bb"),
    "scheme": ("guile", "guile3.0"),
    "lisp": ("sbcl", "clisp"),
    "tcl": ("tclsh", "tclsh8.6"),
    "awk": ("awk", "gawk", "mawk"),
    "v": ("v",),
    "odin": ("odin",),
}


def runner_tool(language_name: str) -> str | None:
    """The program on this machine that runs the language, or None when it is missing (or the language has no runner)."""
    if language_name == "python":
        return python_command()
    names = RUNNER_TOOLS.get(language_name)
    return _find(*names) if names else None
NOT_RUNNABLE = frozenset({"html", "css"})


@dataclass(frozen=True)
class BuildArtifact:
    path: Path
    language: Language
    run_dir: Path
    folder: Path


@dataclass(frozen=True)
class Toolchain:
    run: list[str]
    steps: list[list[str]] = field(default_factory=list)
    # The same build with gentler settings, tried when the normal one fails
    # (assembly that addresses its data absolutely links only without PIE).
    relaxed: list[list[str]] = field(default_factory=list)
    # A syntax check that runs nothing, for languages that have no build step.
    # Done once, when the code is new: what it finds can still be corrected.
    checks: list[list[str]] = field(default_factory=list)


@dataclass(frozen=True)
class RunOutcome:
    exit_code: int
    command: list[str]
    pid: int | None = None
    log_path: Path | None = None
    timed_out: bool = False


def _write_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".build.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def _copy_site_assets(result: CompileResult, folder: Path, workspace: Workspace, page: Path) -> list[Path]:
    """Copy the files the page names (images, styles, scripts next to the .imy file) beside it.

    The page just built is never replaced: a file of the same name next to the .imy file (an
    older index.html) used to be copied over it. Nothing is copied through a link.
    """
    source = result.parsed.path
    if source is None:
        return []
    base = source.parent.resolve()
    copied: list[Path] = []
    for _, value in result.parsed.string_values():
        relative = value.strip()
        if not relative or "://" in relative or relative.startswith(("/", "\\")):
            continue
        candidate = (base / relative).resolve()
        if not candidate.is_file() or base not in candidate.parents:
            continue
        target = folder / candidate.relative_to(base)
        if target == page or workspace.dot in candidate.parents:
            continue
        refuse_links(workspace, target)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(candidate, target)
        copied.append(target)
    return copied


def _safe_stem(stem: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "_", stem).strip(".") or "program"


def program_file_name(language: Language, stem: str, code: str = "") -> str:
    """The name of the file a program is written to: main.rb, main.py, and where the language
    itself decides it, Main.java (or the public class the code declares), Program.cs, main.go
    and index.html."""
    if language.name == "java":
        match = re.search(r"\bpublic\s+(?:final\s+|abstract\s+)*class\s+([A-Za-z_]\w*)", code)
        return f"{match.group(1) if match else 'Main'}.java"
    if language.name == "csharp":
        return "Program.cs"
    if language.name == "go":
        return "main.go"
    if language.name == "html":
        return "index.html"
    return f"{_safe_stem(stem)}{language.extension}"


def build_artifact(
    result: CompileResult, workspace: Workspace, *, stem: str | None = None, run_dir: Path | None = None
) -> BuildArtifact:
    """Write the compiled program into .imy/build/ (the .imy source is never touched)."""
    workspace.ensure()
    language = result.language
    base = stem or (result.parsed.path.stem if result.parsed.path is not None else "console")
    safe = _safe_stem(base)
    if run_dir is None:
        run_dir = result.parsed.path.parent if result.parsed.path is not None else workspace.root
    # A language that names its own file gets a folder of its own, so two programs never share one.
    own_folder = {"java": "java", "csharp": "csharp", "go": "go", "html": "site"}.get(language.name)
    folder = workspace.build / f"{safe}-{own_folder}" if own_folder else workspace.build
    path = folder / program_file_name(language, base, result.code)
    refuse_links(workspace, path)
    try:
        _write_atomic(path, result.code)
        if language.name == "html":
            _copy_site_assets(result, folder, workspace, path)
    except OSError as exc:
        raise RunnerError(f"Can't write the build output {path}: {exc.strerror or exc}") from exc
    return BuildArtifact(path=path, language=language, run_dir=run_dir, folder=folder)


def _find(*names: str) -> str | None:
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    return None


def install_hint(language_name: str) -> str | None:
    """How to get the tool that runs a language, written for the person at this terminal.

    Whoever is already root (as in the Linux layer Automa sets up on a phone)
    has no use for `sudo`, and often no `sudo` at all.
    """
    hint = INSTALL_HINTS.get(language_name)
    if hint and getattr(os, "geteuid", lambda: 1)() == 0:
        hint = hint.replace("sudo ", "")
    return hint


def missing_tool_hint(language: Language) -> str:
    """What to do when the tool that runs ``language`` is not here: how to get it, and that converting needs none."""
    convert = f"Converting needs no tool: `imy convert --to {language.name}` writes the file for you to run elsewhere."
    install = install_hint(language.name)
    return f"{install} {convert}" if install else convert


def _need(language: Language, *names: str) -> str:
    found = _find(*names)
    if found is None:
        raise RunnerError(
            f"Running {language.display} needs `{names[0]}`, which isn't installed or isn't on PATH.",
            hint=missing_tool_hint(language),
        )
    return found


def python_command() -> str:
    """The Python that runs compiled programs: IMY_PYTHON, else python3/python on PATH, else IMY's own."""
    return os.environ.get("IMY_PYTHON") or _find("python3", "python") or sys.executable


def _node_version(node: str) -> tuple[int, int]:
    try:
        text = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=30).stdout
    except (OSError, subprocess.TimeoutExpired):
        return (0, 0)
    match = re.match(r"v?(\d+)\.(\d+)", text.strip())
    return (int(match.group(1)), int(match.group(2))) if match else (0, 0)


def _dotnet_framework(dotnet: str) -> str:
    try:
        version = subprocess.run([dotnet, "--version"], capture_output=True, text=True, timeout=60).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        version = ""
    match = re.match(r"(\d+)\.", version)
    return f"net{match.group(1)}.0" if match else "net8.0"


def toolchain_for(artifact: BuildArtifact) -> Toolchain | None:
    """How to build and run the artifact, or None when the language has no runner."""
    language = artifact.language
    name = language.name
    path = str(artifact.path)
    exe_suffix = ".exe" if os.name == "nt" else ""
    binary = str(artifact.path.with_suffix(exe_suffix))
    if name == "python":
        return Toolchain(run=[python_command(), path])
    if name == "javascript":
        node = _need(language, "node", "nodejs")
        return Toolchain(run=[node, path], checks=[[node, "--check", path]])
    if name == "typescript":
        tsx = _find("tsx")
        if tsx:
            return Toolchain(run=[tsx, path])
        node = _need(language, "node", "nodejs")
        if _node_version(node) < (22, 6):
            raise RunnerError(
                "Running TypeScript needs Node.js 22.6 or newer, or `tsx`.",
                hint="Update Node.js, run `npm install -g tsx`, or use `imy run --to javascript`.",
            )
        return Toolchain(run=[node, "--experimental-strip-types", "--no-warnings", path])
    if name == "lua":
        luac = _find("luac", "luac5.4", "luac5.3")
        return Toolchain(
            run=[_need(language, "lua", "lua5.4", "lua5.3", "luajit"), path], checks=[[luac, "-p", path]] if luac else []
        )
    if name in ("ruby", "php", "perl"):
        tool = _need(language, name)
        flag = {"ruby": "-c", "php": "-l", "perl": "-c"}[name]
        return Toolchain(run=[tool, path], checks=[[tool, flag, path]])
    if name in ("julia", "elixir", "groovy", "ocaml"):
        return Toolchain(run=[_need(language, name), path])
    if name == "bash":
        shell = _need(language, "bash", "sh")
        return Toolchain(run=[shell, path], checks=[[shell, "-n", path]])
    if name == "powershell":
        return Toolchain(run=[_need(language, "pwsh", "powershell"), "-File", path])
    if name == "r":
        return Toolchain(run=[_need(language, "Rscript"), path])
    if name == "swift":
        return Toolchain(run=[_need(language, "swift"), path])
    if name == "dart":
        return Toolchain(run=[_need(language, "dart"), "run", path])
    if name == "haskell":
        return Toolchain(run=[_need(language, "runghc", "runhaskell"), path])
    if name == "nim":
        return Toolchain(run=[_need(language, "nim"), "r", "--hints:off", path])
    if name == "zig":
        return Toolchain(run=[_need(language, "zig"), "run", path])
    if name == "crystal":
        return Toolchain(run=[_need(language, "crystal"), "run", path])
    if name == "fsharp":
        return Toolchain(run=[_need(language, "dotnet"), "fsi", path])
    if name == "scala":
        cli = _find("scala-cli")
        if cli:
            return Toolchain(run=[cli, "run", path])
        return Toolchain(run=[_need(language, "scala"), path])
    if name == "sql":
        quoted = path.replace("\\", "\\\\").replace('"', '\\"')
        return Toolchain(run=[_need(language, "sqlite3"), ":memory:", f'.read "{quoted}"'])
    if name == "go":
        # Built first, so what the compiler refuses is caught before anything runs.
        return Toolchain(steps=[[_need(language, "go"), "build", "-o", binary, path]], run=[binary])
    if name == "java":
        java = _need(language, "java")
        javac = _find("javac")
        if javac is None:
            return Toolchain(run=[java, path])
        classes = str(artifact.folder / "classes")
        return Toolchain(steps=[[javac, "-d", classes, path]], run=[java, "-cp", classes, artifact.path.stem])
    if name == "rust":
        return Toolchain(
            steps=[[_need(language, "rustc"), "--edition", "2021", "-O", path, "-o", binary]], run=[binary]
        )
    if name == "c":
        return Toolchain(steps=[[_need(language, "cc", "gcc", "clang"), "-std=c11", "-O2", path, "-o", binary, "-lm"]], run=[binary])
    if name == "cpp":
        return Toolchain(steps=[[_need(language, "c++", "g++", "clang++"), "-std=c++17", "-O2", path, "-o", binary]], run=[binary])
    if name == "kotlin":
        jar = str(artifact.path.with_suffix(".jar"))
        return Toolchain(
            steps=[[_need(language, "kotlinc"), path, "-include-runtime", "-d", jar]], run=[_need(language, "java"), "-jar", jar]
        )
    if name == "asm":
        # The C compiler assembles the file and links it with the C library the program calls.
        # Code that reaches its data by absolute address links only as a fixed-position program.
        cc = _need(language, "cc", "gcc", "clang")
        return Toolchain(
            steps=[[cc, path, "-o", binary, "-lm"]], relaxed=[[cc, "-no-pie", path, "-o", binary, "-lm"]], run=[binary]
        )
    if name == "d":
        runner = _find("rdmd")
        if runner:
            return Toolchain(run=[runner, path])
        compiler = _find("dmd", "ldc2")
        if compiler:
            return Toolchain(steps=[[compiler, f"-of={binary}", path]], run=[binary])
        return Toolchain(steps=[[_need(language, "gdc", "rdmd", "dmd", "ldc2"), path, "-o", binary]], run=[binary])
    if name == "fortran":
        return Toolchain(steps=[[_need(language, "gfortran"), path, "-o", binary]], run=[binary])
    if name == "pascal":
        return Toolchain(steps=[[_need(language, "fpc"), f"-o{binary}", path]], run=[binary])
    if name == "cobol":
        return Toolchain(steps=[[_need(language, "cobc"), "-x", "-free", "-o", binary, path]], run=[binary])
    if name == "clojure":
        return Toolchain(run=[_need(language, "clojure", "clj", "bb"), path])
    if name == "scheme":
        return Toolchain(run=[_need(language, "guile", "guile3.0"), path])
    if name == "lisp":
        sbcl = _find("sbcl")
        if sbcl:
            return Toolchain(run=[sbcl, "--script", path])
        return Toolchain(run=[_need(language, "clisp", "sbcl"), path])
    if name == "tcl":
        return Toolchain(run=[_need(language, "tclsh", "tclsh8.6"), path])
    if name == "awk":
        return Toolchain(run=[_need(language, "awk", "gawk", "mawk"), "-f", path])
    if name == "v":
        return Toolchain(run=[_need(language, "v"), "run", path])
    if name == "odin":
        return Toolchain(run=[_need(language, "odin"), "run", path, "-file"])
    if name == "csharp":
        dotnet = _need(language, "dotnet")
        project = artifact.folder / f"{artifact.folder.name}.csproj"
        # IMY's own project file, written each time: one that came with the project (a downloaded
        # .imy folder) could have the build run anything.
        wanted = (
            '<Project Sdk="Microsoft.NET.Sdk">\n'
            "  <PropertyGroup>\n"
            "    <OutputType>Exe</OutputType>\n"
            f"    <TargetFramework>{_dotnet_framework(dotnet)}</TargetFramework>\n"
            "    <ImplicitUsings>enable</ImplicitUsings>\n"
            "    <Nullable>disable</Nullable>\n"
            "  </PropertyGroup>\n"
            "</Project>\n"
        )
        try:
            current = project.read_text(encoding="utf-8") if project.is_file() and not project.is_symlink() else None
        except (OSError, UnicodeDecodeError):
            current = None
        if current != wanted:
            try:
                write_atomic(project, wanted)
            except OSError as exc:
                raise RunnerError(f"Can't write {project}: {exc.strerror or exc}") from exc
        return Toolchain(run=[dotnet, "run", "--project", str(project), "--"])
    return None


@dataclass(frozen=True)
class _StepFailure:
    step: list[str]
    output: str


def _first_failure(steps: Sequence[list[str]], artifact: BuildArtifact, env: dict[str, str]) -> _StepFailure | None:
    """Run the build steps in order; the first that fails, with what it printed."""
    language = artifact.language
    for step in steps:
        try:
            built = subprocess.run(step, cwd=artifact.run_dir, env=env, capture_output=True, text=True, timeout=600)
        except subprocess.TimeoutExpired as exc:
            raise RunnerError(f"Building the {language.display} program took longer than 10 minutes.") from exc
        except OSError as exc:
            raise RunnerError(f"Couldn't start `{step[0]}`: {exc.strerror or exc}") from exc
        if built.returncode != 0:
            return _StepFailure(step=step, output=(built.stderr or built.stdout or "").strip())
    return None


# How much of a build tool's output is shown, and sent back to the model.
BUILD_REPORT_LINES = 30
BUILD_REPORT_CHARS = 3000


def build_report(output: str, artifact: BuildArtifact) -> str:
    """What the build tool said, short enough to show and to send to the model.

    The folders the program was built in are replaced by the file's name: the
    tool's message stays readable, and a person's folder names are not sent on.
    """
    text = output
    for folder in sorted({str(artifact.path.parent), str(artifact.folder), str(artifact.run_dir)}, key=len, reverse=True):
        if folder and folder != "/":
            text = text.replace(folder + os.sep, "").replace(folder, ".")
    lines = [line.rstrip() for line in text.splitlines() if line.strip()]
    if len(lines) > BUILD_REPORT_LINES:
        lines = lines[:BUILD_REPORT_LINES]
    report = "\n".join(lines)
    return report if len(report) <= BUILD_REPORT_CHARS else report[:BUILD_REPORT_CHARS].rstrip() + "\n…"


def report_headline(report: str) -> str:
    """The one line of a build report that says what is wrong: the first that names an error, else the first."""
    lines = [line.strip() for line in report.splitlines() if line.strip()]
    for line in lines:
        if re.search(r"\berror\b|\bfatal\b|undefined reference|syntax", line, re.IGNORECASE):
            return line
    return lines[0] if lines else ""


def _build_failed(failure: _StepFailure, artifact: BuildArtifact, headline: str) -> BuildFailed:
    tail = failure.output.splitlines()[-15:]
    return BuildFailed(
        headline + (":\n" + "\n".join(tail) if tail else "."),
        tool=Path(failure.step[0]).name,
        report=build_report(failure.output, artifact) or f"{Path(failure.step[0]).name} failed without a message",
    )


def program_environment(workspace: Workspace) -> dict[str, str]:
    env = dict(os.environ)
    env.pop("IMY_API_KEY", None)
    env["IMY_PROJECT_ROOT"] = str(workspace.root)
    env["IMY_VFS_ROOT"] = str(workspace.vfs)
    env.setdefault("PYTHONDONTWRITEBYTECODE", "1")
    # A line shows when the program prints it. Where the output is not a terminal (App Studio's
    # console, a log, a detached run) Python otherwise keeps it back until the program ends or
    # 8 KB have gathered: a countdown showed nothing and then everything, a server's "listening"
    # never came. The person's own setting, an empty one too, is kept.
    env.setdefault("PYTHONUNBUFFERED", "1")
    return env


def prepare_program(artifact: BuildArtifact, workspace: Workspace, *, check_syntax: bool = False) -> Toolchain:
    """Build the program (when its language needs it) and say how to start it. Nothing of the program runs.

    ``check_syntax`` also runs the language's own syntax check, where it has one
    and no build step (node --check, ruby -c, ...): for code that is new. A build
    or check that fails raises BuildFailed, which carries what the tool said.
    """
    language = artifact.language
    # What the build writes beside the program (the binary, a jar, classes, the log): never through a link.
    for own in (
        artifact.path.with_suffix(".exe" if os.name == "nt" else ""),
        artifact.path.with_suffix(".jar"),
        artifact.path.with_suffix(".log"),
        artifact.folder / "classes",
        artifact.folder / f"{artifact.folder.name}.csproj",
    ):
        refuse_links(workspace, own)
    toolchain = toolchain_for(artifact)
    if toolchain is None:
        if language.name in NOT_RUNNABLE:
            raise RunnerError(
                f"{language.display} isn't a program to run.",
                hint=f"It was built at {artifact.path}; open it in a browser, or run `imy run --serve` to serve it.",
            )
        raise RunnerError(
            f"IMY can convert to {language.display} but has no runner for it here.",
            hint=f"Use `imy convert --to {language.name}` and run the file with your own tools.",
        )
    env = program_environment(workspace)
    failure = _first_failure(toolchain.steps, artifact, env)
    if failure is not None and toolchain.relaxed:
        failure = _first_failure(toolchain.relaxed, artifact, env)
    if failure is not None:
        raise _build_failed(failure, artifact, f"Building the {language.display} program failed")
    if check_syntax:
        failure = _first_failure(toolchain.checks, artifact, env)
        if failure is not None:
            raise _build_failed(failure, artifact, f"The {language.display} program has a mistake its own tool found")
    return toolchain


def start_program(
    toolchain: Toolchain,
    artifact: BuildArtifact,
    workspace: Workspace,
    *,
    args: Sequence[str] = (),
    timeout: float | None = None,
    detach: bool = False,
) -> RunOutcome:
    """Run a prepared program with the terminal's input and output."""
    env = program_environment(workspace)
    command = [*toolchain.run, *args]
    if detach:
        log_path = refuse_links(workspace, artifact.path.with_name(artifact.path.stem + ".log"))
        try:
            # Never through a link that came with the project (refused above; O_NOFOLLOW for the moment between).
            fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o644)
            log = os.fdopen(fd, "wb")
        except OSError as exc:
            raise RunnerError(f"Can't open the log {log_path}: {exc.strerror or exc}") from exc
        with log:
            try:
                proc = subprocess.Popen(
                    command,
                    cwd=artifact.run_dir,
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            except OSError as exc:
                raise RunnerError(f"Couldn't start `{command[0]}`: {exc.strerror or exc}") from exc
        return RunOutcome(exit_code=0, command=command, pid=proc.pid, log_path=log_path)
    ended = run_attached(command, cwd=artifact.run_dir, env=env, timeout=timeout)
    return RunOutcome(exit_code=ended.exit_code, command=command, timed_out=ended.timed_out)


@dataclass(frozen=True)
class Ended:
    exit_code: int
    timed_out: bool = False


# How long a program asked to stop (SIGTERM) gets before it is made to (SIGKILL).
STOP_GRACE_SECONDS = 2.0
# How long a program interrupted from outside IMY gets to end on its own after the one SIGINT it is passed.
INTERRUPT_GRACE_SECONDS = 5.0


def exit_status(code: int) -> int:
    """How a program ended, as a shell says it: ended by signal N is 128 + N (Python's -N would leave IMY as 256 - N)."""
    return 128 - code if code < 0 else code


def run_attached(command: Sequence[str], *, cwd: Path, env: dict[str, str], timeout: float | None = None) -> Ended:
    """Run ``command`` with the terminal's input and output until it ends, or until ``timeout`` seconds pass.

    At a terminal where IMY is in front, the program becomes a job of its own, as a shell runs
    one: its own process group, put in front. Ctrl+C then reaches the program alone, once (IMY
    used to pass it a second one, which cut its own Ctrl+C handling short), and Ctrl+Z stops it
    and IMY together, so the shell gets the terminal back. When time runs out, the program and
    everything it started (tsx's node, the program `dotnet run` builds, ...) are asked to stop,
    then made to after two seconds. The terminal gets back IMY and the settings it had before.

    Without a terminal (App Studio, a pipe) the program stays in IMY's process group, so stopping
    IMY's group stops it too; a time-out then stops the program and every program it started.
    """
    posix = os.name == "posix" and hasattr(os, "tcsetpgrp")
    tty = _terminal_in_front() if posix else None
    own_group = tty is not None
    saved = _terminal_settings(tty) if tty is not None else None
    try:
        proc = subprocess.Popen(list(command), cwd=cwd, env=env, **({"process_group": 0} if own_group else {}))
    except OSError as exc:
        raise RunnerError(f"Couldn't start `{command[0]}`: {exc.strerror or exc}") from exc
    if not posix:
        return _wait_plain(proc, timeout)
    in_front = False
    try:
        if tty is not None:
            in_front = _hand_terminal(tty, proc.pid)
        return _wait_posix(proc, timeout, tty=tty if in_front else None, own_group=own_group, saved=saved)
    except BaseException:
        # IMY itself is ending (a hang-up, a kill, an error): nothing it started is left running.
        if proc.returncode is None:
            _stop(proc, own_group)
        raise
    finally:
        if in_front:
            _take_terminal_back(tty, proc.pid)
        if saved is not None and _in_front(tty):
            _restore_terminal(tty, saved)


def _wait_plain(proc: subprocess.Popen[bytes], timeout: float | None) -> Ended:
    """Where there are no process groups (Windows)."""
    try:
        return Ended(exit_status(proc.wait(timeout=timeout)))
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        return Ended(124, timed_out=True)
    except KeyboardInterrupt:
        proc.terminate()
        try:
            proc.wait(timeout=INTERRUPT_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        return Ended(130)


def _wait_posix(
    proc: subprocess.Popen[bytes], timeout: float | None, *, tty: int | None, own_group: bool, saved: list[object] | None
) -> Ended:
    deadline = None if timeout is None else time.monotonic() + timeout
    flags = os.WUNTRACED if tty is not None else 0
    while True:
        try:
            if deadline is None:
                pid, status = os.waitpid(proc.pid, flags)
            else:
                pid, status = os.waitpid(proc.pid, flags | os.WNOHANG)
                if pid == 0:
                    if time.monotonic() >= deadline:
                        _stop(proc, own_group)
                        return Ended(124, timed_out=True)
                    time.sleep(0.05)
                    continue
        except ChildProcessError:
            proc.returncode = proc.returncode if proc.returncode is not None else 0
            return Ended(exit_status(proc.returncode))
        except KeyboardInterrupt:
            if own_group:
                # With the program in front, this terminal's Ctrl+C reaches the program alone:
                # IMY itself was interrupted, and passes it on, once.
                _send(proc, own_group, signal.SIGINT, [])
            # Sharing IMY's process group, the program got the same interrupt (Ctrl+C at a
            # terminal, a signal to the group); a second one cut its own Ctrl+C handling short.
            # It gets time to end on its own; a second Ctrl+C, or the time running out, stops it.
            if _wait_a_while(proc, INTERRUPT_GRACE_SECONDS):
                return Ended(exit_status(proc.returncode or 0))
            _stop(proc, own_group)
            return Ended(130)
        if os.WIFSTOPPED(status):
            # Ctrl+Z stopped the program: IMY steps aside too, so the shell has the terminal.
            # Once IMY is continued (fg), the program is put back in front and continued.
            assert tty is not None
            _take_terminal_back(tty, proc.pid)
            if saved is not None and _in_front(tty):
                _restore_terminal(tty, saved)
            with contextlib.suppress(OSError):
                os.killpg(os.getpgrp(), signal.SIGTSTP)
            with contextlib.suppress(OSError):
                if os.tcgetpgrp(tty) == os.getpgrp():
                    saved = _terminal_settings(tty) or saved
                    _hand_terminal(tty, proc.pid)
            with contextlib.suppress(OSError):
                os.killpg(proc.pid, signal.SIGCONT)
            continue
        proc.returncode = os.waitstatus_to_exitcode(status)
        return Ended(exit_status(proc.returncode))


def _wait_a_while(proc: subprocess.Popen[bytes], seconds: float) -> bool:
    """Whether the program ended within ``seconds``."""
    try:
        proc.wait(timeout=seconds)
        return True
    except subprocess.TimeoutExpired:
        return False


def _terminal_in_front() -> int | None:
    """The terminal IMY reads and writes when IMY's process group is in front on it (it gets the keys), else None.

    Output going elsewhere (``imy run x | less``) keeps the program in IMY's group: what reads
    the terminal there (less) is in that group too, and has to stay in front.
    """
    try:
        fd = sys.stdin.fileno()
        if os.isatty(fd) and os.isatty(sys.stdout.fileno()) and os.tcgetpgrp(fd) == os.getpgrp():
            return fd
    except (AttributeError, ValueError, OSError):
        pass
    return None


def _terminal_settings(tty: int) -> list[object] | None:
    try:
        import termios

        return termios.tcgetattr(tty)
    except Exception:  # termios.error, ImportError (no termios), OSError
        return None


def _restore_terminal(tty: int, saved: list[object]) -> None:
    """The terminal's settings as they were before the program (one ended mid-way can leave it in raw mode)."""
    with contextlib.suppress(Exception):
        import termios

        _without_ttou(lambda: termios.tcsetattr(tty, termios.TCSADRAIN, saved))


def _hand_terminal(tty: int, pgid: int) -> bool:
    """Put the program's process group in front on the terminal, and continue it in case it stopped
    reading before it was there. False when the terminal can't be handed over."""
    try:
        os.tcsetpgrp(tty, pgid)
    except OSError:
        return False
    with contextlib.suppress(OSError):
        os.killpg(pgid, signal.SIGCONT)
    return True


def _take_terminal_back(tty: int, program: int) -> None:
    """Put IMY back in front, when the program's group is what is in front. Never from the shell:
    after Ctrl+Z and `bg`, the shell has the terminal and keeps it."""
    with contextlib.suppress(OSError):
        if os.tcgetpgrp(tty) == program:
            _without_ttou(lambda: os.tcsetpgrp(tty, os.getpgrp()))


def _in_front(tty: int | None) -> bool:
    try:
        return tty is not None and os.tcgetpgrp(tty) == os.getpgrp()
    except OSError:
        return False


def _without_ttou(action: Callable[[], object]) -> None:
    """Do ``action`` with SIGTTOU held back: a process group not in front may then still set the terminal."""
    held = getattr(signal, "pthread_sigmask", None)
    if held is None or not hasattr(signal, "SIGTTOU"):
        action()
        return
    previous = held(signal.SIG_BLOCK, {signal.SIGTTOU})
    try:
        action()
    finally:
        held(signal.SIG_SETMASK, previous)


def _family(proc: subprocess.Popen[bytes], own_group: bool) -> list[int]:
    """The program and what it started, when it shares IMY's process group (its own group is signalled whole)."""
    return [] if own_group else [proc.pid, *_descendants(proc.pid)]


def _send(proc: subprocess.Popen[bytes], own_group: bool, sig: int, family: Sequence[int]) -> None:
    if own_group:
        with contextlib.suppress(OSError):
            os.killpg(proc.pid, sig)
        return
    for pid in family or [proc.pid]:
        if pid == os.getpid():
            continue
        with contextlib.suppress(OSError):
            os.kill(pid, sig)


def _stop(proc: subprocess.Popen[bytes], own_group: bool) -> None:
    """Ask the program, and everything it started, to stop (SIGTERM); make them (SIGKILL) after STOP_GRACE_SECONDS."""
    # Who belongs to it is read first: what a program started is no longer its child once it ends.
    family = _family(proc, own_group)
    _send(proc, own_group, signal.SIGTERM, family)
    deadline = time.monotonic() + STOP_GRACE_SECONDS
    while time.monotonic() < deadline:
        proc.poll()
        if not _any_running(proc, own_group, family):
            break
        time.sleep(0.05)
    _send(proc, own_group, getattr(signal, "SIGKILL", signal.SIGTERM), family)
    with contextlib.suppress(OSError, subprocess.TimeoutExpired):
        proc.wait(timeout=5)


def _any_running(proc: subprocess.Popen[bytes], own_group: bool, family: Sequence[int]) -> bool:
    if own_group:
        try:
            os.killpg(proc.pid, 0)
        except ProcessLookupError:
            return False
        except OSError:
            return True
        # An ended program waits in the list until its parent collects it: only running ones count.
        return proc.returncode is None or _group_has_running(proc.pid)
    return any(_running(pid) for pid in family)


def _running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return True
    return _state(pid) not in ("Z", "X")


def _state(pid: int) -> str:
    try:
        with open(f"/proc/{pid}/stat", "rb") as handle:
            data = handle.read()
    except OSError:
        return ""
    return data[data.rfind(b")") + 2 :].split(b" ", 1)[0].decode("ascii", "replace")


def _group_has_running(pgid: int) -> bool:
    try:
        names = os.listdir("/proc")
    except OSError:
        return True
    for name in names:
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/stat", "rb") as handle:
                data = handle.read()
        except OSError:
            continue
        fields = data[data.rfind(b")") + 2 :].split()
        if len(fields) > 2 and fields[2] == str(pgid).encode() and fields[0] not in (b"Z", b"X"):
            return True
    return False


def _descendants(pid: int) -> list[int]:
    """Every program ``pid`` started, and what those started (read from /proc, else from `ps`)."""
    children: dict[int, list[int]] = {}
    try:
        names = os.listdir("/proc")
    except OSError:
        names = None
    if names is not None:
        for name in names:
            if not name.isdigit():
                continue
            try:
                with open(f"/proc/{name}/stat", "rb") as handle:
                    data = handle.read()
            except OSError:
                continue
            fields = data[data.rfind(b")") + 2 :].split()
            if len(fields) > 1 and fields[1].isdigit():
                children.setdefault(int(fields[1]), []).append(int(name))
    else:
        try:
            listing = subprocess.run(["ps", "-A", "-o", "pid=,ppid="], capture_output=True, text=True, timeout=10).stdout
        except (OSError, subprocess.TimeoutExpired):
            listing = ""
        for line in listing.splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                children.setdefault(int(parts[1]), []).append(int(parts[0]))
    found: list[int] = []
    waiting = [pid]
    while waiting:
        for child in children.get(waiting.pop(), []):
            if child != pid and child not in found:
                found.append(child)
                waiting.append(child)
    return found


def run_artifact(
    artifact: BuildArtifact,
    workspace: Workspace,
    *,
    args: Sequence[str] = (),
    timeout: float | None = None,
    detach: bool = False,
    check_syntax: bool = False,
) -> RunOutcome:
    """Build (when the language needs it) and run the program with the terminal's input and output."""
    toolchain = prepare_program(artifact, workspace, check_syntax=check_syntax)
    return start_program(toolchain, artifact, workspace, args=args, timeout=timeout, detach=detach)


class _SiteHandler(SimpleHTTPRequestHandler):
    """Serves the built site and nothing outside it: a link in the site's folder (one can come with
    a project's .imy folder) would otherwise hand out whatever it leads to, to anything on this
    machine that asks localhost (on a phone, any app)."""

    def translate_path(self, path: str) -> str:
        translated = super().translate_path(path)
        root = os.path.realpath(self.directory)
        real = os.path.realpath(translated)
        if real != root and not real.startswith(root.rstrip(os.sep) + os.sep):
            return os.path.join(root, ".imy-outside-the-site", "missing")  # answered 404
        return translated


def serve_folder(folder: Path, port: int) -> None:
    """Serve a built website on http://127.0.0.1:<port> until Ctrl+C."""
    handler = partial(_SiteHandler, directory=str(folder))
    try:
        server = ThreadingHTTPServer(("127.0.0.1", port), handler)
    except OSError as exc:
        raise RunnerError(f"Can't serve on port {port}: {exc.strerror or exc}", hint="Pick another port with --port.") from exc
    with server:
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
