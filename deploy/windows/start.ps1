# Запуск сервера MedSync и проверка, что он отвечает. От имени администратора:
#   powershell -ExecutionPolicy Bypass -File C:\MedSync\current\deploy\windows\start.ps1
param([string]$Root = "C:\MedSync", [switch]$NoService)
. (Join-Path $PSScriptRoot "common.ps1")
$state = Read-State $Root
if (Get-MedSyncNode $Root) { Write-Host "Сервер уже работает."; exit 0 }
$node = Get-NodeExe
Start-MedSync $Root -NoService:$NoService
if (Test-Health $Root $node $state) { Write-Host "Сервер MedSync работает." -ForegroundColor Green } else { Fail "Сервер не отвечает. Смотрите $Root\logs\medsync.log" }
