param(
    [string]$AsarPath = "$env:LOCALAPPDATA\Programs\YandexMusic\resources\app.asar"
)

$ErrorActionPreference = "Stop"
$patchRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$asarPathResolved = [IO.Path]::GetFullPath($AsarPath)
$clientRoot = Split-Path -Parent (Split-Path -Parent $asarPathResolved)
$clientExe = Join-Path $clientRoot "Яндекс Музыка.exe"
$configPath = Join-Path $env:APPDATA "YandexMusic\config.json"
$backupRoot = Join-Path $env:LOCALAPPDATA "YandexMusicGlobalRatingPatch\backups"

if (-not (Test-Path -LiteralPath $asarPathResolved -PathType Leaf)) {
    throw "app.asar не найден: $asarPathResolved"
}

$running = Get-Process -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -and ([IO.Path]::GetFullPath($_.Path) -eq [IO.Path]::GetFullPath($clientExe)) } catch { $false }
}
if ($running) {
    throw "Закройте Яндекс Музыку и запустите install.cmd ещё раз."
}

$node = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $node) {
    throw "Не найден Node.js 20 или новее. Установите Node.js LTS: https://nodejs.org/"
}

if (-not (Test-Path -LiteralPath (Join-Path $patchRoot "node_modules\@electron\asar"))) {
    Write-Host "Устанавливаю локальный компонент для работы с app.asar..."
    & npm.cmd install --omit=dev --no-audit --no-fund --prefix $patchRoot
    if ($LASTEXITCODE -ne 0) { throw "Не удалось установить @electron/asar." }
}

$tempAsar = Join-Path ([IO.Path]::GetTempPath()) ("ym-global-rating-" + [guid]::NewGuid().ToString("N") + ".asar")
$tempExe = Join-Path ([IO.Path]::GetTempPath()) ("ym-global-rating-" + [guid]::NewGuid().ToString("N") + ".exe")
try {
    Write-Host "Проверяю и собираю патч..."
    & $node.Source (Join-Path $patchRoot "patcher.mjs") $asarPathResolved $tempAsar $clientExe $tempExe
    $patchExit = $LASTEXITCODE
    if ($patchExit -eq 2) {
        Write-Host "Патч уже установлен. Изменений нет."
        exit 0
    }
    if ($patchExit -ne 0 -or -not (Test-Path -LiteralPath $tempAsar) -or -not (Test-Path -LiteralPath $tempExe)) {
        throw "Сборка патча завершилась с ошибкой. Исходный app.asar не изменён."
    }

    New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
    $version = if (Test-Path -LiteralPath $clientExe) { (Get-Item -LiteralPath $clientExe).VersionInfo.FileVersion } else { "unknown" }
    $safeVersion = ($version -replace '[^0-9A-Za-z._-]', '_')
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $backupPath = Join-Path $backupRoot "app.asar.$safeVersion.$stamp.bak"
    $exeBackupPath = Join-Path $backupRoot "YandexMusic.exe.$safeVersion.$stamp.bak"

    Copy-Item -LiteralPath $asarPathResolved -Destination $backupPath
    Copy-Item -LiteralPath $clientExe -Destination $exeBackupPath
    $sourceHash = (Get-FileHash -LiteralPath $asarPathResolved -Algorithm SHA256).Hash
    $backupHash = (Get-FileHash -LiteralPath $backupPath -Algorithm SHA256).Hash
    if ($sourceHash -ne $backupHash) { throw "Хэш резервной копии не совпал. Установка остановлена." }
    $sourceExeHash = (Get-FileHash -LiteralPath $clientExe -Algorithm SHA256).Hash
    $backupExeHash = (Get-FileHash -LiteralPath $exeBackupPath -Algorithm SHA256).Hash
    if ($sourceExeHash -ne $backupExeHash) { throw "Хэш резервной копии EXE не совпал. Установка остановлена." }

    Copy-Item -LiteralPath $tempAsar -Destination $asarPathResolved -Force
    Copy-Item -LiteralPath $tempExe -Destination $clientExe -Force

    if (Test-Path -LiteralPath $configPath) {
        Copy-Item -LiteralPath $configPath -Destination (Join-Path $backupRoot "config.json.$stamp.bak")
        $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    } else {
        New-Item -ItemType Directory -Path (Split-Path -Parent $configPath) -Force | Out-Null
        $config = [pscustomobject]@{}
    }
    $hotkeys = [pscustomobject]@{ LIKE = "Ctrl+Alt+L"; DISLIKE = "Ctrl+Alt+D" }
    if (-not ($config.PSObject.Properties.Name -contains "globalShortcuts") -or
        $null -eq $config.globalShortcuts -or
        $config.globalShortcuts -is [string]) {
        if ($config.PSObject.Properties.Name -contains "globalShortcuts") {
            $config.globalShortcuts = $hotkeys
        } else {
            $config | Add-Member -NotePropertyName "globalShortcuts" -NotePropertyValue $hotkeys
        }
    } else {
        if (-not ($config.globalShortcuts.PSObject.Properties.Name -contains "LIKE")) {
            $config.globalShortcuts | Add-Member -NotePropertyName "LIKE" -NotePropertyValue "Ctrl+Alt+L"
        }
        if (-not ($config.globalShortcuts.PSObject.Properties.Name -contains "DISLIKE")) {
            $config.globalShortcuts | Add-Member -NotePropertyName "DISLIKE" -NotePropertyValue "Ctrl+Alt+D"
        }
    }
    $config | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $configPath -Encoding UTF8

    Write-Host "Готово. LIKE: $($config.globalShortcuts.LIKE); DISLIKE + следующий трек: $($config.globalShortcuts.DISLIKE)"
    Write-Host "Резервная копия: $backupPath"
    Write-Host "Резервная копия EXE: $exeBackupPath"
} finally {
    Remove-Item -LiteralPath $tempAsar -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $tempExe -Force -ErrorAction SilentlyContinue
}
