import threading
import unittest
from unittest.mock import patch
import launcher as app


class LocalTests(unittest.TestCase):
    def test_missing_model(self):
        with patch.object(app, "ollama_request", return_value={"models": []}):
            with self.assertRaises(app.AIRequestError) as error:
                app.preflight_model("qwen3:8b")
            self.assertEqual(error.exception.code, "model_missing")

    def test_invalid_chapter(self):
        with self.assertRaises(ValueError):
            app.fetch_bible_chapter("version=GAE&book=1co&chap=99&sec=1")

    def test_load_recovery(self):
        for code in ("memory_insufficient", "runner_failed"):
            with self.subTest(code=code):
                ready = dict(max_ctx=8192, threads=4, model="qwen3:8b", system={})
                failure = app.AIRequestError("fixture", code, "fixture", "fixture")
                with patch.object(app, "preflight_model", return_value=ready), patch.object(
                    app, "ollama_stream_request", side_effect=[failure, {"done": True}]
                ) as stream, patch.object(app, "unload_model"), patch.object(
                    app, "get_system_info", return_value={"ram_available_gb": 16}
                ):
                    result = app.load_model("qwen3:8b", {}, threading.Event(), "test")
                self.assertEqual(stream.call_count, 2)
                self.assertEqual(result["options"]["num_ctx"], 4096)
                self.assertEqual(result["options"].get("num_gpu"), 0 if code == "runner_failed" else None)

