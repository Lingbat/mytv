#!/usr/bin/env python3
"""Run the local-loopback MyTV 0.17.2 compatibility matrix demo."""
from __future__ import annotations

import argparse
import json
import secrets
import sys
import webbrowser
from pathlib import Path

sys.dont_write_bytecode = True

try:  # pragma: no cover - supports script and module execution
    from . import matrix
except ImportError:  # pragma: no cover
    import matrix  # type: ignore


def _summary(repo_root: Path, ttl_hours: float) -> dict:
    app = matrix.MatrixApplication(repo_root, ttl_hours=ttl_hours)
    payload = app.payload("public")
    return {
        "fixed_denominator": payload["fixed_denominator"],
        "summary": payload["summary"],
        "load_errors": app.load_errors,
        "ttl_hours": ttl_hours,
        "local_demo_only": True,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MyTV 0.17.2 local isolated compatibility matrix demo")
    parser.add_argument("--port", type=int, default=0, help="loopback port, 0 chooses an ephemeral port")
    parser.add_argument("--ttl-hours", type=float, default=24.0,
                        help="local-demo evidence expiry; 0 makes existing conclusions expire immediately")
    parser.add_argument("--open", action="store_true", help="open the ordinary-user page in the default browser")
    parser.add_argument("--smoke", action="store_true", help="print a summary without starting the HTTP server")
    args = parser.parse_args(argv)
    if args.ttl_hours < 0:
        parser.error("--ttl-hours must be non-negative")
    if not (0 <= args.port <= 65535):
        parser.error("--port must be between 0 and 65535")

    repo_root = Path(__file__).resolve().parents[2]
    if args.smoke:
        print(json.dumps(_summary(repo_root, args.ttl_hours), ensure_ascii=False, indent=2))
        return 0

    admin_token = secrets.token_urlsafe(18)
    server = matrix.MatrixServer(
        repo_root,
        admin_token=admin_token,
        port=args.port,
        ttl_hours=args.ttl_hours,
    )
    print("MyTV 0.17.2 本地隔离兼容矩阵")
    print(f"普通用户页: {server.base_url}/")
    print(f"管理员页:   {server.base_url}/admin （先在普通用户页输入下面口令登录）")
    print(f"本地管理员口令: {admin_token}")
    print(f"证据 TTL（仅本地示范）: {args.ttl_hours:g} 小时；到期记录在页面按未知处理")
    print("仅绑定 127.0.0.1；不访问媒体或生产服务。按 Ctrl+C 结束。")
    if args.open:
        webbrowser.open(server.base_url + "/")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        return 130
    finally:
        server.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
