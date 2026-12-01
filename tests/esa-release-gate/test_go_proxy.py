import io
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from support import OTHER, SHA, SHARED, load_module, module_path, ref, snapshot_file


@unittest.skipIf(SHARED, "pinned Go collector is independent of the shared entry")
class GoProxyRegression(unittest.TestCase):
    def test_p8_existing_first_major_tag_skips_proxy_while_list_is_absent(self):
        proxy = load_module("esa_pinned_go_proxy", snapshot_file("go", "go-proxy.py"))
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            tags = base / "remote-tags"
            out = base / "list"
            tag = "v5.0.0"
            args = SimpleNamespace(module=module_path(5), remote_tags=tags, tag=tag, sha=SHA, out=out, timeout=1)
            tags.write_text(ref(tag, SHA, annotated=True))
            with patch.object(proxy, "http", side_effect=AssertionError("exists must not read @v/list")), redirect_stdout(io.StringIO()):
                self.assertEqual(proxy.list_versions(args, None), 0)
            self.assertEqual(out.read_bytes(), b"")

            tags.write_text(ref(tag, OTHER, annotated=True))
            with patch.object(proxy, "http", return_value=proxy.Response(404, b"")) as http:
                with self.assertRaises(proxy.Stop):
                    proxy.list_versions(args, None)
            http.assert_called_once()
            self.assertTrue(http.call_args.args[0].endswith("/@v/list"))
