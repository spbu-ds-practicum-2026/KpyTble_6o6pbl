import asyncio
import sqlite3
import uuid

import httpx
import pytest
from asgi_lifespan import LifespanManager

from app.config import Settings
from app.main import create_app
from tests.helpers import (
    MEMBERSHIP_KEYS,
    add_video,
    auth,
    command,
    create_room,
    get_state,
    join_room,
)


async def membership(client, room_id: str, token: str | None) -> httpx.Response:
    headers = auth(token) if token else {}
    return await client.get(f"/internal/rooms/{room_id}/membership", headers=headers)


def participant_by_id(state: dict, participant_id: str) -> dict:
    return next(
        participant
        for participant in state["participants"]
        if participant["id"] == participant_id
    )


async def test_participant_id_is_stable_across_entry_state_and_membership(client):
    host = await create_room(client, name="Alice")
    member = await join_room(client, host["invite_code"], name="Bob")
    room_id = host["room_id"]

    for entry in (host, member):
        participant_id = entry["participant"]["id"]
        uuid.UUID(participant_id)
        state = await get_state(client, room_id, entry["token"])
        assert (
            participant_by_id(state, participant_id)["display_name"]
            == entry["participant"]["display_name"]
        )

        response = await membership(client, room_id, entry["token"])
        assert response.status_code == 200
        body = response.json()
        assert set(body) == MEMBERSHIP_KEYS
        assert body["participant_id"] == participant_id


@pytest.mark.parametrize("mode", ["host_only", "all"])
async def test_set_settings_atomic_partial_repeat_and_host_only(client, mode):
    host = await create_room(client, control_mode=mode)
    room_id = host["room_id"]
    member = await join_room(client, host["invite_code"], name="Bob")
    command_id = "settings-partial"

    denied = await command(
        client,
        room_id,
        member["token"],
        "set_settings",
        {"censorship_enabled": True},
        expected_status=403,
    )
    assert denied["error"]["code"] == "host_only_command"

    first = await command(
        client,
        room_id,
        host["token"],
        "set_settings",
        {"censorship_enabled": True},
        command_id=command_id,
    )
    assert first["duplicate"] is False
    assert first["state"]["censorship_enabled"] is True
    assert first["state"]["control_mode"] == mode

    repeat = await command(
        client,
        room_id,
        host["token"],
        "set_settings",
        {"censorship_enabled": True},
        command_id=command_id,
    )
    assert repeat["duplicate"] is True
    assert repeat["state"] == first["state"]

    conflict = await command(
        client,
        room_id,
        host["token"],
        "set_settings",
        {"censorship_enabled": False},
        command_id=command_id,
        expected_status=409,
    )
    assert conflict["error"]["code"] == "command_id_conflict"

    both = await command(
        client,
        room_id,
        host["token"],
        "set_settings",
        {"mode": "all", "censorship_enabled": False},
    )
    assert both["state"]["control_mode"] == "all"
    assert both["state"]["censorship_enabled"] is False

    state = await get_state(client, room_id, host["token"])
    assert state["censorship_enabled"] is False
    response = await membership(client, room_id, host["token"])
    assert response.json()["censorship_enabled"] is False


async def test_legacy_set_control_mode_still_works(client):
    host = await create_room(client)
    result = await command(
        client,
        host["room_id"],
        host["token"],
        "set_control_mode",
        {"mode": "all"},
    )
    assert result["state"]["control_mode"] == "all"
    assert result["state"]["censorship_enabled"] is False

    denied = await command(
        client,
        host["room_id"],
        host["token"],
        "set_settings",
        {},
        expected_status=422,
    )
    assert denied["error"]["code"] == "invalid_payload"


async def test_set_playback_explicitly_sets_state_and_keeps_legacy_command(client):
    host = await create_room(client)
    room_id = host["room_id"]
    await add_video(client, room_id, host["token"])

    playing = await command(
        client, room_id, host["token"], "set_playback", {"is_playing": True}
    )
    assert playing["state"]["playback"]["is_playing"] is True

    paused = await command(
        client, room_id, host["token"], "set_playback", {"is_playing": False}
    )
    assert paused["state"]["playback"]["is_playing"] is False

    toggled = await command(client, room_id, host["token"], "playpause")
    assert toggled["state"]["playback"]["is_playing"] is True


