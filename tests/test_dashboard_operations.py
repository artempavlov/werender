import asyncio
import json
import threading
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path

import httpx

from tests.test_coordinator_state import auth, client, create, request_task, server, upload
from tests.test_result_delivery import PNG
from werender.core.job import MAX_FRAME_ATTEMPTS
from werender.network.coordinator import CoordinatorServer


@asynccontextmanager
async def reconnect():
    restarted = CoordinatorServer()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=restarted.app),
                                 base_url="http://test.local") as client:
        yield restarted, client


async def test_queue_move_swaps_live_neighbors_and_controls_assignment_after_restart(client, server):
    async def add(name, priority):
        response = await create(client, server, name=name)
        assert response.status_code == 200, response.text
        job_id = response.json()["job_id"]
        url = f"/api/jobs/{job_id}"
        assert (await client.post(url + "/start", headers=auth(server))).status_code == 200
        patch = await client.patch(url, headers=auth(server), json={"priority": priority, "name": name + "!"})
        assert patch.status_code == 200, patch.text
        assert patch.json()["name"] == name + "!"
        return job_id

    a, b, c = [await add(name, priority) for name, priority in [("a", 9), ("b", 9), ("c", 2)]]
    assert (await client.patch(f"/api/jobs/{c}", headers=auth(server), json={"priority": 0})).status_code == 422
    assert (await client.patch(f"/api/jobs/{c}", headers=auth(server), json={"end_frame": 3})).status_code == 400
    assert (await client.post(f"/api/jobs/{a}/move", headers=auth(server),
                              json={"direction": "up"})).json()["moved"] is False
    for _ in range(2):
        assert (await client.post(f"/api/jobs/{c}/move", headers=auth(server),
                                  json={"direction": "up"})).status_code == 200
    async with reconnect() as (restarted, reconnected):
        jobs = (await reconnected.get("/api/jobs", headers=auth(restarted))).json()
        assert [(row["id"], row["priority"]) for row in jobs] == [(c, 9), (a, 9), (b, 2)]
        response = await request_task(reconnected, restarted)
        assert response.json()["job_id"] == c


async def test_lower_job_cannot_jump_a_higher_compatible_job(client, server):
    for worker in ('a', 'b'):
        assert (await request_task(client, server, worker)).status_code == 204
    response = await client.post('/api/resources/workers/b/limits', headers=auth(server), json={'tags': ['special']})
    assert response.status_code == 200
    high, low = [(await create(client, server, end=1, name=name)).json()['job_id'] for name in ('high', 'low')]
    server.jobs[low].worker_tags = {'special'}
    for job_id in (high, low):
        assert (await client.post(f'/api/jobs/{job_id}/start', headers=auth(server))).status_code == 200
    assert (await request_task(client, server, 'b')).status_code == 204  # a is preferred for the top job
    assert (await request_task(client, server, 'a')).json()['job_id'] == high
    assert (await request_task(client, server, 'b')).json()['job_id'] == low


async def test_job_metrics_and_event_history_follow_worker_lifecycle(client, server):
    job_id = (await create(client, server, end=6)).json()["job_id"]
    url = f"/api/jobs/{job_id}"
    headers = auth(server)

    async def summary():
        return (await client.get("/api/jobs", headers=headers)).json()[0]

    async def fail(task):
        response = await client.post(f"/api/tasks/{task['id']}/fail", headers=auth(server, "worker"),
                                     json={"assignment": task["assignment"], "error": "GPU out of memory"})
        assert response.status_code == 200

    await client.post(url + "/start", headers=headers)
    task = (await request_task(client, server)).json()
    assert (await summary())["eta_seconds"] is None
    await fail(task)
    assert (await summary())["issue_frames"] == 1
    assert (await summary())["failed_frames"] == 0
    task = (await request_task(client, server)).json()
    assert (await client.post(f"/api/tasks/{task['id']}/complete", headers=auth(server, "worker"),
                              files={"output": ("frame.png", PNG)},
                              data={"assignment": task["assignment"], "render_time": "0"})).status_code == 200
    for _ in range(3):
        task = (await request_task(client, server)).json()
        assert (await summary())["eta_seconds"] is None
        assert (await upload(client, server, task)).status_code == 200
    assert (await summary())["eta_seconds"] is None  # No worker currently rendering this job.
    task = (await request_task(client, server)).json()
    row = await summary()
    assert row["eta_seconds"] == 2.4 and row["active_workers"] == 1 and row["issue_frames"] == 0
    for attempt in range(MAX_FRAME_ATTEMPTS):
        if attempt:
            task = (await request_task(client, server)).json()
        await fail(task)
    row = await summary()
    assert row["failed_frames"] == row["issue_frames"] == 1
    details = (await client.get(url, headers=headers)).json()
    assert details["latest_completed_frame"] == 4
    assert details["tasks"][1]["completed_at"] and details["tasks"][1]["render_time_seconds"] == 1.2
    assert datetime.fromisoformat(details["tasks"][1]["completed_at"].replace("Z", "+00:00")).utcoffset() is not None
    events = details["events"]
    assert [event["id"] for event in events] == sorted((event["id"] for event in events), reverse=True)
    assert all(event["timestamp"] for event in events)
    assert any("retry" in event["message"].lower() and "GPU out of memory" in event["message"]
               and "cpu" in event["message"] for event in events)
    assert any("assigned" in event["message"].lower() and "cpu" in event["message"] for event in events)
    assert any("completed" in event["message"].lower() and "cpu" in event["message"] for event in events)
    async with reconnect() as (restarted, reconnected):
        assert (await reconnected.get(url, headers=auth(restarted))).json()["events"] == events


