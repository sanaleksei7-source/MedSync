# Общие функции для скриптов установки MedSync на Windows (шаг 4.2). Подключается из install/update/rollback/status.
# Раскладка папок:
#   <Root>\releases\<версия>   — распакованные пакеты (npm run release), последние 3
#   <Root>\current             — ссылка (junction) на работающую версию
#   <Root>\config\medsync.env  — настройки и ключи (доступ: администраторы и служба)
#   <Root>\data\db             — база (PGlite)
#   <Root>\certs               — сертификат сервера; <Root>\ca — ключ корневого сертификата клиники (только администраторы)
#   <Root>\backups, <Root>\logs, <Root>\state.json

$ErrorActionPreference = "Stop"
$ServiceUser = "medsync-svc"
$TaskName = "MedSync"

function Write-Step([string]$text) { Write-Host "==> $text" -ForegroundColor Cyan }
function Fail([string]$text) { Write-Host "ОШИБКА: $text" -ForegroundColor Red; exit 1 }

function Test-Admin {
  $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-NodeExe {
  $n = Get-Command node -ErrorAction SilentlyContinue
  if (-not $n) { Fail "Не найден Node.js. Установите Node.js 24 LTS с nodejs.org (раздел 2 инструкции)." }
  $v = (& $n.Source -v).TrimStart("v").Split(".")[0]
  if ([int]$v -lt 22) { Fail "Нужен Node.js 22 или новее, установлен $(& $n.Source -v)." }
  return $n.Source
}

function Read-State([string]$Root) {
  $f = Join-Path $Root "state.json"
  if (Test-Path $f) { return Get-Content $f -Raw | ConvertFrom-Json }
  return [pscustomobject]@{ current = $null; previous = $null; port = 443; ip = $null }
}

function Save-State([string]$Root, $State) {
  $State | ConvertTo-Json | Out-File -FilePath (Join-Path $Root "state.json") -Encoding utf8
}

function Expand-Release([string]$Root, [string]$Zip) {
  if (-not (Test-Path $Zip)) { Fail "Нет файла пакета $Zip" }
  $sumFile = "$Zip.sha256"
  if (Test-Path $sumFile) {
    $expected = (Get-Content $sumFile -Raw).Split(" ")[0].Trim().ToLower()
    $actual = (Get-FileHash $Zip -Algorithm SHA256).Hash.ToLower()
    if ($expected -ne $actual) { Fail "Контрольная сумма пакета не совпала: файл повреждён или подменён." }
    Write-Host "Контрольная сумма пакета совпала."
  } else { Write-Host "ВНИМАНИЕ: рядом с пакетом нет файла .sha256, подлинность не проверена." -ForegroundColor Yellow }
  $name = [IO.Path]::GetFileNameWithoutExtension($Zip)
  $releases = Join-Path $Root "releases"
  $target = Join-Path $releases $name
  if (Test-Path $target) { Fail "Версия $name уже распакована в $target" }
  New-Item -ItemType Directory -Force $releases | Out-Null
  Expand-Archive -Path $Zip -DestinationPath $releases
  if (-not (Test-Path (Join-Path $target "package.json"))) { Fail "В пакете нет папки $name с package.json" }
  return $name
}

function Build-Release([string]$Root, [string]$Name) {
  $dir = Join-Path (Join-Path $Root "releases") $Name
  Push-Location $dir
  try {
    Write-Step "Установка зависимостей (npm ci, нужен интернет)"
    & npm ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { Fail "npm ci завершился с ошибкой" }
    Write-Step "Сборка приложения (npm run build)"
    & npm run build
    if ($LASTEXITCODE -ne 0) { Fail "Сборка завершилась с ошибкой" }
  } finally { Pop-Location }
}

function Set-Current([string]$Root, [string]$Name) {
  $link = Join-Path $Root "current"
  if (Test-Path $link) { cmd /c rmdir "$link" | Out-Null }
  cmd /c mklink /J "$link" (Join-Path (Join-Path $Root "releases") $Name) | Out-Null
}

function Write-Launcher([string]$Root, [string]$NodeExe) {
  $cmd = @"
@echo off
rem Запуск сервера MedSync. Создан deploy\windows\install.ps1; не редактировать вручную.
cd /d "$Root\current"
"$NodeExe" --env-file="$Root\config\medsync.env" node_modules\tsx\dist\cli.mjs server\index.ts >> "$Root\logs\medsync.log" 2>&1
"@
  [IO.File]::WriteAllText((Join-Path $Root "run-server.cmd"), $cmd, (New-Object Text.UTF8Encoding($false)))
  # Наблюдение (шаг 4.5): проверка каждые 5 минут, тревоги через ALERT_WEBHOOK_URL / ALERT_TELEGRAM_*.
  $mon = @"
@echo off
rem Проверка сервера MedSync. Создан deploy\windows\install.ps1; не редактировать вручную.
cd /d "$Root\current"
"$NodeExe" --env-file="$Root\config\medsync.env" node_modules\tsx\dist\cli.mjs scripts\monitor.ts --root "$Root" >> "$Root\logs\monitor.log" 2>&1
"@
  [IO.File]::WriteAllText((Join-Path $Root "run-monitor.cmd"), $mon, (New-Object Text.UTF8Encoding($false)))
}

# Процессы node этой установки узнаются по пути к файлу настроек в командной строке.
function Get-MedSyncNode([string]$Root) {
  $cfg = (Join-Path $Root "config\medsync.env")
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($cfg) }
}

