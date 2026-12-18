"""audit.py, the skill's one command line.

Progress goes to stderr while it works; the result is one line of JSON on stdout, and the exit code is 0, or 2 when it was refused
({"status":"blocked","reason":…}) or failed.

  review --project GOF|GOT --file <path> [--file <path>]… [--note <text>]   prepare frames and images
  finish --review <id>                                                       render the agent’s findings
  rules watch --project GOF|GOT [--chat <chat_id>] [--since YYYY-MM-DD]      listen to a review group, reading its history now
  rules unwatch [--chat <chat_id>]                                           stop listening to a group
  rules sync [--here | --chat <chat_id>]                                     read what is new in every group (or one); the periodic job
  rules status [--chat <chat_id>]                                            the groups listened to, rules per project
  rules show --project GOF|GOT [--output <file.md>]                          the dynamic spec as Markdown: a file, or in the answer
  rules remove --project GOF|GOT --id D<n> [--id D<n>]…                      take rules out of the dynamic spec
  prune                                                                      delete expendable per-user data (housekeeping)
  doctor | info                                                              is everything in place / what is configured

The chat of `--chat` defaults to the host's AGENT_CHAT_ID.
"""

from __future__ import annotations

import json
import os
import platform
import re
import shutil
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Mapping

from .config import Turn, feishu_app, reviews_dir, scratch_root, shared_dir, skill_root, skill_version, turn_of, user_dir
from .errors import Blocked, message_of, need, redact
from .model import HostModel, Model
from .jsutil import SHANGHAI, iso_now_name
from .lark import BotLark, Lark, LarkError, explain_lark
from .media import FPS, find_ffmpeg
from .projects import PROJECTS, fixed_spec, project_of
from .prune import DAY, Pruned, prune, prune_tree
from .review import finish_file, prepare_review, render_review
from .rules import Busy, RulesContext, load_book, remove_rules, show, status, sync_all, unwatch, watch, write_atomic

Result = dict[str, Any]
#: Context.ffmpeg when the caller says nothing: look for one.
FIND = object()
#: Review results kept for follow-up questions (older ones also go when `prune` finds them stale).
KEPT_REVIEWS = 30
_CHAT_ID = re.compile(r"oc_[A-Za-z0-9_-]+")


@dataclass
class Context:
    """Whom a command serves (the environment the host gave), and the test seams. `ffmpeg` None: as if this computer had no ffmpeg."""
    env: Mapping[str, str] = field(default_factory=lambda: dict(os.environ))
    model: Model | None = None
    lark: Lark | None = None
    now: Callable[[], int] | None = None
    log: Callable[[str], None] | None = None
    ffmpeg: Any = FIND
    home: str | None = None


def _parse(args: list[str], options: dict[str, tuple[str, bool]]) -> dict[str, Any]:
    """Long options only, no positionals: `options` maps a name to (type, multiple). A string option takes the next argument
    whatever it starts with: a value that starts with "-" (a note like "-B 面从 5 秒开始") is still the value."""
    values: dict[str, Any] = {}
    i = 0
    while i < len(args):
        arg = args[i]
        i += 1
        if arg == "--":
            if i < len(args):
                raise Blocked(f"Unexpected argument '{args[i]}'. This command does not take positional arguments")
            break
        if not arg.startswith("-") or arg == "-":
            raise Blocked(f"Unexpected argument '{arg}'. This command does not take positional arguments")
        name, has_value, inline = (arg[2:].partition("=") if arg.startswith("--") else (arg[1:], "", ""))
        spec = options.get(name) if arg.startswith("--") else None
        if spec is None:
            raise Blocked(f"Unknown option '{arg.split('=')[0]}'")
        kind, multiple = spec
        if kind == "boolean":
            if has_value:
                raise Blocked(f"Option '--{name}' does not take an argument")
            value: Any = True
        else:
            if has_value:
                value = inline
            elif i < len(args):
                value = args[i]
                i += 1
            else:
                raise Blocked(f"Option '--{name} <value>' argument missing")
        if multiple:
            values.setdefault(name, []).append(value)
        else:
            values[name] = value
    return values


def _lark_of(ctx: Context) -> Lark:
    return ctx.lark if ctx.lark is not None else BotLark(feishu_app(ctx.env))


def _log_of(ctx: Context) -> Callable[[str], None]:
    if ctx.log:
        return ctx.log

    def log(line: str) -> None:
        sys.stderr.write(f"{line}\n")
        sys.stderr.flush()

    return log


def _ffmpeg(ctx: Context) -> str | None:
    return find_ffmpeg(ctx.env) if ctx.ffmpeg is FIND else ctx.ffmpeg


def _shared(ctx: Context) -> str:
    return shared_dir(ctx.env, ctx.home)


def _rules_context(ctx: Context) -> RulesContext:
    return RulesContext(lark=_lark_of(ctx), model=ctx.model or HostModel(ctx.env),
                        root=skill_root(ctx.env), shared=_shared(ctx), log=_log_of(ctx), now=ctx.now)