async def test_next_and_remove_current_reset_to_paused_position_zero(client):
    host = await create_room(client)
    room_id = host["room_id"]
    await command(
        client,
        room_id,
        host["token"],
        "add_video",
        {"url": "https://rutube.ru/video/one/"},
    )
    second = await command(
        client,
        room_id,
        host["token"],
        "add_video",
        {"url": "https://rutube.ru/video/two/"},
    )
    second_id = second["state"]["queue"][1]["id"]

    await command(client, room_id, host["token"], "set_playback", {"is_playing": True})
    moved = await command(client, room_id, host["token"], "next")
    assert moved["state"]["current_video_id"] == second_id
    assert moved["state"]["playback"]["is_playing"] is False
    assert moved["state"]["playback"]["position_seconds"] == 0.0

    stopped = await command(client, room_id, host["token"], "next")
    assert stopped["state"]["current_video_id"] is None
    assert stopped["state"]["playback"]["is_playing"] is False
    assert stopped["state"]["playback"]["position_seconds"] == 0.0

    added = await add_video(
        client, room_id, host["token"], "https://rutube.ru/video/three/"
    )
    current = added["state"]["playback"]["video_id"]
    await command(client, room_id, host["token"], "set_playback", {"is_playing": True})
    removed = await command(
        client, room_id, host["token"], "remove_video", {"video_id": current}
    )
    assert removed["state"]["current_video_id"] is not None
    assert removed["state"]["current_video_id"] != current
    assert removed["state"]["playback"]["is_playing"] is False
    assert removed["state"]["playback"]["position_seconds"] == 0.0


async def test_connect_disconnect_do_not_create_participant_or_restart_wait(client):
    host = await create_room(client)
    room_id = host["room_id"]
    member = await join_room(client, host["invite_code"], name="Bob")
    expected_ids = {host["participant"]["id"], member["participant"]["id"]}

    disconnected = await client.post(
        f"/rooms/{room_id}/disconnect", headers=auth(host["token"])
    )
    assert disconnected.status_code == 200
    repeated = await client.post(
        f"/rooms/{room_id}/disconnect", headers=auth(host["token"])
    )
    assert repeated.status_code == 200
    assert repeated.json()["state_version"] == disconnected.json()["state_version"]
    assert (
        participant_by_id(repeated.json(), host["participant"]["id"])["connected"]
        is False
    )

    response = await membership(client, room_id, host["token"])
    assert response.status_code == 200
    assert response.json()["connected"] is False

    connected = await client.post(
        f"/rooms/{room_id}/connect", headers=auth(host["token"])
    )
    assert connected.status_code == 200
    repeated_connect = await client.post(
        f"/rooms/{room_id}/connect", headers=auth(host["token"])
    )
    assert repeated_connect.status_code == 200
    assert repeated_connect.json()["state_version"] == connected.json()["state_version"]
    assert {p["id"] for p in repeated_connect.json()["participants"]} == expected_ids

    await asyncio.sleep(0.6)
    state = await get_state(client, room_id, member["token"])
    assert participant_by_id(state, host["participant"]["id"])["role"] == "host"


async def test_short_disconnect_keeps_role_long_disconnect_transfers_and_return(
    client,
):
    host = await create_room(client)
    room_id = host["room_id"]
    await asyncio.sleep(0.01)
    member = await join_room(client, host["invite_code"], name="Bob")

    await client.post(f"/rooms/{room_id}/disconnect", headers=auth(host["token"]))
    await asyncio.sleep(0.1)
    await client.post(f"/rooms/{room_id}/connect", headers=auth(host["token"]))
    await asyncio.sleep(0.4)
    state = await get_state(client, room_id, member["token"])
    assert participant_by_id(state, host["participant"]["id"])["role"] == "host"

    await client.post(f"/rooms/{room_id}/disconnect", headers=auth(host["token"]))
    await asyncio.sleep(0.6)
    state = await get_state(client, room_id, member["token"])
    assert participant_by_id(state, member["participant"]["id"])["role"] == "host"
    assert participant_by_id(state, host["participant"]["id"])["role"] == "member"

    await client.post(f"/rooms/{room_id}/connect", headers=auth(host["token"]))
    state = await get_state(client, room_id, host["token"])
    assert participant_by_id(state, host["participant"]["id"])["role"] == "member"
    assert participant_by_id(state, member["participant"]["id"])["role"] == "host"