async def test_event_history_keeps_only_the_most_recent_events(client, server):
    job_id = (await create(client, server, end=50)).json()["job_id"]
    url = f"/api/jobs/{job_id}"
    headers = auth(server)
    await client.post(url + "/start", headers=headers)
    for _ in range(50):
        task = (await request_task(client, server)).json()
        assert (await upload(client, server, task)).status_code == 200

    async with reconnect() as (restarted, reconnected):
        details = (await reconnected.get(url, headers=auth(restarted))).json()
        assert details["status"] == "completed"
        assert len(details["events"]) == 100
        assert details["events"][0]["message"] == "Job completed"
        assert all(event["message"] not in ("Job created", "Job running") for event in details["events"])


async def test_preview_requires_coordinator_and_matching_completed_png(client, server, tmp_path):
    job_id = (await create(client, server)).json()["job_id"]
    url = f"/api/jobs/{job_id}"
    headers = auth(server)
    preview = url + "/frames/1/preview"
    assert (await client.get(preview, headers=auth(server, "worker"))).status_code == 403
    assert (await client.get(preview, headers=headers)).status_code == 404
    await client.post(url + "/start", headers=headers)
    task = (await request_task(client, server)).json()
    assert (await upload(client, server, task)).status_code == 200
    response = await client.get(preview, headers=headers)
    assert response.status_code == 200 and response.content == PNG
    assert response.headers["content-type"] == "image/png"
    assert "no-store" in response.headers["cache-control"]
    assert (await client.get(url + "/frames/2/preview", headers=headers)).status_code == 404

    output = Path((await client.get(url, headers=headers)).json()["tasks"][0]["output_file"])
    output.write_bytes(b"not a PNG")
    assert (await client.get(preview, headers=headers)).status_code == 404
    outside = tmp_path / "outside.png"
    outside.write_bytes(PNG)
    output.unlink()
    output.symlink_to(outside)
    assert (await client.get(preview, headers=headers)).status_code == 404


async def test_delete_rejects_running_and_dependencies_and_retains_files(client, server):
    job_id = (await create(client, server)).json()["job_id"]
    url = f"/api/jobs/{job_id}"
    headers = auth(server)
    assert (await client.delete(url, headers=auth(server, "worker"))).status_code == 403
    await client.post(url + "/start", headers=headers)
    first = (await request_task(client, server)).json()
    assert (await upload(client, server, first)).status_code == 200
    stale = (await request_task(client, server)).json()
    assert (await client.delete(url, headers=headers)).status_code == 409
    assert (await client.post(url + "/pause", headers=headers)).status_code == 200

    imported = await client.post("/api/jobs/import", headers=headers, files={
        "file": ("dependent.json", json.dumps({"frame_start": 1, "frame_end": 1, "depends_on": [job_id]})),
        "blend_file": ("scene.blend", b"BLENDER_v401dependent"),
    })
    assert imported.status_code == 200
    assert (await client.delete(url, headers=headers)).status_code == 409
    dependent_id = imported.json()["job_id"]
    assert (await client.delete(f"/api/jobs/{dependent_id}", headers=headers)).status_code == 200

    detail = (await client.get(url, headers=headers)).json()
    output = Path(detail["tasks"][0]["output_file"])
    scene = output.parent.parent / "source.blend"
    assert (await client.delete(url, headers=headers)).status_code == 200
    assert (await upload(client, server, stale)).status_code == 404
    assert (await client.get(url + "/frames/1/preview", headers=headers)).status_code == 404
    assert output.read_bytes() == PNG and scene.read_bytes().startswith(b"BLENDER")
    async with reconnect() as (restarted, reconnected):
        assert (await reconnected.get("/api/jobs", headers=auth(restarted))).json() == []
        assert (await upload(reconnected, restarted, first)).status_code == 404


async def test_delete_cannot_race_scene_replacement_or_inflight_result(client, server, monkeypatch):
    job_id = (await create(client, server)).json()["job_id"]
    url = f"/api/jobs/{job_id}"
    headers = auth(server)
    entered = asyncio.Event()
    release = asyncio.Event()
    prepare_scene = server._prepare_scene

    async def hold_scene(*args, **kwargs):
        entered.set()
        await release.wait()
        return await prepare_scene(*args, **kwargs)

    monkeypatch.setattr(server, "_prepare_scene", hold_scene)
    replacement = asyncio.create_task(client.post(url + "/reload_blend", headers=headers,
                                                  files={"blend": ("scene.blend", b"BLENDER_v401replacement")}))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        assert (await client.delete(url, headers=headers)).status_code == 409
    finally:
        release.set()
    assert (await replacement).status_code == 200

    stage_png = server._stage_png
    staging = threading.Event()
    finish = threading.Event()

    def hold_result(reader, partial):
        stage_png(reader, partial)
        staging.set()
        assert finish.wait(5)

    monkeypatch.setattr(server, "_stage_png", hold_result)
    await client.post(url + "/start", headers=headers)
    task = (await request_task(client, server)).json()
    pending = asyncio.create_task(upload(client, server, task))
    try:
        assert await asyncio.to_thread(staging.wait, 3)
        assert (await client.post(url + "/cancel", headers=headers)).status_code == 200
        assert (await client.delete(url, headers=headers)).status_code == 200
    finally:
        finish.set()
    assert (await pending).status_code == 404