function Start-MedSync([string]$Root, [switch]$NoService) {
  if ($NoService) {
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$Root\run-server.cmd`"" -WindowStyle Hidden | Out-Null
  } else {
    Start-ScheduledTask -TaskName $TaskName
  }
}

# Аккуратная остановка: файл остановки (STOP_FILE в medsync.env). Сервер замечает его за секунду, дожидается
# идущей резервной копии, закрывает базу и выходит сам. Принудительное завершение — только если за 30 с не вышел:
# оборванная на записи база может не открыться (так 2026-11-30 испортилась база разработки).
function Stop-MedSync([string]$Root, [switch]$NoService) {
  $stopFile = Join-Path $Root "data\stop.request"
  if (Get-MedSyncNode $Root) {
    New-Item -ItemType File -Force -Path $stopFile | Out-Null
    for ($i = 0; $i -lt 60 -and (Get-MedSyncNode $Root); $i++) { Start-Sleep -Milliseconds 500 }
  }
  if (-not $NoService) {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($t) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
  }
  $left = @(Get-MedSyncNode $Root)
  if ($left.Count) {
    Write-Host "ВНИМАНИЕ: сервер не остановился сам за 30 с, завершаю принудительно (проверьте базу: db:status)." -ForegroundColor Yellow
    $left | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -Confirm:$false -ErrorAction SilentlyContinue }
    for ($i = 0; $i -lt 20 -and (Get-MedSyncNode $Root); $i++) { Start-Sleep -Milliseconds 500 }
  }
  if (Test-Path $stopFile) { Remove-Item -Force $stopFile -ErrorAction SilentlyContinue }
  if (Get-MedSyncNode $Root) { Fail "Сервер не остановился" }
}

function Test-Health([string]$Root, [string]$NodeExe, $State, [int]$Seconds = 90) {
  # Проверяем с самого сервера (127.0.0.1), но сертификат сверяем с адресом клиники.
  $url = "https://127.0.0.1:$($State.port)"
  $ca = Join-Path $Root "certs\rootCA.crt"
  Push-Location (Join-Path $Root "current")
  try {
    for ($i = 0; $i -lt $Seconds; $i += 3) {
      & $NodeExe node_modules\tsx\dist\cli.mjs scripts\health.ts $url --ca $ca --name $State.ip 2>$null | Out-Null
      if ($LASTEXITCODE -eq 0) { return $true }
      Start-Sleep -Seconds 3
    }
    return $false
  } finally { Pop-Location }
}

# Снимок папки базы при ОСТАНОВЛЕННОМ сервере: полная копия (приёмы, журнал аудита, пользователи) для отката.
function Save-DbSnapshot([string]$Root, [string]$Label) {
  $src = Join-Path $Root "data\db"
  if (-not (Test-Path $src)) { return $null }
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $dst = Join-Path $Root "backups\db-$Label-$stamp"
  Copy-Item -Recurse -Path $src -Destination $dst
  return $dst
}

function Remove-OldReleases([string]$Root, $State, [int]$Keep = 3) {
  $releases = Join-Path $Root "releases"
  Get-ChildItem $releases -Directory | Sort-Object CreationTime -Descending | Select-Object -Skip $Keep |
    Where-Object { $_.Name -ne $State.current -and $_.Name -ne $State.previous } |
    ForEach-Object { Remove-Item -Recurse -Force $_.FullName; Write-Host "Удалена старая версия $($_.Name)" }
}
