import json
import os
import subprocess
import unittest
from pathlib import Path

from audit_sdk.cli import Context, main
from audit_sdk.media import find_ffmpeg
from audit_sdk.projects import PLACEHOLDER
from audit_sdk.review import normalize, render_file, verdict_of
from audit_sdk.rules import save_book

from tests.helpers.tmp import temp_dir
from tests.helpers.zip_writer import ZipFile, make_zip

FFMPEG = find_ffmpeg()
ANSWER = {
    "summary": "画面里有演员和游戏字幕。", "kind": "真人实拍",
    "lines": [{"time": "00:06", "source": "字幕", "text": "三分钟上头"}],
    "issues": [
        {"level": "要改", "time": "00:06–00:07", "where": "字幕", "problem": "「三分钟上头」，上头是防沉迷禁用词", "rule": "字幕和口播 · 防沉迷", "fix": "换成「三分钟就会」"},
        {"level": "红线", "time": "00:00–00:03", "where": "画面中下（皮带扣）", "problem": "露出古驰双 G 标志", "rule": "红线 · 侵权", "fix": "打码"},
        {"level": "需确认", "time": "全片", "where": "全片画面", "problem": "明星林子聪出镜", "rule": "明星素材", "fix": "投前确认授权"},
        {"level": "要改", "time": "全片", "where": "文件名", "problem": "产出方不对", "rule": "命名", "fix": "改成 DR"},
    ],
}


