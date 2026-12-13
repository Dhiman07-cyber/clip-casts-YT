import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock

from clipscast_mcp import server


def _mock_client(monkeypatch):
    client = AsyncMock()
    monkeypatch.setattr(server, "_client", lambda: client)
    return client


def test_create_clip_task_includes_youtube_publishing_when_set(monkeypatch):
    client = _mock_client(monkeypatch)
    client.request.return_value = {"task_id": "t1", "job_id": "j1"}
    raw = asyncio.run(
        server.clipscast_create_clip_task(
            url="https://youtube.com/watch?v=abc123",
            youtube_category_id="20",
            youtube_category_name="Gaming",
            youtube_language="en",
            youtube_channel_ids=["ch1"],
            auto_schedule_youtube=True,
        )
    )
    assert json.loads(raw)["task_id"] == "t1"
    method, path = client.request.call_args.args[:2]
    assert method == "POST" and path == "/tasks/"
    body = client.request.call_args.kwargs["json_body"]
    assert body["youtube_publishing"] == {
        "category_id": "20",
        "category_name": "Gaming",
        "language": "en",
        "channel_ids": ["ch1"],
        "auto_schedule": True,
    }


def test_create_clip_task_and_batch_forward_max_clips(monkeypatch):
    client = _mock_client(monkeypatch)
    client.request.return_value = {"task_id": "t1", "job_id": "j1"}
    asyncio.run(
        server.clipscast_create_clip_task(
            url="https://youtube.com/watch?v=abc123",
            workflow="highlights",
            max_clips=10,
        )
    )
    single_body = client.request.call_args.kwargs["json_body"]
    assert single_body["workflow_options"] == {"advanced": {"max_clips": 10}}

    client.request.reset_mock()
    asyncio.run(
        server.clipscast_create_clip_tasks_batch(
            tasks=[
                {"url": "https://youtube.com/watch?v=v1", "max_clips": 8},
                {"url": "https://youtube.com/watch?v=v2"},
            ],
            max_clips=5,
        )
    )
    assert client.request.await_count == 2
    first_body = client.request.await_args_list[0].kwargs["json_body"]
    second_body = client.request.await_args_list[1].kwargs["json_body"]
    assert first_body["workflow_options"] == {"advanced": {"max_clips": 8}}
    assert second_body["workflow_options"] == {"advanced": {"max_clips": 5}}


def test_create_clip_tasks_batch_submits_all_and_handles_invalid(monkeypatch):
    client = _mock_client(monkeypatch)
    client.request.return_value = {"task_id": "t-ok", "job_id": "j-ok"}
    raw = asyncio.run(
        server.clipscast_create_clip_tasks_batch(
            tasks=[
                {"url": "https://youtube.com/watch?v=v1", "youtube_category_id": "20"},
                {"url": "https://youtube.com/watch?v=v2", "youtube_category_id": "28"},
                {"url": "bad"},
            ],
            youtube_language="en",
        )
    )
    res = json.loads(raw)
    assert res["submitted"] == 3
    assert res["succeeded"] == 2
    assert res["failed"] == 1
    assert client.request.await_count == 2


def test_wait_for_tasks_waits_for_multiple_tasks(monkeypatch):
    client = _mock_client(monkeypatch)
    client.request.side_effect = [
        {
            "id": "t1",
            "status": "completed",
            "progress": 100,
            "clips": [{"id": "c1", "hook_title": "Hook", "virality_score": 92}],
        },
        {"id": "t2", "status": "error", "error": "Private video"},
    ]
    raw = asyncio.run(
        server.clipscast_wait_for_tasks(["t1", "t2"], timeout_seconds=10, poll_interval_seconds=1.0)
    )
    res = json.loads(raw)
    assert res["all_finished"] is True
    assert res["completed_count"] == 1
    assert res["failed_count"] == 1


