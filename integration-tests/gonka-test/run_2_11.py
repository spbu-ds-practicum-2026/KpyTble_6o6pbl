#!/usr/bin/env python3
"""Testplan 2.11: host setSettings(host_only) races with member add_video."""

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


async def post_command(*, base_url: str, room_id: str, token: str, command_id: str, command_type: str, payload: dict, start: asyncio.Event) -> dict:
    await start.wait()
    status, body = await asyncio.to_thread(
        post,
        f"/rooms/{room_id}/commands",
        base_url=base_url,
        token=token,
        body={"command_id": command_id, "type": command_type, "payload": payload},
    )
    return {"http_status": status, "command_id": command_id, "type": command_type, "body": body}


async def main() -> int:
    config = load_config()
    base_url = str(config.get("room_service_url") or os.getenv("ROOM_SERVICE_URL") or "http://localhost:8000").rstrip("/")
    invite_code = require(config, "invite_code")
    # setSettings is host-only: /rooms/join always creates a member, so a real host token is required.
    host_token = require(config, "host_token")

    run_id = uuid.uuid4().hex[:8]
    status, member = post("/rooms/join", base_url=base_url, body={"invite_code": invite_code, "display_name": f"GonkaMember-{run_id}"})
    if status != 201 or not isinstance(member, dict):
        print("Join member failed:", status, member)
        return 1

    room_id = member["room_id"]
    member_token = member["token"]

    status, before = get(f"/rooms/{room_id}", token=host_token, base_url=base_url)
    if status != 200 or not isinstance(before, dict):
        print("Failed to read room state:", status, before)
        post(f"/rooms/{room_id}/leave", base_url=base_url, token=member_token)
        return 1
    if before.get("control_mode") != "all":
        print("Precondition failed: room must be in control_mode='all' before 2.11 (see testplan).")
        print("Current state:", json.dumps(before, ensure_ascii=False, indent=2))
        post(f"/rooms/{room_id}/leave", base_url=base_url, token=member_token)
        return 2

    host_participant = next(
        (p for p in before.get("participants", []) if p.get("role") == "host"),
        None,
    )
    host_participant_id = host_participant.get("id", "unknown") if isinstance(host_participant, dict) else "unknown"

    start = asyncio.Event()
    host_cmd = {
        "base_url": base_url,
        "room_id": room_id,
        "token": host_token,
        "command_id": f"2.11-host-set-host-only-{run_id}",
        "command_type": "set_settings",
        "payload": {"mode": "host_only"},
        "start": start,
    }
    member_cmd = {
        "base_url": base_url,
        "room_id": room_id,
        "token": member_token,
        "command_id": f"2.11-member-add-video-{run_id}",
        "command_type": "add_video",
        "payload": {"url": f"https://rutube.ru/video/CHARLIE-{run_id}/"},
        "start": start,
    }

    host_task = asyncio.create_task(post_command(**host_cmd))
    member_task = asyncio.create_task(post_command(**member_cmd))
    await asyncio.sleep(0)  # let both requests reach the barrier
    start.set()
    host_result, member_result = await asyncio.gather(host_task, member_task)

    final_status, final_state = get(f"/rooms/{room_id}", token=host_token, base_url=base_url)

    # Remove only the participant created by this script. The real host is left alone.
    leave_status, leave_body = post(f"/rooms/{room_id}/leave", base_url=base_url, token=member_token)

    print("== 2.11 race set_settings(host_only) vs add_video ==")
    print("room_id:", room_id)
    print("before_state_version:", before["state_version"])
    print("host participant_id (from config token):", host_participant_id)
    print("created member participant_id:", member["participant"]["id"])
    print("\n-- Host set_settings result --")
    print(json.dumps(host_result, ensure_ascii=False, indent=2))
    print("\n-- Member add_video result --")
    print(json.dumps(member_result, ensure_ascii=False, indent=2))
    print("\n-- Final state --")
    if isinstance(final_state, dict):
        print(json.dumps({
            "state_version": final_state.get("state_version"),
            "control_mode": final_state.get("control_mode"),
            "queue": final_state.get("queue"),
        }, ensure_ascii=False, indent=2))
    else:
        print(final_status, final_state)
    print("\n-- Leave created member --")
    print(leave_status, json.dumps(leave_body, ensure_ascii=False))

    member_url = member_cmd["payload"]["url"]
    added_before_mode_change = (
        member_result["http_status"] == 200
        and isinstance(final_state, dict)
        and any(item["url"] == member_url for item in final_state.get("queue", []))
        and final_state.get("state_version") == before["state_version"] + 2
    )
    rejected_after_mode_change = (
        member_result["http_status"] == 403
        and isinstance(member_result["body"], dict)
        and member_result["body"].get("error", {}).get("code") == "host_only_mode"
        and isinstance(final_state, dict)
        and not any(item["url"] == member_url for item in final_state.get("queue", []))
        and final_state.get("state_version") == before["state_version"] + 1
    )
    mode_ok = host_result["http_status"] == 200 and isinstance(final_state, dict) and final_state.get("control_mode") == "host_only"

    if mode_ok and added_before_mode_change:
        print("\nPASS (order: add_video processed before set_settings)")
        return 0
    if mode_ok and rejected_after_mode_change:
        print("\nPASS (order: set_settings processed before add_video)")
        return 0

    print("\nCHECK: unexpected result (see output/logs)")
    return 2


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