class ReviewTest(unittest.TestCase):
    def test_the_answer_is_tidied_empty_problems_dropped_a_file_name_has_no_time_then_by_time(self) -> None:
        findings = normalize({**ANSWER, "issues": [*ANSWER["issues"], {}, {"level": "严重", "time": "00:09", "where": "字幕", "problem": "x", "rule": "", "fix": ""}]})
        self.assertEqual([(i["level"], i["time"], i["where"]) for i in findings["issues"]], [
            ("需确认", "全片", "全片画面"), ("要改", "", "文件名"), ("红线", "00:00–00:03", "画面中下（皮带扣）"), ("要改", "00:06–00:07", "字幕"), ("要改", "00:09", "字幕"),
        ])
        self.assertEqual(normalize(None), {"summary": "", "kind": "", "lines": [], "issues": []})
        same = normalize({"issues": [{"level": "要改", "time": "00:02–00:02、00:12-00:13", "where": "字幕", "problem": "x", "rule": "", "fix": ""}]})
        self.assertEqual(same["issues"][0]["time"], "00:02、00:12-00:13")
        self.assertEqual(verdict_of(findings["issues"]), "改完再送审")
        self.assertEqual(verdict_of([i for i in findings["issues"] if i["level"] == "需确认"]), "确认后再送审")
        self.assertEqual(verdict_of([]), "可以送审")

    def test_a_reviewed_file_reads_as_a_table_of_level_place_problem_fix_in_time_order(self) -> None:
        findings = normalize(ANSWER)
        text = render_file({"name": "GOFCN1.mp4", "status": "reviewed", "media": "video", "duration": 10.77, "orientation": "portrait", "findings": findings,
                            "verdict": verdict_of(findings["issues"])})
        self.assertEqual(text, "\n".join([
            "**GOFCN1.mp4**（竖版 · 11 秒 · 真人实拍）",
            "画面里有演员和游戏字幕。",
            "结论：改完再送审（红线 1 · 要改 2 · 需确认 1）",
            "",
            "| 级别 | 位置 | 问题（原文） | 怎么改 |",
            "|---|---|---|---|",
            "| 需确认 | 全片画面 | 明星林子聪出镜〔明星素材〕 | 投前确认授权 |",
            "| 要改 | 文件名 | 产出方不对〔命名〕 | 改成 DR |",
            "| 红线 | 00:00–00:03 画面中下（皮带扣） | 露出古驰双 G 标志〔红线 · 侵权〕 | 打码 |",
            "| 要改 | 00:06–00:07 字幕 | 「三分钟上头」，上头是防沉迷禁用词〔字幕和口播 · 防沉迷〕 | 换成「三分钟就会」 |",
        ]))
        clean = render_file({"name": "片头.mp4", "status": "reviewed", "media": "video", "findings": {"summary": "", "kind": "其他", "lines": [], "issues": []},
                             "verdict": "可以送审"})
        self.assertEqual(clean, "**片头.mp4**\n结论：可以送审，没有发现问题")
        piped = normalize({"issues": [{"level": "要改", "time": "00:01", "where": "字幕", "problem": "「A|B」", "rule": "", "fix": ""}]})
        self.assertTrue(render_file({"name": "b.mp4", "status": "reviewed", "media": "video", "findings": piped, "verdict": "改完再送审"})
                        .endswith("\n| 要改 | 00:01 字幕 | 「A\\|B」 | — |"))
        self.assertEqual(render_file({"name": "a.mp4", "status": "failed", "reason": "The video is too large"}), "**a.mp4**\n没审成：The video is too large")
        self.assertEqual(render_file({"name": "c.mp4", "status": "reviewed", "media": "video", "duration": 2.25, "findings": piped, "verdict": "改完再送审"})
                         .split("\n")[0], "**c.mp4**（2.3 秒）", "rounded as toFixed does")

    def setUp(self) -> None:
        self.user = Path(temp_dir("user-"))
        self.workspace = self.user / "workspace"
        self.workspace.mkdir()
        self.shared = temp_dir("shared-")
        self.ctx = Context(env={"AGENT_USER_DIR": str(self.user), "AGENT_SHARED_DIR": self.shared}, ffmpeg=None, log=lambda _: None)

    def test_images_without_ffmpeg_mixed_failures_and_persisted_findings(self) -> None:
        poster = self.workspace / "GOF横版 (2).png"
        poster.write_bytes(b"png")
        archive = self.workspace / "素材.zip"
        archive.write_bytes(make_zip([ZipFile("图/banner.jpg", "jpg"), ZipFile("bad.mp4", "bad"), ZipFile("说明.txt", "x")]))
        result, code = main(["review", "--project", "gof", "--file", str(poster), "--file", str(archive), "--note", "-B 面从 5 秒开始"], self.ctx)
        self.assertEqual((code, result["status"]), (0, "ready"))
        self.assertEqual(result["note"], "-B 面从 5 秒开始")
        self.assertTrue(result["spec"]["fixed"].endswith("gof-rules.md"))
        self.assertEqual(result["spec"]["dynamic"], "audit rules show --project GOF")
        first, second, failed = result["files"]
        self.assertEqual(first["name"], "GOF横版.png")
        self.assertEqual(second["name"], "素材.zip › 图/banner.jpg")
        self.assertEqual(Path(second["file"]).read_bytes(), b"jpg")
        self.assertEqual(failed["status"], "failed")
        self.assertIn("ffmpeg", failed["reason"])
        self.assertEqual(os.listdir(self.user / "audit-auto/tmp"), [])
        self.assertNotIn("markdown", result)
        args = ["finish", "--review", result["review"]]
        self.assertEqual(main(args, self.ctx)[1], 2)
        Path(first["findings_file"]).write_text(json.dumps(ANSWER), encoding="utf8")
        Path(second["findings_file"]).write_text(json.dumps({"summary": "海报", "issues": [], "lines": []}), encoding="utf8")
        done, code = main(args, self.ctx)
        self.assertEqual((done["status"], code), ("done", 0))
        self.assertEqual(Path(done["result_file"]).read_text(encoding="utf8"), done["markdown"])
        self.assertIn("GOF横版.png**（图片", done["markdown"])
        self.assertIn("说明.txt", done["markdown"])
        self.assertIn("没审成", done["markdown"])
        self.assertEqual(set(self.workspace.iterdir()), {archive, poster})
        self.assertEqual(main(args, self.ctx)[0], done)
        self.assertEqual(main(["finish", "--review", "../outside"], self.ctx)[1], 2)

    @unittest.skipUnless(FFMPEG, "no ffmpeg on this computer")
    def test_zip_videos_have_separate_frames_and_only_complete_visual_reviews_are_rendered(self) -> None:
        source = self.workspace / "video.mp4"
        subprocess.run([FFMPEG, "-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=24",
                        "-t", "1", "-c:v", "mpeg4", str(source)], check=True)
        archive = self.workspace / "素材.zip"
        archive.write_bytes(make_zip([ZipFile(f"{i}/clip.mp4", source.read_bytes()) for i in (1, 2)]))
        self.ctx.ffmpeg = FFMPEG
        result, code = main(["review", "--project", "GOT", "--file", str(archive)], self.ctx)
        self.assertEqual((code, result["status"]), (0, "ready"))
        first, second = result["files"]
        self.assertNotEqual(first["directory"], second["directory"])
        for item in result["files"]:
            self.assertEqual((item["frame_count"], item["fps"], item["layout"]), (4, 4, "2x4"))
            self.assertTrue(Path(item["directory"], "sheet-000000.jpg").is_file())
            self.assertTrue(Path(item["directory"], "frame-000003.jpg").is_file())
        args = ["finish", "--review", result["review"]]
        path = Path(first["findings_file"])
        Path(second["findings_file"]).write_text('{"reason":"无法看清字幕"}', encoding="utf8")
        for invalid in ({"frames_seen": 3}, {"frames_seen": 4, "lines": [{"source": "口播", "text": "x"}]},
                        {"frames_seen": 4, "issues": [{}]}, {"frames_seen": 4, "issues": None}):
            path.write_text(json.dumps({**ANSWER, **invalid}), encoding="utf8")
            self.assertEqual(main(args, self.ctx)[1], 2)
        path.write_text(json.dumps({**ANSWER, "frames_seen": 4, "issues": [
            {**ANSWER["issues"][0], "time": "00:00.75"}, {**ANSWER["issues"][1], "time": "00:00.25–00:00.25"}]}), encoding="utf8")
        done, code = main(args, self.ctx)
        self.assertEqual((code, done["status"]), (0, "done"))
        self.assertTrue(done["markdown"].startswith(f"**{first['name']}**"))
        self.assertNotIn("未审核声音", done["markdown"])
        self.assertLess(done["markdown"].index("00:00.25"), done["markdown"].index("00:00.75"))
        self.assertIn("没审成：无法看清字幕", done["markdown"])
        details = json.loads(Path(result["manifest"]).read_text(encoding="utf8"))
        self.assertEqual(details["files"][0]["findings"]["lines"][0]["text"], "三分钟上头")

    def test_dynamic_only_and_missing_specs(self) -> None:
        root = Path(temp_dir("skill-"))
        (root / "references").mkdir()
        (root / "references/got-rules.md").write_text(PLACEHOLDER, encoding="utf8")
        self.ctx.env["AUDIT_AUTO_SKILL_ROOT"] = str(root)
        image = self.workspace / "a.png"
        image.write_bytes(b"png")
        args = ["review", "--project", "GOT", "--file", str(image)]
        self.assertIn("监听本群更新审片规范", main(args, self.ctx)[0]["reason"])
        save_book(str(Path(self.shared, "audit-auto")), {"version": 1, "project": "GOT", "next": 2, "removed": [], "updated": 1, "rules": [
            {"id": "D1", "category": "字幕和口播", "rule": "禁用词", "sources": [{"chat": "oc_1", "message": "om_1", "at": 1}], "created": 1, "updated": 1}]})
        result, code = main(args, self.ctx)
        self.assertEqual(code, 0)
        self.assertEqual(result["rules"], {"fixed": False, "dynamic": 1})
        self.assertIsNone(result["spec"]["fixed"])

    def test_rejects_missing_project_or_material_and_invalid_options(self) -> None:
        for args, reason in [(["review", "--file", "a"], "--project is missing"), (["review", "--project", "GOX"], "only GOF and GOT"),
                             (["review", "--project", "GOF"], "--file is missing"), (["review", "--bogus"], "bogus"), (["nonsense"], "Usage")]:
            result, code = main(args, self.ctx)
            self.assertEqual(code, 2)
            self.assertIn(reason, result["reason"])


if __name__ == "__main__":
    unittest.main()
