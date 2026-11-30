# Учение по восстановлению MedSync на компьютере клиники (шаг 4.6). Рабочую базу не трогает; сервер можно не останавливать.
#   powershell -ExecutionPolicy Bypass -File C:\MedSync\current\deploy\windows\restore-drill.ps1 -AskKey
# Берёт самую свежую копию со второго устройства (OFFSITE_DIR), если оно доступно, иначе из BACKUP_DIR (или файл -File),
# разворачивает её во временную базу в памяти и проверяет. С -AskKey спрашивает ключ DATA_KEYS (вставить из сейфа или
# менеджера паролей, на экране не показывается) — так проверяется, что сохранённая копия ключа верна.
# Результат дописывается в C:\MedSync\logs\restore-drill.log — это запись о проведённом учении.
param(
  [string]$Root = "C:\MedSync",
  [string]$File = "",
  [switch]$AskKey
)
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "common.ps1")
function Get-Setting([string]$name) {
  $f = Join-Path $Root "config\medsync.env"
  $m = Get-Content $f -Encoding UTF8 | Where-Object { $_ -match "^\s*$name\s*=\s*(.+?)\s*$" } | Select-Object -First 1
  if ($m -and $m -match "^\s*$name\s*=\s*(.+?)\s*$") { return $Matches[1] } else { return "" }
}
$node = Get-NodeExe
$pattern = '^medsync-backup-\d{8}-\d{6}Z?\.json$'
$from = "указан вручную"
if (-not $File) {
  foreach ($dir in @((Get-Setting "OFFSITE_DIR"), (Get-Setting "BACKUP_DIR"))) {
    if ($dir -and (Test-Path $dir)) {
      $newest = Get-ChildItem $dir -File | Where-Object { $_.Name -match $pattern } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
      if ($newest) { $File = $newest.FullName; $from = $(if ($dir -eq (Get-Setting "OFFSITE_DIR")) { "второе устройство" } else { "копии на сервере (второе устройство недоступно или не задано)" }); break }
    }
  }
}
if (-not $File -or -not (Test-Path $File)) { Fail "Не найдено ни одной копии для проверки." }
Write-Step "Проверка копии: $File ($from)"

$keyNote = "ключ из настроек сервера"
if ($AskKey) {
  $secure = Read-Host "Вставьте DATA_KEYS из сейфа (весь текст после «DATA_KEYS=»)" -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $env:CHECK_DATA_KEYS = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
  $keyNote = "ключ из сейфа"
}
Push-Location (Join-Path $Root "current")
try {
  $args2 = @("--env-file=$Root\config\medsync.env", "node_modules\tsx\dist\cli.mjs", "scripts\check-backup.ts", $File)
  $out = & $node @args2 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE
} finally {
  Pop-Location
  Remove-Item Env:\CHECK_DATA_KEYS -ErrorAction SilentlyContinue
}
$out | ForEach-Object { Write-Host $_ }
$verdict = if ($code -eq 0) { "УСПЕХ" } else { "НЕ ПРОШЛО" }
$line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm') $verdict; копия $([IO.Path]::GetFileName($File)) ($from); $keyNote; проверил $env:USERNAME"
Add-Content -Path (Join-Path $Root "logs\restore-drill.log") -Value $line -Encoding UTF8
Write-Host $line -ForegroundColor $(if ($code -eq 0) { "Green" } else { "Red" })
exit $code
