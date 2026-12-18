import os
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

from audit_sdk.errors import Blocked
from audit_sdk.media import FPS, Probe, extract_frames, find_ffmpeg, kind_of, probe, refusal

from tests.helpers.mp4 import make_mp4
from tests.helpers.tmp import temp_dir


def file(name: str, data: bytes | str) -> str:
    at = os.path.join(temp_dir("media-"), name)
    with open(at, "wb") as handle:
        handle.write(data.encode("utf-8") if isinstance(data, str) else data)
    return at


FFMPEG = find_ffmpeg()


class MediaTest(unittest.TestCase):
    def test_duration_and_the_picture_as_shown_come_from_the_mp4_header_wherever_the_movie_box_is(self) -> None:
        self.assertEqual(probe(file("a.mp4", make_mp4(10.77, 1080, 1920))), Probe(10.77, 1080, 1920))
        self.assertEqual(probe(file("b.mp4", make_mp4(37.61, 1920, 1080, moov_first=True, version1=True))), Probe(37.61, 1920, 1080))
        # A phone video stored on its side, rotated by the matrix: shown upright.
        self.assertEqual(probe(file("c.mov", make_mp4(6.25, 1920, 1080, rotated=True))), Probe(6.25, 1080, 1920))
        self.assertEqual(probe(file("d.mp4", "not a video at all")), Probe())
        self.assertEqual(probe(file("e.mp4", make_mp4(5, 720, 1280)[:60])), Probe(), "a cut-off file says nothing")
        whole = probe(file("f.mp4", make_mp4(11, 1080, 1920)))
        self.assertIsInstance(whole.duration, int, "a whole number of seconds is written as 11, not 11.0")

    def test_every_video_is_looked_at_four_frames_a_second(self) -> None:
        self.assertEqual(FPS, 4)

    def test_only_videos_and_images_are_material_gifs_and_other_files_are_refused_with_the_reason(self) -> None:
        self.assertIsNone(refusal("GOFCN1_竖版.MP4"))
        self.assertIsNone(refusal("海报.jpeg"))
        self.assertRegex(refusal("动图.gif") or "", "GIF")
        self.assertRegex(refusal("脚本.docx") or "", "Not a video or an image")
        self.assertEqual(kind_of("a.mov"), "video")
        self.assertEqual(kind_of("a.webp"), "image")
        self.assertIsNone(kind_of("a.txt"))

    def test_no_ffmpeg_empty_or_corrupt_video_gives_no_fallback(self) -> None:
        path = Path(temp_dir("scratch-")) / "frames"
        with self.assertRaisesRegex(Blocked, "ffmpeg"):
            extract_frames(file("a.mkv", "x"), str(path), None)
        with self.assertRaisesRegex(Blocked, "empty"):
            extract_frames(file("empty.mp4", ""), str(path), None)
        with patch("audit_sdk.media.subprocess.run", return_value=subprocess.CompletedProcess([], 1)) as run:
            with self.assertRaisesRegex(Blocked, "could not extract"):
                extract_frames(file("bad.mp4", "x"), str(path), "ffmpeg")
        args = run.call_args.args[0]
        self.assertIn("-an", args[:args.index("-i")])
        self.assertIn("[0:V:0]", args[args.index("-filter_complex") + 1])
        self.assertEqual([args[i+1] for i, arg in enumerate(args) if arg == "-map"], ["[frame]", "[sheet]"])
        self.assertFalse(path.exists())

    @unittest.skipUnless(FFMPEG, "no ffmpeg on this computer")
    def test_real_clip_with_audio_including_partial_last_sheet_and_subquarter_clip(self) -> None:
        root = Path(temp_dir("video-"))
        for length, frames, sheets in [("2", 8, 1), ("2.1", 9, 2), ("0.05", 1, 1)]:
            source = root / f"竖版 {length}.mp4"
            subprocess.run([FFMPEG, "-v", "error", "-f", "lavfi", "-i", "testsrc=size=180x320:rate=24", "-f", "lavfi",
                            "-i", "sine=frequency=440", "-t", length, "-c:v", "mpeg4", "-c:a", "aac", str(source)], check=True)
            target = root / length
            result = extract_frames(str(source), str(target), FFMPEG)
            self.assertEqual((result["orientation"], result["layout"], result["fps"]), ("portrait", "4x2", 4))
            self.assertEqual((result["frame_count"], result["sheet_count"]), (frames, sheets))
            self.assertEqual(sorted(p.name for p in target.iterdir()),
                             [f"frame-{n:06d}.jpg" for n in range(frames)] + [f"sheet-{n:06d}.jpg" for n in range(sheets)])
            self.assertTrue(all(p.read_bytes().startswith(b"\xff\xd8") for p in target.iterdir()))


if __name__ == "__main__":
    unittest.main()
