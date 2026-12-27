import json
import subprocess
import sys
import unittest
from pathlib import Path


class TestManifest(unittest.TestCase):
    def run_tool(self, data):
        return subprocess.run([sys.executable, str(Path(__file__).with_name('inspect-manifest.py'))],
                              input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def test_only_hosts(self):
        result = self.run_tool(b'#EXTM3U\n#EXT-X-MAP:URI="https://CDN.example.com/init?token=private"\n'
                               b'//cdn.example.com/part.ts\n../relative\nhttp://local.net/file\n'
                               b'https://user:private@example.org/path\nhttps://127.0.0.1/a\nhttps://foo.internal/a')
        self.assertEqual(json.loads(result.stdout.decode()), {
            "references": {"cdn.example.com": 2}, "relative": 1, "rejected": 4, "requires_review": True})
        self.assertNotIn(b'private',result.stderr)

    def test_bad_input(self):
        for body in (b'private', b'#EXTM3U\n'+b'x'*2097152):
            result=self.run_tool(body)
            self.assertNotEqual(result.returncode,0)
            self.assertNotIn(b'private',result.stderr+result.stdout)


if __name__ == '__main__':
    unittest.main()
