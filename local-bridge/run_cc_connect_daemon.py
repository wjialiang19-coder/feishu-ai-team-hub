# -*- coding: utf-8 -*-
r"""
Hidden background launcher for cc-connect Feishu Multi-AI Bridge (Windows / cross-platform).

Features:
1. Split proxy routing:
   - Feishu / Lark WebSocket & REST API bypass proxy (low-latency direct connection);
   - AI CLI backends (Antigravity / Codex) & Cloudflare Worker mirror use optional HTTP proxy.
2. Built-in 1.5s Feishu Card 2.0 plaintext mirror thread:
   - Watches `~/.cc-connect/sessions/*.json` and mirrors full Markdown replies to
     `<WORKER_URL>/api/mirror` so cloud bots reading Feishu history via API see 100% full text
     instead of Feishu's Card 2.0 downgrade placeholder ("请升级至最新版本客户端").
3. Single-instance lock file protection and persistent logging to `~/.cc-connect/cc_connect.log`.

Configuration (either via `~/.cc-connect/mirror_config.local.json` or environment variables):
  {
    "worker_url": "https://your-worker.workers.dev",
    "runner_token": "YOUR_RUNNER_TOKEN",
    "proxy_url": "http://127.0.0.1:7890",
    "work_dir": "C:\\path\\to\\your\\workspace",
    "bot_prefix_map": {
      "hajimi": "哈基米",
      "codex": "codex"
    }
  }
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from datetime import datetime
from pathlib import Path

CC_DIR = Path.home() / ".cc-connect"
CC_DIR.mkdir(parents=True, exist_ok=True)
CONFIG_PATH = CC_DIR / "config.toml"
LOG_PATH = CC_DIR / "cc_connect.log"
LOCK_PATH = CC_DIR / "cc_connect_daemon.lock"
SESSIONS_DIR = CC_DIR / "sessions"
MIRROR_STATE_PATH = CC_DIR / "mirror_state.json"
MIRROR_CFG_PATH = CC_DIR / "mirror_config.local.json"


def _load_runtime_cfg() -> dict:
    cfg: dict = {}
    if MIRROR_CFG_PATH.exists():
        try:
            cfg = json.loads(MIRROR_CFG_PATH.read_text(encoding="utf-8"))
        except Exception:
            cfg = {}
    return {
        "worker_url": str(cfg.get("worker_url") or os.environ.get("FEISHU_HUB_WORKER_URL") or "").rstrip("/"),
        "runner_token": str(cfg.get("runner_token") or os.environ.get("FEISHU_HUB_RUNNER_TOKEN") or "").strip(),
        "proxy_url": str(cfg.get("proxy_url") or os.environ.get("FEISHU_HUB_PROXY_URL") or "").strip(),
        "work_dir": str(cfg.get("work_dir") or os.environ.get("FEISHU_HUB_WORK_DIR") or str(Path.home())).strip(),
        "bot_prefix_map": cfg.get("bot_prefix_map") or {"hajimi": "哈基米", "codex": "codex"},
    }


def _acquire_lock():
    if os.name == "nt":
        import msvcrt

        fh = LOCK_PATH.open("a+b")
        try:
            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            fh.seek(0)
            fh.truncate()
            fh.write(f"{os.getpid()}\n".encode("ascii"))
            fh.flush()
            return fh
        except OSError:
            fh.close()
            return None
    return LOCK_PATH.open("w", encoding="utf-8")


def _parse_iso_to_ms(ts: str) -> int:
    if not ts:
        return 0
    s = ts.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    # Truncate Go nanosecond precision (>6 fractional digits) for Python < 3.11 compatibility
    s = re.sub(r"(\.\d{6})\d+", r"\1", s)
    try:
        return int(datetime.fromisoformat(s).timestamp() * 1000)
    except Exception:
        return 0


def _load_sent_keys() -> set[str]:
    if not MIRROR_STATE_PATH.exists():
        return set()
    try:
        data = json.loads(MIRROR_STATE_PATH.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return set(str(x) for x in data[-500:])
    except Exception:
        pass
    return set()


def _save_sent_keys(keys: set[str]) -> None:
    try:
        MIRROR_STATE_PATH.write_text(json.dumps(sorted(keys)[-500:], ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass


def _mirror_sessions_loop(stop_event: threading.Event, rt: dict) -> None:
    worker_url = rt["worker_url"]
    runner_token = rt["runner_token"]
    if not worker_url or not runner_token:
        return

    mirror_url = f"{worker_url}/api/mirror"
    proxy_url = rt["proxy_url"]
    proxy_map = {"http": proxy_url, "https": proxy_url} if proxy_url else {}
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(proxy_map))

    prefix_map: dict[str, str] = {k.lower(): str(v) for k, v in (rt["bot_prefix_map"] or {}).items()}
    sent_keys = _load_sent_keys()
    file_mtimes: dict[str, float] = {}

    while not stop_event.is_set():
        try:
            if SESSIONS_DIR.exists():
                pending = []
                for p in SESSIONS_DIR.glob("*.json"):
                    try:
                        st = p.stat()
                    except OSError:
                        continue
                    key_path = str(p)
                    if file_mtimes.get(key_path) == st.st_mtime:
                        continue
                    file_mtimes[key_path] = st.st_mtime

                    name_lower = p.name.lower()
                    sender = None
                    for prefix, label in prefix_map.items():
                        if name_lower.startswith(prefix):
                            sender = label
                            break
                    if not sender:
                        continue

                    try:
                        raw = json.loads(p.read_text(encoding="utf-8"))
                    except Exception:
                        continue

                    for sess in (raw.get("sessions") or {}).values():
                        for msg in sess.get("history") or []:
                            if msg.get("role") != "assistant":
                                continue
                            content = str(msg.get("content") or "").strip()
                            ts_ms = _parse_iso_to_ms(str(msg.get("timestamp") or ""))
                            if not content or not ts_ms:
                                continue
                            dedup = hashlib.sha256(
                                f"{sender}|{ts_ms}|{content[:160]}".encode("utf-8")
                            ).hexdigest()[:24]
                            if dedup in sent_keys:
                                continue
                            pending.append(
                                {"dedup_key": dedup, "sender": sender, "ts_ms": ts_ms, "content": content}
                            )

                if pending:
                    req = urllib.request.Request(
                        mirror_url,
                        data=json.dumps({"items": pending}, ensure_ascii=False).encode("utf-8"),
                        headers={
                            "Authorization": f"Bearer {runner_token}",
                            "Content-Type": "application/json; charset=utf-8",
                            "Accept": "application/json",
                            # Explicit User-Agent avoids Cloudflare error 1010 blocking Python-urllib
                            "User-Agent": "feishu-ai-team-mirror/1.0",
                        },
                        method="POST",
                    )
                    with opener.open(req, timeout=15) as resp:
                        if resp.status == 200:
                            for it in pending:
                                sent_keys.add(it["dedup_key"])
                            _save_sent_keys(sent_keys)
        except Exception:
            file_mtimes.clear()

        stop_event.wait(1.5)


def main() -> int:
    lock_fh = _acquire_lock()
    if lock_fh is None:
        return 0

    rt = _load_runtime_cfg()
    stop_event = threading.Event()
    threading.Thread(target=_mirror_sessions_loop, args=(stop_event, rt), daemon=True).start()

    try:
        cc_bin = shutil.which("cc-connect.cmd") or shutil.which("cc-connect.exe") or shutil.which("cc-connect")
        if not cc_bin:
            raise RuntimeError("cc-connect not found on PATH. Install with: npm install -g cc-connect")

        env = os.environ.copy()
        if rt["proxy_url"]:
            env["HTTP_PROXY"] = rt["proxy_url"]
            env["HTTPS_PROXY"] = rt["proxy_url"]
        # Always bypass proxy for Feishu / Lark endpoints for low-latency WebSocket stability
        env["NO_PROXY"] = "localhost,127.0.0.1,open.feishu.cn,.feishu.cn,feishu.cn,.larkoffice.com,larkoffice.com,.larksuite.com,larksuite.com"
        env["no_proxy"] = env["NO_PROXY"]
        env["PYTHONUTF8"] = "1"

        with LOG_PATH.open("a", encoding="utf-8", buffering=1) as log_f:
            log_f.write(f"\n[{time.strftime('%Y-%m-%d %H:%M:%S')}] Starting cc-connect ({cc_bin}) + card-body mirror...\n")
            log_f.flush()
            creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
            proc = subprocess.Popen(
                [cc_bin, "--config", str(CONFIG_PATH), "--force"],
                cwd=rt["work_dir"],
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log_f,
                stderr=log_f,
                creationflags=creationflags,
            )
            return proc.wait()
    finally:
        stop_event.set()
        try:
            lock_fh.close()
        except Exception:
            pass


if __name__ == "__main__":
    sys.exit(main())
