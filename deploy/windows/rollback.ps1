# Откат MedSync на прежнюю версию (шаг 4.2). От имени администратора:
#   powershell -ExecutionPolicy Bypass -File rollback.ps1
#   powershell -ExecutionPolicy Bypass -File rollback.ps1 -RestoreSnapshot C:\MedSync\backups\db-before-...  -Force
# Без -RestoreSnapshot возвращается только программа; база остаётся как есть.
# С -RestoreSnapshot база заменяется снимком, сделанным перед обновлением: ВСЁ, что внесли после него, пропадёт
# (текущая база не удаляется, а откладывается в backups\db-replaced-<время>). Поэтому нужен -Force.
param(
  [string]$Root = "C:\MedSync",
  [string]$To = "",
  [string]$RestoreSnapshot = "",
  [switch]$Force,
  [switch]$NoService
)
. (Join-Path $PSScriptRoot "common.ps1")

if (-not $NoService -and -not (Test-Admin)) { Fail "Запустите PowerShell от имени администратора." }
$state = Read-State $Root
$target = if ($To) { $To } else { $state.previous }
if (-not $target) { Fail "Нет прежней версии для отката (укажите -To <папка в $Root\releases>)." }
if (-not (Test-Path (Join-Path (Join-Path $Root "releases") $target))) { Fail "Нет версии $target в $Root\releases" }
if ($RestoreSnapshot -and -not $Force) { Fail "Восстановление базы из снимка теряет данные, внесённые после него. Повторите с -Force, если это решено." }
if ($RestoreSnapshot -and -not (Test-Path (Join-Path $RestoreSnapshot "PG_VERSION"))) { Fail "$RestoreSnapshot не похож на снимок базы (нет PG_VERSION)" }
$node = Get-NodeExe

Write-Step "Остановка сервера"
Stop-MedSync $Root -NoService:$NoService
if ($RestoreSnapshot) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $db = Join-Path $Root "data\db"
  $aside = Join-Path $Root "backups\db-replaced-$stamp"
  if (Test-Path $db) { Move-Item $db $aside; Write-Host "Текущая база отложена: $aside" }
  Copy-Item -Recurse $RestoreSnapshot $db
  Write-Host "База восстановлена из $RestoreSnapshot"
}
$from = $state.current
Set-Current $Root $target
Start-MedSync $Root -NoService:$NoService
if (Test-Health $Root $node $state) {
  $state.current = $target; $state.previous = $from
  Save-State $Root $state
  Write-Host "Работает версия $target (была $from)." -ForegroundColor Green
} else { Fail "Версия $target не отвечает. Смотрите $Root\logs\medsync.log." }
