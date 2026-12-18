"""Prepare visual material for the main agent, then validate its findings and render the review."""

from __future__ import annotations

import json
import os
import re
import shutil
from pathlib import Path
from typing import Any, Callable

from .errors import Blocked, message_of, need
from .jsutil import js_round, to_fixed
from .media import FPS, extract_frames, kind_of, refusal
from .projects import Project, fixed_spec
from .rules import load_book, prompt_rules
from .unzip import unpack_zip

#: The levels of a finding, as the reply shows them: red line, must fix, to be confirmed.
LEVELS = ["红线", "要改", "需确认"]
#: How the reply names a video's orientation.
ORIENTATION = {"landscape": "横版", "portrait": "竖版", "square": "方版"}
FileResult = dict[str, Any]
Findings = dict[str, Any]

_SPACES = re.compile(r"\s+")
_SAME_TIME = re.compile(r"(\d+:\d{2}(?:\.\d+)?)\s*[–~-]\s*\1(?![\d.])")
_FIRST_TIME = re.compile(r"(\d+):(\d{2}(?:\.\d+)?)")


def _text(value: Any, maximum: int = 600) -> str:
    return _SPACES.sub(" ", value).strip()[:maximum] if isinstance(value, str) else ""


def _order(time_text: str) -> float:
    """Where an entry goes in the list: the whole material and the file name first, then by the first time it names."""
    at = _FIRST_TIME.search(time_text)
    return int(at.group(1)) * 60 + float(at.group(2)) if at else -1


def normalize(raw: Any) -> Findings:
    """The model's answer, checked and tidied: problems without content are dropped, an unknown level counts as 要改, order is by time."""
    data = raw if isinstance(raw, dict) else {}
    lines = [{"time": _text(l.get("time"), 20), "source": _text(l.get("source"), 10), "text": _text(l.get("text"), 400)}
             for l in (data.get("lines") if isinstance(data.get("lines"), list) else []) if isinstance(l, dict)]
    lines = [l for l in lines if l["text"]]
    issues = []
    for i in data.get("issues") if isinstance(data.get("issues"), list) else []:
        i = i if isinstance(i, dict) else {}
        where = _text(i.get("where"), 80)
        issues.append({
            "level": i.get("level") if i.get("level") in LEVELS else "要改",
            # A file name has no time, whatever the model put there; 00:02–00:02 is 00:02.
            "time": "" if "文件名" in where else _SAME_TIME.sub(r"\1", _text(i.get("time"), 80)),
            "where": where, "problem": _text(i.get("problem")), "rule": _text(i.get("rule"), 80), "fix": _text(i.get("fix")),
        })
    issues = sorted((i for i in issues if i["problem"]), key=lambda i: _order(i["time"]))
    return {"summary": _text(data.get("summary"), 300), "kind": _text(data.get("kind"), 40), "lines": lines, "issues": issues}


def verdict_of(issues: list[dict[str, Any]]) -> str:
    if any(i["level"] != "需确认" for i in issues):
        return "改完再送审"
    return "确认后再送审" if issues else "可以送审"


def _seconds(s: float) -> str:
    return re.sub(r"\.0$", "", to_fixed(s, 1)) if s < 10 else str(js_round(s))


def _cell(value: str) -> str:
    """A table cell: a | in the model's words must not end the cell."""
    return value.replace("|", "\\|") or "—"


def render_file(result: FileResult) -> str:
    """One file's part of the reply, in Chinese as users read it: the table of 级别 / 位置 / 问题 / 怎么改 (level, place, problem, fix)."""
    title = f"**{result['name']}**"
    findings = result.get("findings")
    if result.get("status") == "failed" or not findings:
        return f"{title}\n没审成：{result.get('reason') or 'unknown reason'}"
    kind = findings["kind"] if findings["kind"] and findings["kind"] != "其他" else None
    format_name = "图片" if result["media"] == "image" else ORIENTATION.get(result.get("orientation") or "")
    duration = f"{_seconds(result['duration'])} 秒" if result.get("duration") else None
    facts = [f for f in (format_name, duration, kind) if f]
    out = [f"{title}{'（' + ' · '.join(facts) + '）' if facts else ''}"]
    if findings["summary"]:
        out.append(findings["summary"])
    if not findings["issues"]:
        out.append("结论：可以送审，没有发现问题")
    else:
        counts = " · ".join(f"{level} {sum(1 for i in findings['issues'] if i['level'] == level)}" for level in LEVELS)
        out += [f"结论：{result.get('verdict')}（{counts}）", ""]
        out += ["| 级别 | 位置 | 问题（原文） | 怎么改 |", "|---|---|---|---|"]
        for issue in findings["issues"]:
            if issue["time"] == "全片" and "全片" in issue["where"]:
                place = issue["where"]
            else:
                place = " ".join(p for p in [issue["time"], issue["where"]] if p) or "全片"
            problem = f"{issue['problem']}{'〔' + issue['rule'] + '〕' if issue['rule'] else ''}"
            out.append(f"| {issue['level']} | {_cell(place)} | {_cell(problem)} | {_cell(issue['fix'])} |")
    return "\n".join(out)


