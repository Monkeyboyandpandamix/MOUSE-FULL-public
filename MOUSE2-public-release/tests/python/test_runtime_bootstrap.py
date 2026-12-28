"""scripts/runtime_bootstrap.py checks by default and installs only with --install."""
import importlib.util
import io
import json
import pathlib
import unittest
from contextlib import redirect_stdout
from unittest import mock

SCRIPT = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "runtime_bootstrap.py"
spec = importlib.util.spec_from_file_location("runtime_bootstrap", SCRIPT)
rb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rb)


class BootstrapTests(unittest.TestCase):
    def call(self, argv, importable):
        buf = io.StringIO()
        with mock.patch.object(rb, "can_import", side_effect=lambda m: m in importable), \
                mock.patch.object(rb, "run", return_value=mock.Mock(returncode=1, stderr="offline")) as run, \
                mock.patch.object(rb, "ensure_pip", return_value=True), \
                redirect_stdout(buf):
            try:
                rb.main(argv)
                code = 0
            except SystemExit as e:
                code = e.code
        return json.loads(buf.getvalue()), code, run

    def test_check_only_by_default(self):
        res, code, run = self.call([], importable={"pymavlink"})
        run.assert_not_called()
        self.assertEqual(sorted(res["missing"]), ["Pillow", "piexif"])
        self.assertIn("hint", res)
        self.assertEqual(code, 1)

    def test_all_present(self):
        res, code, run = self.call([], importable={"pymavlink", "PIL", "piexif"})
        run.assert_not_called()
        self.assertTrue(res["success"])
        self.assertEqual(code, 0)

    def test_install_only_when_asked(self):
        res, code, run = self.call(["--install"], importable={"pymavlink", "PIL"})
        run.assert_called_once()
        self.assertIn("piexif", run.call_args[0][0])
        self.assertEqual(res["failed"][0]["package"], "piexif")
        self.assertEqual(code, 1)


if __name__ == "__main__":
    unittest.main()
