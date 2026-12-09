"""Tiny JSON bridge between the AgentPLC host and the vendored Schneider backend.

Reads one JSON request from stdin:
    {"action": "new_project", "args": {"path": "...", "template": "TM221M16R"}}

and writes one JSON response to stdout. Only offline actions are exposed here;
`compile` needs Machine Expert - Basic and the pywinauto driver, which this
bridge deliberately does not start.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "schneider"))

from schneider_mcp.server import Server  # noqa: E402


def main() -> int:
    try:
        request = json.load(sys.stdin)
    except ValueError as exc:
        print(json.dumps({"ok": False, "error": f"invalid JSON request: {exc}"}))
        return 2
    action = request.get("action")
    args = request.get("args") or {}
    server = Server(None, None, True)
    try:
        result = server.call(action, args)
    except Exception as exc:  # report the backend error as JSON, not a traceback
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    raise SystemExit(main())