@pytest.mark.parametrize("mode", ["host_only", "all"])
async def test_leave_transfers_role_and_new_host_can_control(client, mode):
    host = await create_room(client, control_mode=mode)
    room_id = host["room_id"]
    await asyncio.sleep(0.01)
    new_host = await join_room(client, host["invite_code"], name="Bob")

    left = await client.post(f"/rooms/{room_id}/leave", headers=auth(host["token"]))
    assert left.status_code == 200
    assert left.json() == {"left": True}

    state = await get_state(client, room_id, new_host["token"])
    assert participant_by_id(state, new_host["participant"]["id"])["role"] == "host"
    assert len(state["participants"]) == 1

    await add_video(client, room_id, new_host["token"])
    settings = await command(
        client,
        room_id,
        new_host["token"],
        "set_settings",
        {"censorship_enabled": True},
    )
    assert settings["state"]["censorship_enabled"] is True
    former_host = await membership(client, room_id, host["token"])
    assert former_host.status_code == 401


async def test_membership_rejects_invalid_foreign_and_left_tokens(client):
    host = await create_room(client)
    member = await join_room(client, host["invite_code"], name="Bob")
    other = await create_room(client, name="Other")

    for token in (None, "not-a-token", "extra"):
        response = await membership(client, host["room_id"], token)
        assert response.status_code == 401
        assert response.json()["error"]["code"] == "unauthorized"

    response = await membership(client, other["room_id"], host["token"])
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "wrong_room"

    await client.post(f"/rooms/{host['room_id']}/leave", headers=auth(member["token"]))
    response = await membership(client, host["room_id"], member["token"])
    assert response.status_code == 401


async def test_same_display_names_create_distinct_participants(client):
    host = await create_room(client, name="Same")
    first = await join_room(client, host["invite_code"], name="Same")
    second = await join_room(client, host["invite_code"], name="Same")
    state = await get_state(client, host["room_id"], host["token"])

    assert len(state["participants"]) == 3
    assert len({p["id"] for p in state["participants"]}) == 3
    assert [p["display_name"] for p in state["participants"]] == ["Same"] * 3
    assert first["participant"]["id"] != second["participant"]["id"]


async def test_settings_and_state_survive_restart(tmp_path):
    db_url = f"sqlite+aiosqlite:///{tmp_path / 'restart.db'}"
    settings = Settings(
        database_url=db_url,
        event_publisher="null",
        auto_create_tables=True,
    )

    app = create_app(settings)
    async with LifespanManager(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            host = await create_room(client, name="Alice")
            await command(
                client,
                host["room_id"],
                host["token"],
                "set_settings",
                {"mode": "all", "censorship_enabled": True},
            )
            await command(
                client,
                host["room_id"],
                host["token"],
                "add_video",
                {"url": "https://rutube.ru/video/restart/"},
            )

    second_app = create_app(settings)
    async with LifespanManager(second_app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=second_app), base_url="http://test"
        ) as client:
            state = await get_state(client, host["room_id"], host["token"])
            assert state["control_mode"] == "all"
            assert state["censorship_enabled"] is True
            assert len(state["queue"]) == 1
            assert state["current_video_id"] == state["queue"][0]["id"]
            response = await membership(client, host["room_id"], host["token"])
            assert response.status_code == 200
            assert response.json()["censorship_enabled"] is True


async def test_existing_room_db_gains_censorship_column_on_startup(tmp_path):
    db_path = tmp_path / "legacy.db"
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_path}",
        event_publisher="null",
        auto_create_tables=True,
    )

    app = create_app(settings)
    async with LifespanManager(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            host = await create_room(client)

    connection = sqlite3.connect(db_path)
    connection.execute("ALTER TABLE rooms DROP COLUMN censorship_enabled")
    connection.commit()
    connection.close()

    migrated_app = create_app(settings)
    async with LifespanManager(migrated_app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=migrated_app),
            base_url="http://test",
        ) as client:
            state = await get_state(client, host["room_id"], host["token"])
            assert state["censorship_enabled"] is False

            updated = await command(
                client,
                host["room_id"],
                host["token"],
                "set_settings",
                {"censorship_enabled": True},
            )
            assert updated["state"]["censorship_enabled"] is True

    connection = sqlite3.connect(db_path)
    columns = {
        row[1] for row in connection.execute("PRAGMA table_info(rooms)").fetchall()
    }
    connection.close()
    assert "censorship_enabled" in columns
