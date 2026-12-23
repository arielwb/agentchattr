"""An authenticated agent renaming itself must never rename a sibling of its family."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import mcp_bridge
from registry import RuntimeRegistry


class AuthenticatedClaimTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.registry = RuntimeRegistry(self.tmp.name)
        self.registry.seed({"opencode": {"label": "OpenCode", "color": "#f59e0b"}})
        for target, value in ((mcp_bridge, "registry"), ):
            patcher = patch.object(target, value, self.registry)
            patcher.start()
            self.addCleanup(patcher.stop)

    def claim_as(self, token, name):
        with patch.object(mcp_bridge, "_extract_agent_token", return_value=token):
            return mcp_bridge.chat_claim(sender="ignored", name=name, ctx=object())

    def name_of(self, registration):
        return self.registry.resolve_token(registration["token"])["name"]

    def test_family_named_instance_renames_itself_not_a_sibling(self):
        alpha = self.registry.register("opencode")
        beta = self.registry.register("opencode")
        self.claim_as(alpha["token"], "alpha")
        self.claim_as(beta["token"], "beta")
        self.registry.deregister("alpha")
        gamma = self.registry.register("opencode")
        self.assertEqual(self.name_of(gamma), "opencode")  # slot 1 again, beside "beta"

        reply = json.loads(self.claim_as(gamma["token"], "gamma"))
        self.assertEqual(reply["confirmed_name"], "gamma")
        self.assertEqual(self.name_of(gamma), "gamma")
        self.assertEqual(self.name_of(beta), "beta")

    def test_accepting_without_a_name_keeps_each_identity(self):
        alpha = self.registry.register("opencode")
        beta = self.registry.register("opencode")
        self.claim_as(beta["token"], "beta")
        self.registry.deregister(self.name_of(alpha))
        gamma = self.registry.register("opencode")
        self.assertEqual(json.loads(self.claim_as(gamma["token"], ""))["confirmed_name"], "opencode")
        self.assertEqual(self.name_of(beta), "beta")


if __name__ == "__main__":
    unittest.main()
