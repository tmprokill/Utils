`<#
.SYNOPSIS
    Automates downloading a single lesson or an entire course from a Bitmovin/Vimeo-CDN lesson page using Playwright, yt-dlp, and ffmpeg.

.EXAMPLE
    .\download-course.ps1 -Url "https://example.com/app/lessons/course/412785/412786" -OutputDir "D:\Courses\DoubleBass"
    .\download-course.ps1 -Url "https://example.com/app/lessons/course/412785/412786" -Single
    .\download-course.ps1 -Url "https://example.com/app/lessons/course/412785/412786" -Mode Single -OutputDir "."
#>

[CmdletBinding()]
param (
    [Parameter(Mandatory = $true)]
    [string]$Url,

    [ValidateSet("Course", "Single")]
    [string]$Mode = "Course",

    [switch]$Single,

    [string]$OutputDir = (Get-Location).Path,

    [switch]$Headless
)

$ErrorActionPreference = "Stop"

if ($Single) {
    $Mode = "Single"
}

function Assert-Command {
    param([string]$Name, [string]$InstallHint)
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        Write-Error "Required tool '$Name' was not found on PATH. $InstallHint"
        exit 1
    }
}

function Sanitize-FileName {
    param([string]$Name)
    $invalid = [System.IO.Path]::GetInvalidFileNameChars()
    $clean = $Name
    foreach ($ch in $invalid) {
        $clean = $clean.Replace($ch, "_")
    }
    return $clean.Trim(" ", ".")
}

Assert-Command -Name "node" -InstallHint "Install Node.js from https://nodejs.org/"
Assert-Command -Name "yt-dlp" -InstallHint "Install via: winget install yt-dlp.yt-dlp"
Assert-Command -Name "ffmpeg" -InstallHint "Install via: winget install Gyan.FFmpeg"

# Ensure Playwright is installed locally next to this script
$pwModuleDir = Join-Path $PSScriptRoot "node_modules\playwright"
if (-not (Test-Path $pwModuleDir)) {
    Write-Host "[Setup] Installing Playwright dependencies in $PSScriptRoot..." -ForegroundColor Cyan
    Push-Location $PSScriptRoot
    try {
        npm install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
        npx playwright install chromium
        if ($LASTEXITCODE -ne 0) { throw "playwright install chromium failed." }
    } finally {
        Pop-Location
    }
}

# Resolve and create output directory
if (-not (Test-Path $OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
}
$resolvedOutputDir = (Resolve-Path $OutputDir).Path

$profileDir = Join-Path $PSScriptRoot ".pw-profile"
$tempRoot = Join-Path $PSScriptRoot ".tmp"
New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null

$manifestPath = Join-Path $tempRoot ("manifest-" + [guid]::NewGuid().ToString("N") + ".json")
$scraperScript = Join-Path $PSScriptRoot "scrape-streams.mjs"

try {
    $nodeArgs = @(
        $scraperScript,
        "--url", $Url,
        "--mode", $Mode.ToLowerInvariant(),
        "--profile", $profileDir,
        "--out", $manifestPath
    )
    if ($Headless) {
        $nodeArgs += "--headless"
    }

    Write-Host "[1/2] Launching Playwright to collect stream URLs (Mode: $Mode)..." -ForegroundColor Cyan
    & node @nodeArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Playwright scraper exited with code $LASTEXITCODE."
    }

    if (-not (Test-Path $manifestPath)) {
        throw "Manifest file was not created: $manifestPath"
    }

    $lessons = Get-Content -Path $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($lessons -isnot [System.Array]) {
        $lessons = @($lessons)
    }

    Write-Host "`n[2/2] Downloading and merging $($lessons.Count) lesson(s) into: $resolvedOutputDir" -ForegroundColor Cyan

    foreach ($lesson in $lessons) {
        $safeTitle = Sanitize-FileName -Name $lesson.title
        if ([string]::IsNullOrWhiteSpace($safeTitle)) {
            $safeTitle = "Lesson_$($lesson.index)"
        }

        $prefix = if ($Mode -eq "Course") { "{0:D2} - " -f [int]$lesson.index } else { "" }
        $finalFile = Join-Path $resolvedOutputDir "$prefix$safeTitle.mp4"

        if (Test-Path $finalFile) {
            Write-Host "[Skip] Already exists: $finalFile" -ForegroundColor DarkGray
            continue
        }

        Write-Host "`n[Download] ($($lesson.index)/$($lessons.Count)) $safeTitle" -ForegroundColor Green

        $referer = if ($lesson.referer) { $lesson.referer } else { $Url }

        if ($lesson.videoM3u8 -and $lesson.audioM3u8) {
            $jobId = [guid]::NewGuid().ToString("N")
            $tempVideo = Join-Path $tempRoot "video-$jobId.mp4"
            $tempAudio = Join-Path $tempRoot "audio-$jobId.m4a"

            try {
                Write-Host "  -> Downloading video stream..."
                & yt-dlp --no-part --quiet --progress --referer $referer -o $tempVideo $lesson.videoM3u8
                if ($LASTEXITCODE -ne 0 -or -not (Test-Path $tempVideo)) {
                    Write-Warning "Failed to download video stream for '$safeTitle'. Skipping."
                    continue
                }

                Write-Host "  -> Downloading audio stream..."
                & yt-dlp --no-part --quiet --progress --referer $referer -o $tempAudio $lesson.audioM3u8
                if ($LASTEXITCODE -ne 0 -or -not (Test-Path $tempAudio)) {
                    Write-Warning "Failed to download audio stream for '$safeTitle'. Skipping."
                    continue
                }

                Write-Host "  -> Merging video + audio with ffmpeg..."
                & ffmpeg -y -loglevel warning -i $tempVideo -i $tempAudio -c copy $finalFile
                if ($LASTEXITCODE -ne 0) {
                    Write-Warning "ffmpeg merge failed for '$safeTitle'."
                    continue
                }

                Write-Host "  -> Saved: $finalFile" -ForegroundColor Cyan
            } finally {
                Remove-Item -Path $tempVideo, $tempAudio -Force -ErrorAction SilentlyContinue
            }
        } elseif ($lesson.masterM3u8) {
            Write-Host "  -> Downloading master playlist via yt-dlp..."
            & yt-dlp --no-part --quiet --progress --referer $referer -f "bv*+ba/b" --merge-output-format mp4 -o $finalFile $lesson.masterM3u8
            if ($LASTEXITCODE -ne 0) {
                Write-Warning "yt-dlp failed for master playlist of '$safeTitle'."
                continue
            }
            Write-Host "  -> Saved: $finalFile" -ForegroundColor Cyan
        } else {
            Write-Warning "No video/audio .m3u8 streams captured for '$safeTitle' ($($lesson.lessonUrl)). Skipping."
        }
    }

    Write-Host "`nDone! Files saved to: $resolvedOutputDir" -ForegroundColor Green
} finally {
    Remove-Item -Path $manifestPath -Force -ErrorAction SilentlyContinue
}
