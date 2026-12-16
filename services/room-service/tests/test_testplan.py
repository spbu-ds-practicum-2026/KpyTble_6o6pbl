import asyncio

from tests.helpers import add_video, auth, command, create_room, get_state, join_room


async def test_get_state_returns_current_position_without_bumping_version(client):
    host = await create_room(client)
    room_id = host["room_id"]
    token = host["token"]

    await add_video(client, room_id, token)
    started = await command(
        client, room_id, token, "set_playback", {"is_playing": True}
    )
    version = started["state"]["state_version"]

    await asyncio.sleep(0.2)
    first = await get_state(client, room_id, token)
    await asyncio.sleep(0.2)
    second = await get_state(client, room_id, token)

    assert first["state_version"] == version
    assert second["state_version"] == version
    assert second["playback"]["is_playing"] is True
    assert (
        second["playback"]["position_seconds"] > first["playback"]["position_seconds"]
    )


async def test_concurrent_add_video_commands_do_not_lose_videos(client):
    host = await create_room(client)
    room_id = host["room_id"]
    await command(
        client,
        room_id,
        host["token"],
        "set_settings",
        {"mode": "all"},
    )
    first = await join_room(client, host["invite_code"], name="Bob")
    second = await join_room(client, host["invite_code"], name="Carol")

    first_payload = {"url": "https://rutube.ru/video/one/"}
    second_payload = {"url": "https://rutube.ru/video/two/"}
    before = await get_state(client, room_id, host["token"])

    results = await asyncio.gather(
        command(
            client,
            room_id,
            first["token"],
            "add_video",
            first_payload,
            command_id="add-one",
        ),
        command(
            client,
            room_id,
            second["token"],
            "add_video",
            second_payload,
            command_id="add-two",
        ),
    )

    assert [result["duplicate"] for result in results] == [False, False]
    urls = {video["url"] for video in results[-1]["state"]["queue"]}
    assert urls == {first_payload["url"], second_payload["url"]}

    state = await get_state(client, room_id, host["token"])
    assert state["state_version"] == before["state_version"] + 2
    assert [video["url"] for video in state["queue"]] == [
        video["url"] for video in results[-1]["state"]["queue"]
    ]


async def test_race_mode_change_and_member_command_permissions(client):
    """Either ordering is valid; permissions must match mode at processing time."""
    for _ in range(5):
        host = await create_room(client)
        room_id = host["room_id"]
        await command(
            client,
            room_id,
            host["token"],
            "set_settings",
            {"mode": "all"},
        )
        member = await join_room(client, host["invite_code"], name="Bob")
        before = await get_state(client, room_id, host["token"])

        mode_result, add_response = await asyncio.gather(
            command(
                client,
                room_id,
                host["token"],
                "set_settings",
                {"mode": "host_only"},
                command_id=f"host-mode-{host['room_id']}",
            ),
            client.post(
                f"/rooms/{room_id}/commands",
                headers=auth(member["token"]),
                json={
                    "command_id": f"member-add-{host['room_id']}",
                    "type": "add_video",
                    "payload": {"url": "https://rutube.ru/video/race/"},
                },
            ),
        )

        assert mode_result["state"]["control_mode"] == "host_only"
        state = await get_state(client, room_id, host["token"])
        assert state["control_mode"] == "host_only"

        if add_response.status_code == 200:
            body = add_response.json()
            assert body["duplicate"] is False
            assert [video["url"] for video in state["queue"]] == [
                "https://rutube.ru/video/race/"
            ]
            assert state["state_version"] == before["state_version"] + 2
        else:
            assert add_response.status_code == 403
            body = add_response.json()
            assert body["error"]["code"] == "host_only_mode"
            assert state["queue"] == []
            assert state["state_version"] == before["state_version"] + 1


async def test_duplicate_command_does_not_increase_version_or_publish_event(
    client, event_log
):
    host = await create_room(client)
    room_id = host["room_id"]
    token = host["token"]

    first = await command(
        client,
        room_id,
        token,
        "add_video",
        {"url": "https://rutube.ru/video/dup/"},
        command_id="dup-add",
    )
    events_before = len(event_log.events)
    version_before = first["state"]["state_version"]

    second = await command(
        client,
        room_id,
        token,
        "add_video",
        {"url": "https://rutube.ru/video/dup/"},
        command_id="dup-add",
    )

    assert second["duplicate"] is True
    assert second["state"]["state_version"] == version_before
    assert len(event_log.events) == events_before

    state = await get_state(client, room_id, token)
    assert state["state_version"] == version_before


async def test_disconnect_schedules_handover_after_processing(client, monkeypatch):
    host = await create_room(client)
    room_id = host["room_id"]
    await join_room(client, host["invite_code"], name="Bob")

    runtime = client._transport.app.state.runtime
    calls = []
    real_schedule = runtime.handover.schedule

    def wrapped_schedule(schedule_room_id, participant_id, connection_generation):
        calls.append((schedule_room_id, participant_id, connection_generation))
        return real_schedule(schedule_room_id, participant_id, connection_generation)

    monkeypatch.setattr(runtime.handover, "schedule", wrapped_schedule)
    # Avoid a late real handover from the short grace period in conftest.
    monkeypatch.setattr(runtime.handover, "_grace_seconds", 60)

    response = await client.post(
        f"/rooms/{room_id}/disconnect", headers=auth(host["token"])
    )
    assert response.status_code == 200
    body = response.json()
    disconnected = next(
        participant
        for participant in body["participants"]
        if participant["id"] == host["participant"]["id"]
    )
    assert disconnected["connected"] is False
    assert disconnected["role"] == "host"

    assert len(calls) == 1
    assert str(calls[0][0]) == room_id
    assert str(calls[0][1]) == host["participant"]["id"]
    assert calls[0][2] >= 1
