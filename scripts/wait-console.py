#!/usr/bin/env python3
"""Poll the simulator console until N '[offline-talk-assist] line' entries (completed lines) appear, or timeout.

usage: wait-console.py N [TIMEOUT_S] [PORT] [--nudge]

--nudge takes a webview screenshot every poll. macOS stops the webview's timers
and workers while the simulator window is not visible (e.g. the screen is
locked), and a snapshot lets it run for a moment.
"""
import json
import sys
import time
import urllib.request

nudge = "--nudge" in sys.argv
args = [a for a in sys.argv[1:] if a != "--nudge"]
want = int(args[0])
timeout = float(args[1]) if len(args) > 1 else 120
port = args[2] if len(args) > 2 else "9898"
deadline = time.time() + timeout
since = -1
results = 0
while time.time() < deadline:
    query = f"?since_id={since}" if since >= 0 else ""
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/console{query}") as r:
        data = json.load(r)
    for e in data["entries"]:
        if e["id"] <= since:
            continue
        since = e["id"]
        msg = e["message"]
        if "Flutter Bridge intercepted" in msg or msg.startswith("[ShadowTimers]"):
            continue
        print(f'{e["level"]}: {msg}')
        if msg.startswith("[offline-talk-assist] line"):
            results += 1
    if results >= want:
        break
    if nudge:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/screenshot/webview") as r:
            r.read()
    time.sleep(0.5 if nudge else 1)
print(f"results: {results}")
