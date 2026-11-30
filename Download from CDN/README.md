# Course Video Downloader

Automates downloading a single lesson or an entire course from Bitmovin / Vimeo-CDN lesson pages (`st=video` and `st=audio` `.m3u8` streams), then merges them into clean `.mp4` files.

## How It Works

1. **`scrape-streams.mjs` (Playwright)** opens the lesson URL in Chromium using a persistent local profile (`.pw-profile`) so you only need to log in once.
2. In **Course** mode (default), it reads all lessons in order from the course sidebar (`.playback-single-layout__sidebar .sidebar-list__container:has(.sidebar-list-header)`).
3. It visits each lesson, intercepts the `st=video` and `st=audio` `.m3u8` network requests (or a master `.m3u8` fallback), and writes a temporary manifest.
4. **`download-course.ps1` (PowerShell)** downloads the separate video and audio streams with `yt-dlp`, merges them with `ffmpeg -c copy` into `01 - Lesson Title.mp4` inside `-OutputDir`, and cleans up `.tmp/`.
5. Already-downloaded `.mp4` files in `-OutputDir` are skipped automatically, so you can safely re-run to resume.

## Prerequisites

- **Node.js** (Playwright is installed automatically on the first run)
- **`yt-dlp`** and **`ffmpeg`** on `PATH`:
  ```powershell
  winget install yt-dlp.yt-dlp Gyan.FFmpeg
  ```

## Parameters

| Parameter | Default | Description |
| :--- | :--- | :--- |
| `-Url` | *(required)* | Lesson or course URL |
| `-Mode` | `Course` | `Course` (all lessons in sidebar) or `Single` |
| `-Single` | `$false` | Shorthand switch for `-Mode Single` |
| `-OutputDir` | Current working directory | Destination folder for merged `.mp4` files |
| `-Headless` | `$false` | Run Chromium headlessly (use after logging in once) |

## Usage

```powershell
# Download the whole course into a dedicated folder
.\download-course.ps1 -Url "https://example.com/app/lessons/course/412785/412786" -OutputDir "C:\Videos\Course"

# Download the whole course into the current directory
.\download-course.ps1 -Url "https://example.com/app/lessons/course/412785/412786"

# Download only a single lesson
.\download-course.ps1 -Url "https://example.com/app/lessons/course/412785/412786" -Single -OutputDir "C:\Videos\Course"
```