def _turn(ctx: Context, values: dict[str, Any]) -> Turn:
    """The chat a command is about: --chat when given, else the host's AGENT_CHAT_ID (with the type the host declared for it)."""
    turn = turn_of(ctx.env)
    if values.get("chat") is None:
        return turn
    chat = str(values["chat"]).strip()
    need(_CHAT_ID.fullmatch(chat), f"--chat takes a Feishu chat id (oc_…) of a group the bot is a member of, not {chat!r}")
    return Turn(chat=chat, chat_type=turn.chat_type if chat == turn.chat else None, user=turn.user)


def _since_of(value: Any) -> int | None:
    if value is None:
        return None
    text = str(value).strip()
    need(re.fullmatch(r"\d{4}-\d{2}-\d{2}", text), "--since must be written YYYY-MM-DD, e.g. 2026-09-01")
    try:
        # A day the month does not have (2026-02-30) is refused, not taken for one in the next month.
        at = datetime(int(text[:4]), int(text[5:7]), int(text[8:10]), tzinfo=SHANGHAI)
    except ValueError:
        raise Blocked(f"--since is not a valid date: {text}") from None
    return int(at.timestamp() * 1000)


def _trim_reviews(directory: Path) -> None:
    kept = sorted(directory.glob("*.json"))
    for old in kept[:-KEPT_REVIEWS]:
        for file in (old, old.with_suffix(".md")):
            try:
                file.unlink()
            except OSError:
                pass
        shutil.rmtree(directory / f"{old.stem}-images", ignore_errors=True)


def _scratch_folder(ctx: Context) -> str:
    """A scratch folder of this run, removed when it ends; what runs that died left there is swept after a day."""
    root = scratch_root(ctx.env, ctx.home)
    os.makedirs(root, exist_ok=True)
    prune_tree(root, time.time() - DAY, Pruned())
    return tempfile.mkdtemp(prefix="run-", dir=root)


def _review_command(args: list[str], ctx: Context) -> Result:
    values = _parse(args, {"project": ("string", False), "file": ("string", True), "note": ("string", False)})
    need(values.get("project"), "--project is missing (GOF or GOT): ask the user which project the material is for")
    project = project_of(values["project"])
    files: list[str] = values.get("file") or []
    need(files, "--file is missing: the videos or images to review")
    reviews = Path(reviews_dir(ctx.env, ctx.home))
    name = f"{iso_now_name()}-{os.getpid()}"
    scratch = _scratch_folder(ctx)
    try:
        details = prepare_review(project, [os.path.abspath(f) for f in files], skill_root(ctx.env), _shared(ctx), scratch,
                                 reviews / f"{name}-images", _ffmpeg(ctx), _log_of(ctx))
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    if not any(row["status"] == "ready" for row in details["files"]):
        return {"status": "failed", "markdown": render_review(details["files"], details["skipped"])}
    manifest = reviews / f"{name}.json"
    result = {"status": "ready", "review": name, "manifest": str(manifest), **details, "note": values.get("note")}
    write_atomic(str(manifest), json.dumps(result, ensure_ascii=False, indent=2))
    _trim_reviews(reviews)
    return result


def _finish_command(args: list[str], ctx: Context) -> Result:
    name = _parse(args, {"review": ("string", False)}).get("review", "")
    need(re.fullmatch(r"[0-9TZ-]+", name), "--review needs the id returned by review")
    manifest = Path(reviews_dir(ctx.env, ctx.home), f"{name}.json")
    need(manifest.is_file(), "Review not found or expired")
    details = json.loads(manifest.read_text(encoding="utf-8"))
    need(details.get("review") == name, "Invalid review")
    for row in details["files"]:
        finish_file(row)
    markdown = render_review(details["files"], details["skipped"])
    status = "done" if any(row["status"] == "reviewed" for row in details["files"]) else "failed"
    result = {"status": status, "result_file": str(manifest.with_suffix(".md"))}
    write_atomic(result["result_file"], markdown)
    write_atomic(str(manifest), json.dumps({**details, **result}, ensure_ascii=False, indent=2))
    return {**result, "markdown": markdown}


