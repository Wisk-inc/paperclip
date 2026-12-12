"""Reading IMY source and checking what the model wrote: what used to be read wrongly
(a function whose brace opens on the next line, a UTF-16 file, a quoted .env value with a
comment) or refused although valid (Perl's $#, Groovy's 'strings', Pascal's '', C's %%), or
let through although wrong (a page styled because of one word, a list message from parts
found anywhere, a shortcut written with a space)."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from conftest import write
from imy.config import EnvView, ImyConfig, environment, load_config, read_dotenv, save_config
from imy.errors import ConfigError, ErrorCode, LLMResponseError, SourceFileError
from imy.languages import resolve_language
from imy.llm_client import AutomaBridgeClient, ChatMessage, LLMRequest, build_client
from imy.parser import parse_text, read_source
from imy.postprocess import check_output
from imy.static_rules import check

HEADER = '# ("moves the player around the map")\n'


def codes(source: str) -> list[ErrorCode]:
    return [diag.code for diag in check(parse_text(HEADER + source), set()).diagnostics]


class TestFunctionsWithTheBraceBelow:
    SOURCE = 'def greet(person)\n{\n    show ("Hello " + person)\n}\ngreet ("Ava")\n'

    def test_the_body_belongs_to_the_function(self) -> None:
        parsed = parse_text(HEADER + self.SOURCE)
        assert [line.in_function for line in parsed.lines[2:5]] == [True, True, True]
        assert codes(self.SOURCE) == []
        assert "show" in parsed.functions[0].text and parsed.functions[0].text.rstrip().endswith("}")


class TestShortcuts:
    def test_a_shortcut_written_with_a_space_counts(self) -> None:
        parsed = parse_text(HEADER + "player = 1\nplayer. autohook\nplayer . autodetect\n")
        assert [shortcut.token for shortcut in parsed.shortcuts] == [".autohook", ".autodetect"]
        assert ErrorCode.SHORTCUT_LIMIT_EXCEEDED in codes("player = 1\nplayer. autohook\nplayer . autodetect\n")

    def test_a_name_used_in_its_own_first_definition_is_reported(self) -> None:
        assert codes("count = count + 1\nshow (count)\n") == [ErrorCode.EXECUTION_ORDER_VIOLATION]
        assert codes("count = 5\ncount = count + 1\nshow (count)\n") == []


class TestValidProgramsPass:
    PARSED = parse_text('# ("prints a list and a share")\nshow ("it\'s 100% done, friend")\n')

    def check(self, code: str, language: str) -> list[ErrorCode]:
        return [diag.code for diag in check_output(code, resolve_language(language), self.PARSED).diagnostics]

    def test_perl_last_index_is_not_a_comment(self) -> None:
        code = 'my @items = (1, 2, 3);\nmy $last = $#items;\nprint "last: $last\\n";\nprint "it\'s 100% done, friend\\n";\n'
        assert ErrorCode.COMMENTS_IN_OUTPUT not in self.check(code, "perl")
        assert ErrorCode.COMMENTS_IN_OUTPUT in self.check(code + "# note\n", "perl")

    def test_groovy_single_quoted_text_is_a_string(self) -> None:
        code = "def site = 'http://example.com/a'\nprintln \"it's 100% done, friend\"\n"
        assert ErrorCode.COMMENTS_IN_OUTPUT not in self.check(code, "groovy")

    def test_doubled_quotes_and_percent_signs_keep_the_message(self) -> None:
        assert self.check("program P;\nbegin\n  writeln('it''s 100% done, friend');\nend.\n", "pascal") == []
        assert self.check("SELECT 'it''s 100% done, friend';\n", "sql") == []
        assert self.check('#include <stdio.h>\nint main(void) {\n    printf("it\'s 100%% done, friend\\n");\n    return 0;\n}\n', "c") == []


class TestPagesAndMessages:
    def test_one_style_word_in_a_message_does_not_let_a_page_add_styling(self) -> None:
        parsed = parse_text('# ("a page that asks for a size")\nshow ("Pick your size now")\n')
        page = '<!DOCTYPE html>\n<html>\n<head>\n<style>p { color: red; }</style>\n</head>\n<body>\n<p>Pick your size now</p>\n</body>\n</html>\n'
        found = [diag.code for diag in check_output(page, resolve_language("html"), parsed).diagnostics]
        assert ErrorCode.INVENTED_STYLING in found

    def test_styling_the_code_sets_is_allowed(self) -> None:
        parsed = parse_text('# ("a page with a red title")\ntitle = "Pick your size now"\ntitle.color = "red"\n')
        page = '<!DOCTYPE html>\n<html>\n<head>\n<style>h1 { color: red; }</style>\n</head>\n<body>\n<h1>Pick your size now</h1>\n</body>\n</html>\n'
        found = [diag.code for diag in check_output(page, resolve_language("html"), parsed).diagnostics]
        assert ErrorCode.INVENTED_STYLING not in found

    def test_a_list_message_needs_its_parts_together_and_in_order(self) -> None:
        parsed = parse_text('# ("prints the three colours")\nshow ("red, green, blue")\n')
        python = resolve_language("python")
        joined = 'print(", ".join(["red", "green", "blue"]))\n'
        assert check_output(joined, python, parsed).diagnostics == []
        scattered = 'red = "red"\nprint("blue")\nx = "something else entirely and long enough"\nprint("green")\n'
        assert [d.code for d in check_output(scattered, python, parsed).diagnostics] == [ErrorCode.MESSAGE_NOT_PRESERVED]


class TestReadingFiles:
    def test_a_utf16_file_is_read_as_text(self, tmp_path: Path) -> None:
        text = '# ("prints a greeting on the screen")\nshow ("héllo")\n'
        path = tmp_path / "hello16.imy"
        path.write_bytes(text.encode("utf-16"))
        assert read_source(path) == text
        (tmp_path / "binary.imy").write_bytes(b"\x00\x01\x02")
        with pytest.raises(SourceFileError):
            read_source(tmp_path / "binary.imy")

    def test_a_quoted_value_with_a_comment_after_it(self, tmp_path: Path) -> None:
        path = write(tmp_path / ".env", 'IMY_MODEL="claude-opus-5-5"  # the one I use\nIMY_TARGET=\'lua\' # games\nPLAIN=a b # c\nESCAPED="a\\"b"\n')
        assert read_dotenv(path) == {"IMY_MODEL": "claude-opus-5-5", "IMY_TARGET": "lua", "PLAIN": "a b", "ESCAPED": 'a"b'}


REQUEST = LLMRequest(system="You are the compiler", messages=(ChatMessage("user", "compile this"),), max_output_tokens=2048, json_schema={"type": "object"})

BRIDGE = r'''
import json, sys
request = json.loads(sys.stdin.read())
if request["model"] == "cut":
    print(json.dumps({"ok": True, "text": "{\"status\": \"ok\", \"compiled_co", "model": "cut", "stopReason": "length"}))
else:
    print(json.dumps({"ok": True, "text": "line one line two\u0085three", "model": request["model"]}, ensure_ascii=False))
'''


class TestFreeModelAnswers:
    def client(self, tmp_path: Path, model: str) -> AutomaBridgeClient:
        script = tmp_path / "bridge.py"
        script.write_text(BRIDGE, encoding="utf-8")
        return AutomaBridgeClient(command=[sys.executable, str(script)], model=model, timeout=30)

    def test_a_cut_off_answer_is_said_to_be_cut_off(self, tmp_path: Path) -> None:
        with pytest.raises(LLMResponseError) as caught:
            self.client(tmp_path, "cut").complete(REQUEST)
        assert "cut off" in caught.value.message

    def test_an_answer_with_unicode_line_separators_arrives_whole(self, tmp_path: Path) -> None:
        assert self.client(tmp_path, "free/one").complete(REQUEST).text == "line one line two\u0085three"


class TestDotenvServers:
    def test_a_dotenv_server_is_never_given_a_saved_anthropic_key(self, isolated: Path) -> None:
        save_config(ImyConfig(provider="anthropic", api_key="sk-ant-saved"))
        write(isolated / ".env", "IMY_BASE_URL=http://127.0.0.1:9999\n")
        env = environment(isolated)
        with pytest.raises(ConfigError) as caught:
            build_client(load_config(isolated, env=env), env)
        assert "IMY_BASE_URL" in caught.value.message and "sk-ant-saved" not in caught.value.message

    def test_nor_your_own_key_for_a_local_model_server(self, isolated: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("IMY_API_KEY", "sk-mine")
        write(isolated / ".env", "IMY_PROVIDER=openai-compatible\nIMY_BASE_URL=http://127.0.0.1:9999/v1\n")
        env = environment(isolated)
        with pytest.raises(ConfigError):
            build_client(load_config(isolated, env=env), env)

    def test_a_local_model_server_with_its_own_key_or_none_is_fine(self, isolated: Path) -> None:
        write(isolated / ".env", "IMY_PROVIDER=openai-compatible\nIMY_BASE_URL=http://127.0.0.1:9999/v1\nIMY_API_KEY=local-only\n")
        env = environment(isolated)
        assert build_client(load_config(isolated, env=env), env).provider == "openai-compatible"
        write(isolated / ".env", "IMY_PROVIDER=openai-compatible\nIMY_BASE_URL=http://127.0.0.1:9999/v1\n")
        env = environment(isolated)
        assert build_client(load_config(isolated, env=env), env).provider == "openai-compatible"

    def test_the_address_you_saved_yourself_is_fine(self, isolated: Path) -> None:
        save_config(ImyConfig(provider="openai-compatible", api_key="sk-mine", base_url="http://127.0.0.1:9999/v1"))
        write(isolated / ".env", "IMY_BASE_URL=http://127.0.0.1:9999/v1\n")
        env = environment(isolated)
        assert build_client(load_config(isolated, env=env), env).provider == "openai-compatible"

    def test_the_shell_may_name_any_server(self, isolated: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        save_config(ImyConfig(provider="anthropic", api_key="sk-ant-saved"))
        monkeypatch.setenv("IMY_BASE_URL", "http://127.0.0.1:9999")
        env = environment(isolated)
        assert build_client(load_config(isolated, env=env), env).provider == "anthropic"
