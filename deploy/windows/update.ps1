# Обновление MedSync до новой версии (шаг 4.2). От имени администратора:
#   powershell -ExecutionPolicy Bypass -File update.ps1 -Zip D:\medsync-0.2.0-....zip
# Порядок: сборка новой версии рядом (сервер ещё работает) → остановка → снимок базы → переключение → запуск → проверка.
# Если проверка не прошла — автоматически возвращается прежняя версия (база при этом не трогается).
param(
  [Parameter(Mandatory = $true)][string]$Zip,
  [string]$Root = "C:\MedSync",
  [switch]$NoService
)
. (Join-Path $PSScriptRoot "common.ps1")

if (-not $NoService -and -not (Test-Admin)) { Fail "Запустите PowerShell от имени администратора." }
$state = Read-State $Root
if (-not $state.current) { Fail "MedSync в $Root не установлен (нет state.json). Используйте install.ps1." }
$node = Get-NodeExe

Write-Step "Новая версия собирается рядом; сервер пока работает"
$release = Expand-Release $Root $Zip
Build-Release $Root $release

Write-Step "Остановка сервера"
Stop-MedSync $Root -NoService:$NoService
$snap = Save-DbSnapshot $Root "before-$release"
if ($snap) { Write-Host "Снимок базы: $snap" }

Write-Step "Переключение на $release"
$old = $state.current
Set-Current $Root $release
Start-MedSync $Root -NoService:$NoService
if (Test-Health $Root $node $state) {
  $state.previous = $old; $state.current = $release
  Save-State $Root $state
  Remove-OldReleases $Root $state
  Write-Host "Обновлено до $release. Прежняя версия $old сохранена для отката (rollback.ps1)." -ForegroundColor Green
} else {
  Write-Host "Новая версия не прошла проверку. Возвращаю $old." -ForegroundColor Yellow
  Stop-MedSync $Root -NoService:$NoService
  Set-Current $Root $old
  Start-MedSync $Root -NoService:$NoService
  if (Test-Health $Root $node $state) { Write-Host "Работает прежняя версия $old. Смотрите $Root\logs\medsync.log." -ForegroundColor Yellow }
  else { Write-Host "Прежняя версия тоже не отвечает. Возможно, новая версия изменила базу: rollback.ps1 -RestoreSnapshot $snap" -ForegroundColor Red }
  exit 1
}
