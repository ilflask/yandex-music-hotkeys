param(
    [string]$AsarPath = "$env:LOCALAPPDATA\Programs\YandexMusic\resources\app.asar",
    [string]$BackupPath = ""
)

$ErrorActionPreference = "Stop"
$asarPathResolved = [IO.Path]::GetFullPath($AsarPath)
$backupRoot = Join-Path $env:LOCALAPPDATA "YandexMusicGlobalRatingPatch\backups"
$clientRoot = Split-Path -Parent (Split-Path -Parent $asarPathResolved)
$clientExe = Join-Path $clientRoot "Яндекс Музыка.exe"

$running = Get-Process -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -and ([IO.Path]::GetFullPath($_.Path) -eq [IO.Path]::GetFullPath($clientExe)) } catch { $false }
}
if ($running) { throw "Закройте Яндекс Музыку и запустите restore.cmd ещё раз." }

if (-not $BackupPath) {
    $latest = Get-ChildItem -LiteralPath $backupRoot -Filter "app.asar.*.bak" -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notlike "app.asar.before-restore.*" } |
        Sort-Object LastWriteTime -Descending |
        Where-Object {
            $suffix = $_.Name.Substring("app.asar.".Length)
            Test-Path -LiteralPath (Join-Path $backupRoot ("YandexMusic.exe." + $suffix))
        } |
        Select-Object -First 1
    if (-not $latest) { throw "Резервная копия app.asar не найдена: $backupRoot" }
    $BackupPath = $latest.FullName
}

$backupResolved = [IO.Path]::GetFullPath($BackupPath)
if (-not (Test-Path -LiteralPath $backupResolved -PathType Leaf)) { throw "Резервная копия не найдена: $backupResolved" }
$backupName = [IO.Path]::GetFileName($backupResolved)
$backupSuffix = $backupName.Substring("app.asar.".Length)
$exeBackupPath = Join-Path $backupRoot ("YandexMusic.exe." + $backupSuffix)
if (-not (Test-Path -LiteralPath $exeBackupPath -PathType Leaf)) {
    throw "Парная резервная копия EXE не найдена: $exeBackupPath"
}

New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
if (Test-Path -LiteralPath $asarPathResolved) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    Copy-Item -LiteralPath $asarPathResolved -Destination (Join-Path $backupRoot "app.asar.before-restore.$stamp.bak")
    Copy-Item -LiteralPath $clientExe -Destination (Join-Path $backupRoot "YandexMusic.exe.before-restore.$stamp.bak")
}
Copy-Item -LiteralPath $backupResolved -Destination $asarPathResolved -Force
Copy-Item -LiteralPath $exeBackupPath -Destination $clientExe -Force
Write-Host "Восстановлено: $backupResolved"
Write-Host "Восстановлено: $exeBackupPath"
