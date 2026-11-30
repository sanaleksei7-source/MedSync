# Аккуратная остановка сервера MedSync (через файл остановки; база закрывается правильно). От имени администратора:
#   powershell -ExecutionPolicy Bypass -File C:\MedSync\current\deploy\windows\stop.ps1
# Не используйте для остановки «Завершить» в Планировщике или диспетчере задач: оборванная база может не открыться.
param([string]$Root = "C:\MedSync", [switch]$NoService)
. (Join-Path $PSScriptRoot "common.ps1")
Stop-MedSync $Root -NoService:$NoService
Write-Host "Сервер MedSync остановлен." -ForegroundColor Green
