# Состояние MedSync (шаг 4.2): powershell -ExecutionPolicy Bypass -File status.ps1
param([string]$Root = "C:\MedSync", [switch]$NoService)
. (Join-Path $PSScriptRoot "common.ps1")
$state = Read-State $Root
if (-not $state.current) { Fail "MedSync в $Root не установлен." }
$node = Get-NodeExe
Write-Host "Версия: $($state.current)  (для отката: $($state.previous))"
if (-not $NoService) {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Write-Host "Задание планировщика: $(if ($t) { $t.State } else { 'НЕТ' })"
}
Write-Host "Процессов сервера: $(@(Get-MedSyncNode $Root).Count)"
Write-Host "Проверка: $(if (Test-Health $Root $node $state 3) { 'отвечает' } else { 'НЕ ОТВЕЧАЕТ' })"
$cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2((Join-Path $Root "certs\server.crt"))
$days = [int]($cert.NotAfter - (Get-Date)).TotalDays
Write-Host "Сертификат сервера действует ещё $days дн.$(if ($days -lt 30) { ' — ПОРА ПЕРЕВЫПУСТИТЬ (инструкция, раздел 6.3)' })"
$last = Get-ChildItem (Join-Path $Root "backups") -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
Write-Host "Последняя резервная копия: $(if ($last) { "$($last.Name) ($($last.LastWriteTime))" } else { 'нет' })"
$log = Join-Path $Root "logs\medsync.log"
if (Test-Path $log) { Write-Host "Журнал сервера (последние строки):"; Get-Content $log -Tail 5 -Encoding UTF8 }