def render_review(results: list[FileResult], skipped: list[dict[str, str]]) -> str:
    parts = [render_file(r) for r in results]
    if skipped:
        parts.append("没有审的文件：\n" + "\n".join(f"- {s['file']}：{s['reason']}" for s in skipped))
    report = "\n\n---\n\n".join(parts)
    if any(r.get("media") == "video" and r["status"] == "reviewed" for r in results):
        return f"每秒抽取 {FPS} 帧，仅审核画面和可见字幕，未审核声音。\n\n{report}"
    return report


def _basename(path: str) -> str:
    return re.split(r"[\\/]", path.rstrip("\\/"))[-1]


def sent_name(name: str) -> str:
    """A file's name as the user sent it: a host may save a file sent again under a name already taken as "name (2).mp4", and that
    " (2)" is no part of the name the naming rules judge."""
    return re.sub(r" \(\d+\)(?=\.[^.]+$)", "", name)


def materials(files: list[str], scratch: str) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    """The materials behind the files given: zips are unpacked (into the scratch folder), what is no material is set aside with the reason."""
    found: list[dict[str, str]] = []
    skipped: list[dict[str, str]] = []
    for i, file in enumerate(files):
        name = _basename(file)
        if not os.path.isfile(file):
            skipped.append({"file": name, "reason": "File not found"})
            continue
        if os.path.splitext(file)[1].lower() == ".zip":
            try:
                unpacked = unpack_zip(file, os.path.join(scratch, f"zip-{i + 1}"), refusal)
                found += unpacked.files
                skipped += unpacked.skipped
                if not unpacked.files:
                    skipped.append({"file": name, "reason": "The zip holds no video or image"})
            except Exception as error:  # noqa: BLE001 - a zip that cannot be unpacked is set aside
                skipped.append({"file": name, "reason": error.message if isinstance(error, Blocked) else "The zip could not be unpacked"})
            continue
        refused = refusal(name)
        if refused:
            skipped.append({"file": name, "reason": refused})
        else:
            found.append({"file": file, "name": sent_name(name)})
    return found, skipped


def prepare_review(project: Project, files: list[str], root: str, shared: str, scratch: str, assets: Path,
                   ffmpeg: str | None, log: Callable[[str], None]) -> dict[str, Any]:
    fixed = fixed_spec(root, project)
    book = load_book(shared, project.id)
    need(fixed.text or prompt_rules(book),
         f"{project.id} has no review spec yet: have the bot listen to its review group first (「监听本群更新审片规范」)")
    found, skipped = materials(files, scratch)
    need(len(found) <= 30, f"At most 30 materials per review ({len(found)} this time): send them in batches")
    results = []
    for i, item in enumerate(found, 1):
        file = item["file"]
        media = kind_of(file)
        row: FileResult = {"name": item["name"], "media": media}
        results.append(row)
        try:
            assets.mkdir(parents=True, exist_ok=True)
            if media == "video":
                log(f"Extracting {FPS} fps: {item['name']}")
                row.update(extract_frames(file, str(assets / str(i)), ffmpeg))
            else:
                need(os.stat(file).st_size, "The file is empty")
                if Path(file).is_relative_to(scratch):
                    file = shutil.copyfile(file, str(assets / f"{i}{Path(file).suffix}"))
                row["file"] = file
            row.update(status="ready", findings_file=str(assets / f"{i}.json"))
        except (Blocked, OSError) as error:
            row.update(status="failed", reason=message_of(error))
    return {"project": project.id, "spec": {"fixed": fixed.file if fixed.text else None,
            "dynamic": f"audit rules show --project {project.id}", "destination": project.destination},
            "rules": {"fixed": not fixed.placeholder, "dynamic": len(book["rules"])}, "files": results, "skipped": skipped}


def finish_file(row: FileResult) -> None:
    """A missing or partial answer must never turn into a clean review."""
    if row["status"] != "ready":
        return
    path = row["findings_file"]
    try:
        answer = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        raise Blocked(f"Write valid JSON with your findings to {path}") from None
    need(isinstance(answer, dict), f"Expected a JSON object in {path}")
    if _text(answer.get("reason")):
        row.update(status="failed", reason=_text(answer["reason"]))
        return
    if row["media"] == "video":
        need(type(answer.get("frames_seen")) is int and answer["frames_seen"] == row["frame_count"],
             f"Review all {row['frame_count']} frames of {row['name']} before finishing")
    need(_text(answer.get("summary")) and isinstance(answer.get("issues"), list) and isinstance(answer.get("lines"), list),
         f"Expected summary, lines and issues in {path}")
    for line in answer["lines"]:
        need(isinstance(line, dict) and line.get("source") in ("字幕", "画面文字") and _text(line.get("text")),
             f"Expected visible subtitles or on-screen text in {path}")
    for issue in answer["issues"]:
        need(isinstance(issue, dict) and issue.get("level") in LEVELS and all(_text(issue.get(k)) for k in ("problem", "rule", "fix")),
             f"Incomplete issue in {path}")
    findings = normalize(answer)
    row.update(status="reviewed", findings=findings, verdict=verdict_of(findings["issues"]))