def _rules_command(action: str | None, args: list[str], ctx: Context) -> Result:
    if action == "watch":
        values = _parse(args, {"project": ("string", False), "since": ("string", False), "chat": ("string", False)})
        need(values.get("project"), "--project is missing: ask the user whether the group reviews GOF or GOT material")
        return watch(project_of(values["project"]), _since_of(values.get("since")), _turn(ctx, values), _rules_context(ctx))
    if action == "unwatch":
        return unwatch(_turn(ctx, _parse(args, {"chat": ("string", False)})), _shared(ctx))
    if action == "sync":
        values = _parse(args, {"here": ("boolean", False), "chat": ("string", False)})
        turn = _turn(ctx, values)
        one = bool(values.get("here") or values.get("chat"))
        need(not one or turn.chat, "--here needs the chat: pass --chat <chat_id> (oc_…), or ask in the group to update")
        # A user waits for a reading in progress; the periodic job (no chat) gives way at once.
        try:
            return sync_all(_rules_context(ctx), chat=turn.chat if one else None, wait_ms=5 * 60_000 if turn.chat else 0)
        except Busy as error:
            # The job finding a user's watch (or the previous run) still at work: nothing is lost, the next run reads on from there.
            if not turn.chat:
                return {"status": "busy", "reason": error.message}
            raise
    if action == "status":
        return status(_shared(ctx), _turn(ctx, _parse(args, {"chat": ("string", False)})))
    if action == "show":
        values = _parse(args, {"project": ("string", False), "output": ("string", False)})
        need(values.get("project"), "--project is missing (GOF or GOT)")
        output = values.get("output")
        return show(_shared(ctx), project_of(values["project"]), output if isinstance(output, str) and output else None)
    if action == "remove":
        values = _parse(args, {"project": ("string", False), "id": ("string", True)})
        need(values.get("project"), "--project is missing (GOF or GOT)")
        return remove_rules(project_of(values["project"]), values.get("id") or [], turn_of(ctx.env), _shared(ctx), ctx.now)
    raise Blocked("rules needs one of: watch, unwatch, sync, status, show, remove")


def _info(ctx: Context) -> Result:
    root, shared = skill_root(ctx.env), _shared(ctx)
    return {
        "status": "ok", "skill": "audit-auto", "version": skill_version(root), "python": platform.python_version(), "fps": FPS,
        "audio": False, "shared": shared, "user": user_dir(ctx.env, ctx.home),
        "projects": [{"id": p.id, "fixed_spec": not fixed_spec(root, p).placeholder, "dynamic_rules": len(load_book(shared, p.id)["rules"])}
                     for p in PROJECTS.values()],
    }


def _doctor(ctx: Context) -> Result:
    checks: list[Result] = []

    def check(name: str, fn: Callable[[], str | None]) -> None:
        try:
            detail = fn()
            checks.append({"check": name, "ok": True, **({"detail": detail} if detail else {})})
        except Exception as error:  # noqa: BLE001 - every check reports its own failure
            checks.append({"check": name, "ok": False,
                           "detail": error.message if isinstance(error, Blocked) else redact(message_of(error))[:300]})

    def fixed_specs() -> str:
        root = skill_root(ctx.env)
        return ", ".join(f"{p.id}: {'placeholder (dynamic spec only)' if fixed_spec(root, p).placeholder else 'yes'}" for p in PROJECTS.values())

    def feishu() -> str:
        lark = _lark_of(ctx)
        lark.verify()
        return lark.app_id

    def shared_folder() -> str:
        shared = _shared(ctx)
        os.makedirs(shared, exist_ok=True)
        need(os.access(shared, os.W_OK), f"The shared folder is not writable: {shared}")
        return shared

    def ffmpeg() -> str:
        need(_ffmpeg(ctx), "Video review requires ffmpeg on PATH or set FFMPEG to its executable")
        return f"{FPS} fps, visual review only"

    def groups() -> str:
        listed = status(_shared(ctx), Turn())["groups"]
        failing = [g for g in listed if g.get("error")]
        need(not failing, f"{len(failing)} group(s) could not be read last time: {failing[0]['error'] if failing else ''}")
        return f"listening to {len(listed)} group(s)"

    check("fixed_specs", fixed_specs)
    check("feishu_app", feishu)
    check("shared_folder", shared_folder)
    check("ffmpeg", ffmpeg)
    check("groups", groups)
    return {"status": "ok" if all(c["ok"] for c in checks) else "problems", "checks": checks}


def _run(args: list[str], ctx: Context) -> Result:
    command, rest = (args[0], args[1:]) if args else (None, [])
    if command == "review":
        return _review_command(rest, ctx)
    if command == "finish":
        return _finish_command(rest, ctx)
    if command == "rules":
        return _rules_command(rest[0] if rest else None, rest[1:], ctx)
    if command in ("prune", "info", "doctor"):
        _parse(rest, {})
        return prune(ctx.env, ctx.home) if command == "prune" else _info(ctx) if command == "info" else _doctor(ctx)
    raise Blocked("Usage: review | finish | rules <watch|unwatch|sync|status|show|remove> | prune | doctor | info")


def main(args: list[str], ctx: Context | None = None) -> tuple[Result, int]:
    """The result and the exit code: 2 when refused, failed, or a check failed."""
    ctx = ctx or Context()
    try:
        result = _run(args, ctx)
        return result, 2 if result.get("status") in ("blocked", "failed", "problems") else 0
    except Blocked as error:
        return {"status": "blocked", "reason": error.message}, 2
    except Exception as error:  # noqa: BLE001 - anything else is a refusal too, told without credentials
        reason = explain_lark(error) if isinstance(error, LarkError) else f"Something went wrong: {redact(message_of(error))[:300]}"
        return {"status": "blocked", "reason": reason}, 2
