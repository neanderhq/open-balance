"""Verify literal secret handling in the locally built production image."""
from pathlib import Path
import subprocess
import tempfile
import unittest
import os


class StarterEntrypointTests(unittest.TestCase):
    def test_literal_secret_entrypoint(self):
        value = "literal equals= quote'\" # dollar$fixture_value"
        command = ["node", "-e", "process.stdout.write(process.env.OPEN_BALANCE_RUNTIME_SECRET ?? '')"]
        secret = f"OPEN_BALANCE_RUNTIME_SECRET={value}\n"
        for content, expected_code, expected_output in (
            (secret, 0, value),
            (secret + "UNLISTED_FIXTURE=ignored\n", 1, ""),
        ):
            with self.subTest(expected_code=expected_code), tempfile.TemporaryDirectory() as tmp:
                bundle = Path(tmp) / "environment"
                bundle.write_text(content)
                bundle.chmod(0o644)  # Disposable fixture is readable by the image user.
                result = subprocess.run([
                    "docker", "run", "--rm", "-v", f"{bundle}:/run/secrets/neander_environment:ro",
                    os.environ.get('NEANDER_TEMPLATE_IMAGE', 'neander-app-starter:ci'), *command,
                ], capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, expected_code, result.stderr)
                self.assertEqual(result.stdout, expected_output)



if __name__ == "__main__":
    unittest.main()
