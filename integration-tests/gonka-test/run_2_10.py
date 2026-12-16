#!/usr/bin/env python3
"""Testplan 2.10: two add_video commands at the same time, different users/videos/commandIds."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import uuid
from pathlib import Path
from urllib import error, request

ROOT = Path(__file__).resolve().parent
CONFIG_PATH = ROOT / "config.json"
TIMEOUT = float(os.getenv("ROOM_SERVICE_TIMEOUT", "10"))


def load_config() -> dict:
    if not CONFIG_PATH.exists():
        raise SystemExit(f"Config not found: {CONFIG_PATH}")
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def require(config: dict, key: str) -> str:
    value = str(config.get(key, "")).strip()
    if not value:
        raise SystemExit(f"Fill '{key}' in {CONFIG_PATH}")
    return value


def post(path: str, *, base_url: str, token: str | None = None, body: dict | None = None) -> tuple[int, dict | str]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = request.Request(f"{base_url}{path}", data=data, headers=headers, method="POST")
    try:
        with request.urlopen(req, timeout=TIMEOUT) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}
    except error.HTTPError as exc:
        raw = exc.read().decode("utf-8")
        try:
            return exc.code, json.loads(raw)
        except Exception:
            return exc.code, raw


def get(path: str, *, base_url: str, token: str) -> tuple[int, dict | str]:
    req = request.Request(f"{base_url}{path}", headers={"Authorization": f"Bearer {token}"}, method="GET")
    try:
        with request.urlopen(req, timeout=TIMEOUT) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}
    except error.HTTPError as exc:
        raw = exc.read().decode("utf-8")
        try:
            return exc.code, json.loads(raw)
        except Exception:
            return exc.code, raw


async def post_command(*, base_url: str, room_id: str, token: str, command_id: str, payload: dict, start: asyncio.Event) -> dict:
    await start.wait()
    status, body = await asyncio.to_thread(
        post,
        f"/rooms/{room_id}/commands",
        base_url=base_url,
        token=token,
        body={"command_id": command_id, "type": "add_video", "payload": payload},
    )
    return {"http_status": status, "command_id": command_id, "body": body}


async def main() -> int:
    config = load_config()
    base_url = str(config.get("room_service_url") or os.getenv("ROOM_SERVICE_URL") or "http://localhost:8000").rstrip("/")
    invite_code = require(config, "invite_code")

    run_id = uuid.uuid4().hex[:8]
    status, bob = post("/rooms/join", base_url=base_url, body={"invite_code": invite_code, "display_name": f"GonkaBob-{run_id}"})
    if status != 201 or not isinstance(bob, dict):
        print("Join Bob failed:", status, bob)
        return 1
    status, carol = post("/rooms/join", base_url=base_url, body={"invite_code": invite_code, "display_name": f"GonkaCarol-{run_id}"})
    if status != 201 or not isinstance(carol, dict):
        print("Join Carol failed:", status, carol)
        return 1

    room_id = bob["room_id"]
    bob_token = bob["token"]
    carol_token = carol["token"]

    status, before = get(f"/rooms/{room_id}", token=bob_token, base_url=base_url)
    if status != 200 or not isinstance(before, dict):
        print("Failed to read room state:", status, before)
        post(f"/rooms/{room_id}/leave", base_url=base_url, token=bob_token)
        post(f"/rooms/{room_id}/leave", base_url=base_url, token=carol_token)
        return 1
    if before.get("control_mode") != "all":
        print("Precondition failed: room must be in control_mode='all' before 2.10 (see testplan).")
        print("Current state:", json.dumps(before, ensure_ascii=False, indent=2))
        post(f"/rooms/{room_id}/leave", base_url=base_url, token=bob_token)
        post(f"/rooms/{room_id}/leave", base_url=base_url, token=carol_token)
        return 2

    start = asyncio.Event()
    cmd_bob = {
        "base_url": base_url,
        "room_id": room_id,
        "token": bob_token,
        "command_id": f"2.10-add-bob-{run_id}",
        "payload": {"url": f"https://rutube.ru/video/ALPHA-{run_id}/"},
        "start": start,
    }
    cmd_carol = {
        "base_url": base_url,
        "room_id": room_id,
        "token": carol_token,
        "command_id": f"2.10-add-carol-{run_id}",
        "payload": {"url": f"https://rutube.ru/video/BRAVO-{run_id}/"},
        "start": start,
    }

    task_bob = asyncio.create_task(post_command(**cmd_bob))
    task_carol = asyncio.create_task(post_command(**cmd_carol))
    await asyncio.sleep(0)  # let both requests reach the barrier
    start.set()
    bob_result, carol_result = await asyncio.gather(task_bob, task_carol)

    # Read final state before leaving (either member token is valid here).
    _, final_state = get(f"/rooms/{room_id}", token=bob_token, base_url=base_url)

    # Remove created test participants from the room after the scenario.
    leave_bob_status, leave_bob = post(f"/rooms/{room_id}/leave", base_url=base_url, token=bob_token)
    leave_carol_status, leave_carol = post(f"/rooms/{room_id}/leave", base_url=base_url, token=carol_token)

    print("== 2.10 concurrent add_video ==")
    print("room_id:", room_id)
    print("before_state_version:", before["state_version"])
    print("bob participant_id:", bob["participant"]["id"])
    print("carol participant_id:", carol["participant"]["id"])
    print("\n-- Bob result --")
    print(json.dumps(bob_result, ensure_ascii=False, indent=2))
    print("\n-- Carol result --")
    print(json.dumps(carol_result, ensure_ascii=False, indent=2))
    print("\n-- Final state --")
    print(json.dumps({
        "state_version": final_state["state_version"],
        "control_mode": final_state["control_mode"],
        "queue": final_state["queue"],
    }, ensure_ascii=False, indent=2))
    print("\n-- Leave Bob --")
    print(leave_bob_status, json.dumps(leave_bob, ensure_ascii=False))
    print("-- Leave Carol --")
    print(leave_carol_status, json.dumps(leave_carol, ensure_ascii=False))

    urls = {item["url"] for item in final_state.get("queue", [])} if isinstance(final_state, dict) else set()
    ok = (
        bob_result["http_status"] == 200
        and carol_result["http_status"] == 200
        and cmd_bob["payload"]["url"] in urls
        and cmd_carol["payload"]["url"] in urls
        and isinstance(before, dict)
        and isinstance(final_state, dict)
        and final_state["state_version"] == before["state_version"] + 2
    )
    print("\nPASS" if ok else "\nCHECK: unexpected result (see output/logs)")
    return 0 if ok else 2


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
