# ==============================================================================
# Clips-Cast-YT Startup Script
# Starts all required services and opens the frontend in your browser.
# Run this whenever you want to use Clips-Cast-YT:  .\start-clipscast.ps1
# ==============================================================================

$ErrorActionPreference = "Stop"
$PROJECT_DIR = $PSScriptRoot
$FRONTEND_URL = "http://localhost:3107"
$BACKEND_URL = "http://localhost:8000"

Write-Output "=============================================="
Write-Output "  Clips-Cast-YT Startup"
Write-Output "=============================================="
Write-Output ""

# 1. Check we're in the right directory
if (!(Test-Path "$PROJECT_DIR\.env")) {
    Write-Error "ERROR: .env not found at $PROJECT_DIR\.env"
    Write-Output "Make sure you ran the installation first."
    exit 1
}

# 2. Check Docker Engine is reachable
Write-Output "[1/5] Checking Docker Engine..."
$dockerInfo = docker info --format "{{.ServerVersion}}" 2>$null
if ($LASTEXITCODE -ne 0 -or -not $dockerInfo) {
    Write-Output "  Docker Engine is not running."
    Write-Output "  Please open Docker Desktop and wait for it to become ready, then run this script again."
    exit 1
}
Write-Output "  Docker Engine $dockerInfo is running."

# 3. Change to project directory
Push-Location $PROJECT_DIR

# 4. Bring up the stack (no rebuild - uses existing images)
Write-Output "[2/5] Starting Clips-Cast-YT services..."
$upOutput = docker compose up -d 2>&1
if ($LASTEXITCODE -ne 0) {
    Write-Output $upOutput
    Write-Output "  WARNING: docker compose up reported issues, but services may already be running."
} else {
    Write-Output $upOutput
}

# 5. Wait for services to become healthy
Write-Output "[3/5] Waiting for services to become healthy..."
$services = @("clipscast-frontend", "clipscast-backend", "clipscast-worker", "clipscast-postgres", "clipscast-redis")
$maxWait = 180  # seconds
$elapsed = 0
$allHealthy = $false

while ($elapsed -lt $maxWait) {
    $healthyCount = 0
    foreach ($svc in $services) {
        $status = docker inspect --format "{{.State.Health.Status}}" $svc 2>$null
        if ($status -eq "healthy") {
            $healthyCount++
        }
    }
    if ($healthyCount -eq $services.Count) {
        $allHealthy = $true
        break
    }
    Write-Output "  ${healthyCount}/5 services healthy... (${elapsed}s elapsed)"
    Start-Sleep -Seconds 5
    $elapsed += 5
}

if (-not $allHealthy) {
    Write-Output "  WARNING: Not all services became healthy within ${maxWait}s."
    Write-Output "  You can still try opening the app, but some features may not work."
} else {
    Write-Output "  All 5 services are healthy."
}

# 6. Open the frontend in the default browser
Write-Output "[4/5] Opening Clips-Cast-YT in your browser..."
Start-Process $FRONTEND_URL

# 7. Show summary
Write-Output "[5/5] Done!"
Write-Output ""
Write-Output "=============================================="
Write-Output "  Clips-Cast-YT is ready"
Write-Output "=============================================="
Write-Output "  Frontend : $FRONTEND_URL"
Write-Output "  Backend  : $BACKEND_URL"
Write-Output "  API docs : $BACKEND_URL/docs"
Write-Output ""
Write-Output "  Sign up or sign in, then upload your videos."
Write-Output "  Processing runs sequentially (one video at a time) to protect your 8 GB RAM."
Write-Output ""
Write-Output "  To stop:    docker compose stop"
Write-Output "  To restart: .\start-clipscast.ps1"
Write-Output "  To remove:  docker compose down   (keeps your data volumes)"
Write-Output ""
Write-Output "  NEVER run: docker compose down -v  (deletes your database and media)"
Write-Output "=============================================="

Pop-Location
