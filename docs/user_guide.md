# User Guide

## Installation

WeRender is a Python package that orchestrates Blender for you.

### Prerequisites

1. **Python 3.10+** installed.
2. **Blender 4.0+** installed and added to your system PATH (the `blender` command must work in your terminal).
3. All computers must be on the **same local network**.

### Install via Pip

Run this on **every computer** you want to use (both the main one and the render nodes):

```bash
pip install werender
```

---

## Usage

### 1. Start the Coordinator (Your Main PC)

This is the computer where you have your Blender file.

```bash
# Basic usage
werender coordinator --file my_project.blend --frames 1-250

# Just start the server (you can upload files later via the dashboard)
werender coordinator
```

The Coordinator will start a web dashboard at `http://localhost:8420`.

### 2. Start Workers (Other Computers)

On each worker, set `WERENDER_API_KEY` to the **worker** key printed by the
coordinator. Then start the worker (same private LAN, with Blender on `PATH`):

```bash
export WERENDER_API_KEY="your-worker-key"
werender worker
```

In PowerShell use `$env:WERENDER_API_KEY = 'your-worker-key'` instead of `export`.
The worker will:

1. Automatically look for the Coordinator on the network.
2. Connect and register itself.
3. Start downloading and rendering frames when a job is available.

---

## Web Dashboard

Open `http://localhost:8420` on your Coordinator machine (or use its local IP, e.g., `http://192.168.1.5:8420`, to view from your phone).

Enter the `coordinator` value from `~/.werender/api_keys.json` and select **Connect**.
The dashboard keeps the key in memory until you reload or close the page. Select
**Forget key** to clear it without reloading. If your authenticated proxy injects
the key, leave the field blank. Use HTTPS outside localhost or a trusted private network.

### Manage the queue

- Upload a `.blend` file, check its frame range, then start the job. Use the arrows
  on a queue row to move a project and the priority selector to change its priority.
  Open the **…** menu to rename the job, edit its frame range or replace the scene.
  Reordering changes which eligible job gets the next frame assignment; frames
  already rendering continue.
  When two jobs cross priority levels they exchange priorities as well as positions.
- Use the queue filters to find running jobs, problems or finished renders. Open
  a job to see its frame map and journal (the 100 most recent events). Select a frame to see its worker,
  failure count and any error. Select a completed frame to preview its PNG.
- The time remaining is an estimate based on completed frames and workers
  currently rendering the job. The estimate needs at least three timed frames.
- To remove a running job, pause or cancel it first, then choose **… → Delete job**
  and confirm. A job required by another unfinished job cannot be removed.
  Deleting removes the queue entry and its history; the scene and rendered files
  remain on the coordinator's disk. In **Job details**, note **Output on coordinator** before
  removing the job if you need the results later.
- With a temporary connection failure the last known queue stays visible with
  its update time. Changes become available again after reconnection. No public
  CDN or internet access is needed to open the installed dashboard on your LAN.

### Submit from Blender

1. Install `src/werender/addons/werender_submitter.py` using Blender's Add-ons preferences and enable it.
2. Set the coordinator host, port, and API key in the add-on preferences. Enable **Use HTTPS**
   if your endpoint uses TLS. Blender can save add-on preferences to disk; to avoid saving the key
   there, leave the field blank and set `WERENDER_COORDINATOR_API_KEY` in Blender's environment.
3. Save the project. In **Render Properties → WeRender**, choose the frame range and select
   **Submit Job**. The add-on uploads a temporary copy of the current working state without
   switching away from or overwriting the original file. Blender waits for the upload to finish.

Pack external assets in Blender before submitting, or select **Pack Resources in Current Scene**
to pack them in the open scene before saving the copy. That option changes the scene in memory.
If the upload times out, check the dashboard before retrying to avoid a duplicate job.

---

## Troubleshooting

### Q: Workers can't find the Coordinator

- **Firewall**: Ensure your firewall allows Python to accept incoming connections on port **8420** (TCP) and **5353** (UDP for mDNS).
- **Network Profile**: On Windows, ensure your network is set to "Private" rather than "Public". Public networks often block discovery protocols.

### Q: Blender not found

- Ensure you can type `blender --version` in your terminal. If not, add the folder containing `blender.exe` to your system's Environment Variables (Path).
