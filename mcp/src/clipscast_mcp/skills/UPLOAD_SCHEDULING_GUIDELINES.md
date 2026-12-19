# Clips-Cast-YT YouTube Shorts Upload Scheduling Guidelines (IST)

Use these scheduling rules whenever OpenCode, Claude, or any external AI prepares or schedules YouTube Shorts uploads via Clips-Cast-YT MCP (`clipscast_youtube_prepare_schedule` or `clipscast_youtube_schedule_batch`).

*(If the user explicitly provides fixed publish timestamps or commands immediate upload right now, follow the user's explicit request. Otherwise, apply these global reach windows automatically.)*

---

## 1. Target Audience & Timezone

- **Timezone:** `Asia/Kolkata` (**IST**, UTC+05:30).
- **Audience Scope:** All-in-one global overlap covering **India + Tier-1 (US, UK, Canada, Australia, Europe) + Tier-2**.

---

## 2. Approved All-In-One Global Windows (IST)

| Priority | Window Name | Full Window (IST) | Optimal Safe-Runway Publish Range (IST) | Anchor Slot | Audience Coverage |
|---|---|---|---|---|---|
| **1 (Best)** | **Strongest Overlap Peak** | `7:30 PM – 9:30 PM` (inside `7:00 PM – 10:30 PM`) | **`7:00 PM – 8:15 PM IST`** (`19:00 – 20:15`) | **`7:30 PM IST`** (`19:30`) | Peak India prime evening + UK/EU afternoon + US East Coast morning |
| **2** | **Midday Global Window** | `12:00 PM – 2:30 PM` | **`12:00 PM – 1:30 PM IST`** (`12:00 – 13:30`) | **`12:00 PM IST`** (`12:00`) | India lunch/break + APAC afternoon + early EU morning |
| **3** | **Late-Night Tier-1 Window** | `11:00 PM – 3:30 AM` | **`11:00 PM – 1:30 AM IST`** (`23:00 – 01:30`) | **`11:00 PM IST`** (`23:00`) | US/Canada daytime & evening + UK evening + night-owl India |

---

## 3. CRITICAL: The Window Runway Rule (Do Not Publish Near Window Close!)

YouTube Shorts rely heavily on **initial view velocity and swipe-vs-viewed signals during the first 60–120 minutes** inside an active audience window.

- **Never publish at the tail end of a window.**
  - *Bad example:* Publishing at **9:00 PM IST** leaves only **30 minutes** before the **9:30 PM IST** strongest overlap closes. Initial views stay suppressed and miss the boost.
  - *Good example:* Publishing at **7:30 PM IST** (or **7:00 PM – 8:15 PM IST**) gives **75–120+ minutes** of full peak-overlap runway while India, Tier-1, and Tier-2 are all active together!
- **Minimum required runway before a window ends:**
  - Peak Evening (`19:30–21:30` / `19:00–22:30`): at least **75–90 minutes** before `21:30` (never schedule after `20:15` if an earlier slot or next day's `19:30` is open).
  - Midday (`12:00–14:30`): at least **60 minutes** before `14:30` (publish by `13:30`).
  - Late-Night Tier-1 (`23:00–03:30`): at least **90–120 minutes** before `03:30` (publish by `01:30`).

---

## 4. Multi-Video & Multi-Day Allocation Rules

1. **1 Video (Optimal Auto-Schedule):**
   - Pick the **next upcoming high-runway anchor**, prioritizing **`19:30 IST`** (`7:30 PM IST`) first. If today's `19:00–20:15` window has passed, use `23:00 IST` (Window 3) or tomorrow's `12:00 IST` / `19:30 IST` based on urgency (default preference: next **`19:30 IST`** strongest overlap).
2. **2–3 Videos / Day:**
   - Video 1 -> **`19:30 IST`** (Strongest Overlap)
   - Video 2 -> **`12:00 IST`** (Midday Window) or **`23:00 IST`** (Late-Night Tier-1)
   - Video 3 -> Remaining high-runway window (**`12:00 IST`**, **`19:30 IST`**, **`23:00 IST`**) — OR roll additional videos to **`19:30 IST`** on subsequent days for maximum per-short initial velocity.
3. **4+ Videos (Multi-Day Batch):**
   - Avoid stacking multiple Shorts inside the same 2-hour window too close together or pushing past `20:15 IST`.
   - Spread cleanly across days using **`19:30 IST`** (and optionally `12:00 IST` / `23:00 IST` if the user wants multiple uploads/day), leaving at least 3–4 hours between same-day Shorts.

---

## 5. How to Configure in Clips-Cast-YT MCP Tools

### Option A: Explicit Per-Item IST Timestamps (Best for Multi-Window Priority)
Compute exact ISO-8601 timestamps with `+05:30` (`Asia/Kolkata`) on each item:
```json
{
  "items": [
    { "clip_id": "clip-1", "scheduled_at": "2026-12-20T19:30:00+05:30", "title": "..." },
    { "clip_id": "clip-2", "scheduled_at": "2026-12-21T12:00:00+05:30", "title": "..." },
    { "clip_id": "clip-3", "scheduled_at": "2026-12-21T19:30:00+05:30", "title": "..." }
  ],
  "timezone_name": "Asia/Kolkata",
  "save_as_draft": true
}
```

### Option B: `daily_window` Mode Focused on the High-Runway Peak
When scheduling a daily series into the strongest overlap window:
- `timezone_name`: `"Asia/Kolkata"`
- `scheduling_mode`: `"daily_window"`
- `window_start`: `"19:00"`
- `window_end`: `"20:15"` (protects runway before `21:30`!)
- `max_uploads_per_day`: `1` (or `2` with `interval_minutes=60` at `19:00` and `20:00`)

Always check `clipscast_youtube_list_items(status_group="scheduled")` before finalizing so new slots do not collide with already-scheduled videos.
