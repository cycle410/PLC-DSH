"""Headless launcher for the EBPro AI Studio local REST/MCP service.

The MIT EBPro AI Studio project normally starts a PySide desktop window and then
serves the same API from its server thread. This launcher skips the window and
runs the FastAPI app directly, so the local service stays in the background.

It uses the AI Studio source tree supplied with --root and its own dependencies.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description="Run the EBPro AI Studio local service without its GUI.")
    parser.add_argument("--root", required=True, help="EBPro AI Studio source/installation root.")
    parser.add_argument("--port", type=int, default=int(os.environ.get("MAII_PORT", "18888")))
    args = parser.parse_args()
    root = Path(args.root).resolve()
    if not (root / "server" / "api_mcp_server.py").is_file():
        print(f"EBPro AI Studio server not found under {root}", file=sys.stderr)
        return 2
    sys.path.insert(0, str(root))
    os.environ.setdefault("MAII_PACKAGE_ROOT", str(root))
    os.environ.setdefault("MAII_RUNTIME_DIR", str(root / ".local"))
    os.environ["MAII_PORT"] = str(args.port)
    try:
        import uvicorn
        from core.ebpro_executor import EBProExecutor
        from server.api_mcp_server import create_app
        from server.stdio_client import load_or_create_api_key
    except ImportError as exc:
        print(f"Weintek service dependency missing: {exc}", file=sys.stderr)
        return 3
    try:
        executor = EBProExecutor.from_config()
        app = create_app(executor, load_or_create_api_key(), lambda message: print(message, file=sys.stderr, flush=True))
        uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
    except Exception as exc:  # keep startup errors visible in the log
        print(f"Weintek service failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 4
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