def test_wait_for_tasks_reports_progress_when_still_running(monkeypatch):
    client = _mock_client(monkeypatch)
    client.request.return_value = {
        "id": "t1",
        "status": "processing",
        "progress": 65,
        "progress_message": "Creating clip 2/5...",
        "clips": [],
    }
    ctx = AsyncMock()
    raw = asyncio.run(
        server.clipscast_wait_for_tasks(["t1"], timeout_seconds=5, poll_interval_seconds=1.0, ctx=ctx)
    )
    res = json.loads(raw)
    assert res["all_finished"] is False
    assert res["pending_task_ids"] == ["t1"]
    assert res["in_progress"][0]["progress_message"] == "Creating clip 2/5..."
    assert "clipscast_wait_for_tasks" in res["hint"]
    assert ctx.report_progress.await_count >= 1


def test_upload_video_streams_local_file(monkeypatch, tmp_path: Path):
    client = _mock_client(monkeypatch)
    video = tmp_path / "sample.mp4"
    video.write_bytes(b"ftypmp42")
    client.upload_file.return_value = {"video_path": "upload://u1.mp4", "message": "ok"}
    raw = asyncio.run(server.clipscast_upload_video(str(video)))
    assert json.loads(raw)["video_path"] == "upload://u1.mp4"
    client.upload_file.assert_awaited_once_with("/upload", str(video), field_name="video")


def test_youtube_schedule_batch_splits_and_confirms(monkeypatch):
    client = _mock_client(monkeypatch)
    client.request.return_value = {"batch": {"id": "b1", "status": "scheduled"}}
    raw = asyncio.run(
        server.clipscast_youtube_schedule_batch(
            items=[
                {"clip_id": "c1", "category_id": "20", "auto_subtitles": True},
                {"upload_url": "upload://local1.mp4", "category_id": "22", "title": "My Vlog"},
            ],
            channel_ids=["chA", "chB"],
            assignment_mode="split_evenly",
            language="en",
            save_as_draft=False,
        )
    )
    assert json.loads(raw)["batch"]["id"] == "b1"
    method, path = client.request.call_args.args[:2]
    assert method == "POST" and path == "/api/integrations/youtube/batches"
    payload = client.request.call_args.kwargs["json_body"]
    assert payload["confirm"] is True
    assert payload["channel_configs"]["chA"]["publish_mode"] == "scheduled"
    assert payload["channel_configs"]["chA"]["interval_minutes"] == 60
    assert payload["assignments"][0]["social_account_id"] == "chA"
    assert payload["assignments"][0]["auto_subtitles"] is True
    assert payload["assignments"][1]["social_account_id"] == "chB"
    assert payload["assignments"][1]["upload_url"] == "upload://local1.mp4"
    assert set(payload["channel_configs"].keys()) == {"chA", "chB"}


def test_youtube_schedule_single_item_defaults_to_draft_and_immediate(monkeypatch):
    client = _mock_client(monkeypatch)
    client.request.return_value = {"batch": {"id": "b-single", "status": "draft"}}
    asyncio.run(
        server.clipscast_youtube_schedule_batch(
            items=[{"clip_id": "c1"}],
            channel_ids=["chA"],
        )
    )
    method, path = client.request.call_args.args[:2]
    assert method == "POST" and path == "/api/integrations/youtube/batches"
    payload = client.request.call_args.kwargs["json_body"]
    assert payload["confirm"] is False
    assert payload["channel_configs"]["chA"]["publish_mode"] == "immediate"


def test_youtube_schedule_batch_preview_only(monkeypatch):
    client = _mock_client(monkeypatch)
    client.request.return_value = {"items": [], "channel_configs": {}}
    asyncio.run(
        server.clipscast_youtube_schedule_batch(
            items=[{"clip_id": "c1"}],
            channel_ids=["chA"],
            assignment_mode="all_channels",
            preview_only=True,
        )
    )
    method, path = client.request.call_args.args[:2]
    assert method == "POST" and path == "/api/integrations/youtube/batches/preview"
    assert client.request.call_args.kwargs["json_body"]["confirm"] is False


