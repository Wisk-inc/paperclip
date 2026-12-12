"""The hidden ``.imy/`` folder next to your code and its virtual file system.

Layout::

    .imy/
      build/          compiled programs (one file per .imy source and target)
      cache/          deterministic compile cache (one JSON file per key)
      vfs/            real locations behind ship ("/virtual:paths") and mirrored web resources
      repos/          repositories cloned by `imy inject`
      console/        the scratch file behind `imy console`
      manifest.json   virtual path -> real path map
      memory.json     optional project-local memory (created by `imy init --local-memory`)
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import stat
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

import httpx2

from .errors import RunnerError
from .parser import ParsedSource
from .prompts import WebResourceNote

WORKSPACE_DIR = ".imy"
MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024


@dataclass(frozen=True)
class Workspace:
    root: Path

    @classmethod
    def discover(cls, start: Path, *, home: Path | None = None) -> Workspace:
        """The nearest folder (from ``start`` upward) that has a .imy/ workspace, else ``start``'s folder.

        IMY's own home is never a project's workspace: neither the one in use (``home``) nor
        the default ``~/.imy``, which stays behind when IMY_HOME points somewhere else. Found
        on the way up, it would make every project under the home folder share one build
        folder and read the old global memory as its own.
        """
        origin = start.resolve()
        if origin.is_file() or not origin.exists():
            origin = origin.parent
        skip = set()
        for folder in (home, Path.home() / WORKSPACE_DIR):
            if folder is not None:
                try:
                    skip.add(folder.resolve())
                except (OSError, RuntimeError):
                    continue
        for candidate in (origin, *origin.parents):
            marker = candidate / WORKSPACE_DIR
            if marker.is_dir() and marker.resolve() not in skip:
                return cls(candidate)
        return cls(origin)

    @property
    def dot(self) -> Path:
        return self.root / WORKSPACE_DIR

    @property
    def build(self) -> Path:
        return self.dot / "build"

    @property
    def cache(self) -> Path:
        return self.dot / "cache"

    @property
    def vfs(self) -> Path:
        return self.dot / "vfs"

    @property
    def repos(self) -> Path:
        return self.dot / "repos"

    @property
    def console(self) -> Path:
        return self.dot / "console"

    @property
    def manifest(self) -> Path:
        return self.dot / "manifest.json"

    @property
    def local_memory(self) -> Path:
        return self.dot / "memory.json"

    def ensure(self) -> None:
        ignore = self.dot / ".gitignore"
        for place in (self.build, self.cache, self.vfs, self.console, self.repos, self.manifest, self.local_memory, ignore):
            refuse_links(self, place)
        try:
            for folder in (self.dot, self.build, self.cache, self.vfs):
                folder.mkdir(parents=True, exist_ok=True)
            # Made only when missing ("x" never opens what is already there, a link included).
            with contextlib.suppress(FileExistsError), open(ignore, "x", encoding="utf-8") as handle:
                handle.write("*\n")
        except OSError as exc:
            raise RunnerError(f"Can't create the IMY workspace in {self.dot}: {exc.strerror or exc}") from exc


def _link_target(path: Path) -> str | None:
    """Where ``path`` leads when it is a link (a symbolic link, or a junction on Windows), else None."""
    try:
        info = os.lstat(path)
    except OSError:
        return None
    reparse = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    if not stat.S_ISLNK(info.st_mode) and not (reparse and getattr(info, "st_file_attributes", 0) & reparse):
        return None
    try:
        return os.readlink(path)
    except OSError:
        return "another place"


def link_on_the_way(workspace: Workspace, path: Path) -> Path | None:
    """The first link from the project's .imy folder down to ``path`` (``path`` itself included), else None.

    Only what lies inside .imy/ is looked at. The .imy folder of the person's own home folder
    is theirs to place where they like; every other .imy folder is a project's.
    """
    dot = workspace.dot
    try:
        parts = path.relative_to(dot).parts
    except ValueError:
        return None
    steps = [dot.joinpath(*parts[:count]) for count in range(len(parts) + 1)]
    if _is_home_folder(workspace.root):
        steps = steps[1:]
    for step in steps:
        if _link_target(step) is not None:
            return step
    return None


def _is_home_folder(folder: Path) -> bool:
    try:
        return folder.resolve() == Path.home().resolve()
    except (OSError, RuntimeError):
        return False


def refuse_links(workspace: Workspace, path: Path) -> Path:
    """``path`` (in the project's .imy folder) once nothing on the way to it, the file itself included, is a link.

    A downloaded or cloned project can bring an .imy folder of its own. A link in it would send
    what IMY writes there (a program, its log, a download, a program's own files) to some other
    place on the machine, over whatever is there. IMY writes through no link: RunnerError names it.
    """
    found = link_on_the_way(workspace, path)
    if found is not None:
        raise RunnerError(
            f"{found} is a link (to {_link_target(found)}). IMY writes only inside the project's own .imy folder, never through a link.",
            hint="Remove that link itself (not what it leads to) and run again; IMY makes the folders it needs.",
        )
    return path


def virtual_location(virtual: str) -> str:
    """'/file:paths' -> 'file/paths' (deterministic, never escapes the vfs folder)."""
    cleaned = virtual.strip().replace("\\", "/").replace(":", "/")
    parts = [part for part in cleaned.split("/") if part not in ("", ".", "..")]
    safe = [re.sub(r"[^A-Za-z0-9._-]", "_", part)[:80] for part in parts]
    return "/".join(safe) if safe else "root"


def web_location(url: str) -> str:
    tail = url.split("?", 1)[0].split("#", 1)[0].rstrip("/").rsplit("/", 1)[-1] or "index"
    name = re.sub(r"[^A-Za-z0-9._-]", "_", tail)[:80]
    digest = hashlib.sha256(url.encode("utf-8")).hexdigest()[:10]
    return f"web/{digest}-{name}"


def _relative(target: Path, start: Path) -> str:
    return Path(os.path.relpath(target, start)).as_posix()


@dataclass
class VirtualFileMap:
    """Where every virtual path and mirrored web resource really lives."""

    virtual_paths: dict[str, str] = field(default_factory=dict)
    absolute: dict[str, Path] = field(default_factory=dict)
    web: list[WebResourceNote] = field(default_factory=list)
    web_files: dict[str, Path] = field(default_factory=dict)


def map_virtual_files(parsed: ParsedSource, workspace: Workspace, run_dir: Path) -> VirtualFileMap:
    vmap = VirtualFileMap()
    for virtual in parsed.virtual_paths:
        real = workspace.vfs / virtual_location(virtual.path)
        vmap.absolute[virtual.path] = real
        vmap.virtual_paths[virtual.path] = _relative(real, run_dir)
    seen: set[str] = set()
    for resource in parsed.web_resources:
        if resource.url in seen:
            continue
        seen.add(resource.url)
        if resource.mirrored:
            real = workspace.vfs / web_location(resource.url)
            vmap.web_files[resource.url] = real
            vmap.web.append(WebResourceNote(url=resource.url, line=resource.line, local_path=_relative(real, run_dir)))
        else:
            vmap.web.append(WebResourceNote(url=resource.url, line=resource.line, local_path=None))
    return vmap


def download(url: str, destination: Path, *, timeout: float = 60.0, transport: object | None = None) -> None:
    """Fetch one web resource into the vfs (size-capped, atomic)."""
    options: dict[str, object] = {"timeout": timeout, "follow_redirects": True}
    if transport is not None:
        options["transport"] = transport
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".download.", dir=destination.parent)
    except OSError as exc:
        raise RunnerError(f"Couldn't save {url} in {destination.parent}: {exc.strerror or exc}") from exc
    try:
        with os.fdopen(fd, "wb") as handle, httpx2.Client(**options) as client:
            with client.stream("GET", url) as response:
                if response.status_code >= 400:
                    raise RunnerError(f"Downloading {url} failed with HTTP {response.status_code}.")
                total = 0
                for chunk in response.iter_bytes():
                    total += len(chunk)
                    if total > MAX_DOWNLOAD_BYTES:
                        raise RunnerError(f"{url} is larger than {MAX_DOWNLOAD_BYTES // (1024 * 1024)} MB; IMY won't mirror it.")
                    handle.write(chunk)
        os.replace(tmp, destination)
    except httpx2.TimeoutException as exc:
        raise RunnerError(f"Downloading {url} timed out after {timeout:g} seconds.") from exc
    except httpx2.TooManyRedirects as exc:
        raise RunnerError(f"Couldn't download {url}: it sends IMY from one address to another without end.") from exc
    except (httpx2.HTTPError, httpx2.InvalidURL, httpx2.StreamError) as exc:
        raise RunnerError(f"Couldn't download {url}: {exc}") from exc
    except OSError as exc:
        raise RunnerError(f"Couldn't save {url} in {destination.parent}: {exc.strerror or exc}") from exc
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def prepare_virtual_files(
    vmap: VirtualFileMap,
    workspace: Workspace,
    *,
    offline: bool = False,
    refresh: bool = False,
    transport: object | None = None,
) -> list[str]:
    """Create parent folders, mirror web resources and write the manifest. Returns what was downloaded."""
    downloaded: list[str] = []
    # The program reads and writes these itself: none of them may lead out of the project.
    for real in (*vmap.absolute.values(), *vmap.web_files.values(), workspace.manifest):
        refuse_links(workspace, real)
    try:
        for real in vmap.absolute.values():
            real.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise RunnerError(f"Can't create the virtual file folders: {exc.strerror or exc}") from exc
    for url, real in vmap.web_files.items():
        if real.exists() and not refresh:
            continue
        if offline:
            raise RunnerError(
                f"The program needs {url}, which isn't mirrored yet.", hint="Run once without --offline to download it."
            )
        download(url, real, transport=transport)
        downloaded.append(url)
    manifest = {
        "virtual_paths": {virtual: str(real) for virtual, real in sorted(vmap.absolute.items())},
        "web_resources": {url: str(real) for url, real in sorted(vmap.web_files.items())},
    }
    try:
        workspace.dot.mkdir(parents=True, exist_ok=True)
        existing: dict[str, dict[str, str]] = {}
        if workspace.manifest.exists():
            try:
                loaded = json.loads(workspace.manifest.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    existing = {k: v for k, v in loaded.items() if isinstance(v, dict)}
            except (OSError, ValueError):
                existing = {}
        for section, values in manifest.items():
            merged = dict(existing.get(section, {}))
            merged.update(values)
            existing[section] = dict(sorted(merged.items()))
        write_atomic(workspace.manifest, json.dumps(existing, indent=2) + "\n")
    except OSError as exc:
        raise RunnerError(f"Can't write {workspace.manifest}: {exc.strerror or exc}") from exc
    return downloaded


def write_atomic(path: Path, text: str) -> None:
    """Write ``text`` to ``path`` all at once: a new file takes the old one's place (a link there is replaced, not followed)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".write.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