def test_youtube_metadata_and_actions_hit_expected_routes(monkeypatch):
    client = _mock_client(monkeypatch)
    client.request.return_value = {"ok": True}
    asyncio.run(server.clipscast_youtube_list_channels())
    assert client.request.call_args.args[:2] == ("GET", "/api/integrations/youtube/channels")

    asyncio.run(server.clipscast_youtube_list_categories("in"))
    assert client.request.call_args.args[:2] == ("GET", "/api/integrations/youtube/categories")
    assert client.request.call_args.kwargs["params"] == {"regionCode": "IN"}

    asyncio.run(server.clipscast_youtube_list_ready_clips(task_id="t1", limit=50))
    assert client.request.call_args.args[:2] == ("GET", "/api/integrations/youtube/ready-clips")
    assert client.request.call_args.kwargs["params"] == {"limit": 50, "task_id": "t1"}

    asyncio.run(server.clipscast_youtube_quota())
    assert client.request.call_args.args[:2] == ("GET", "/api/integrations/youtube/quota")

    asyncio.run(server.clipscast_youtube_list_batches(limit=10))
    assert client.request.call_args.args[:2] == ("GET", "/api/integrations/youtube/batches")

    asyncio.run(server.clipscast_youtube_batch_action("b1", "pause"))
    assert client.request.call_args.args[:2] == ("POST", "/api/integrations/youtube/batches/b1/pause")

    asyncio.run(server.clipscast_youtube_list_items(batch_id="b1", status_group="failed"))
    assert client.request.call_args.args[:2] == ("GET", "/api/integrations/youtube/items")

    asyncio.run(server.clipscast_youtube_update_item("item1", title="New", language="hi"))
    assert client.request.call_args.args[:2] == ("PATCH", "/api/integrations/youtube/items/item1")
    assert client.request.call_args.kwargs["json_body"] == {"title": "New", "language": "hi"}

    asyncio.run(server.clipscast_youtube_item_action("item1", "retry"))
    assert client.request.call_args.args[:2] == ("POST", "/api/integrations/youtube/items/item1/retry")

    asyncio.run(server.clipscast_youtube_item_action("item1", "delete"))
    assert client.request.call_args.args[:2] == ("DELETE", "/api/integrations/youtube/items/item1")

    asyncio.run(server.clipscast_youtube_analytics(days=14))
    assert client.request.call_args.args[:2] == ("GET", "/api/integrations/youtube/analytics")
    assert client.request.call_args.kwargs["params"] == {"days": 14}

    asyncio.run(
        server.clipscast_youtube_discover_trends(
            category_id="20", region_code="us", query="fps", limit=5
        )
    )
    assert client.request.call_args.args[:2] == ("GET", "/api/integrations/youtube/discover")
    assert client.request.call_args.kwargs["params"] == {
        "regionCode": "US",
        "limit": 5,
        "categoryId": "20",
        "query": "fps",
    }

    prompt_text = server.clip_and_publish_by_genre("https://youtu.be/1", "gaming")
    assert "clipscast_create_clip_tasks_batch" in prompt_text
    assert "clipscast_youtube_schedule_batch" in prompt_text
    assert "save_as_draft=True" in (server.mcp.instructions or "")


def test_schedule_batch_save_as_draft_persists_unconfirmed_batch(monkeypatch):
    client = _mock_client(monkeypatch)
    client.request.return_value = {"batch": {"id": "b-draft", "status": "draft"}}
    asyncio.run(
        server.clipscast_youtube_schedule_batch(
            items=[{"clip_id": "c1", "channel_ids": ["acc1"]}],
            save_as_draft=True,
        )
    )
    method, path = client.request.call_args.args[:2]
    assert method == "POST" and path == "/api/integrations/youtube/batches"
    assert client.request.call_args.kwargs["json_body"]["confirm"] is False
