# Копия резервных копий MedSync на другое устройство (шаг 4.6): внешний диск или сетевая папка клиники.
# Запускается заданием «MedSync offsite copy» каждый час (ставит install.ps1 с -OffsiteDir) или вручную, от имени администратора:
#   powershell -ExecutionPolicy Bypass -File C:\MedSync\current\deploy\windows\offsite-copy.ps1
# Куда копировать — OFFSITE_DIR в C:\MedSync\config\medsync.env (или -Destination). Копии зашифрованы ключом DATA_KEYS;
# ключ на это устройство НЕ кладётся. Каждая скопированная копия сверяется по SHA-256. Старше -KeepDays дней — удаляются
# (только файлы medsync-backup-*.json, больше ничего в папке не трогается).
param(
  [string]$Root = "C:\MedSync",
  [string]$Destination = "",
  [int]$KeepDays = 90
)
$ErrorActionPreference = "Stop"
$log = Join-Path $Root "logs\offsite.log"
function Write-Log([string]$text) { $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $text"; Write-Host $line; Add-Content -Path $log -Value $line -Encoding UTF8 }
function Get-Setting([string]$name) {
  $f = Join-Path $Root "config\medsync.env"
  if (-not (Test-Path $f)) { return "" }
  $m = Get-Content $f -Encoding UTF8 | Where-Object { $_ -match "^\s*$name\s*=\s*(.+?)\s*$" } | Select-Object -First 1
  if ($m -and $m -match "^\s*$name\s*=\s*(.+?)\s*$") { return $Matches[1] } else { return "" }
}

if (-not $Destination) { $Destination = Get-Setting "OFFSITE_DIR" }
$source = Get-Setting "BACKUP_DIR"
if (-not $source) { $source = Join-Path $Root "backups" }
if (-not $Destination) { Write-Log "ОШИБКА: не задан OFFSITE_DIR (куда копировать)"; exit 1 }
if ([IO.Path]::GetFullPath($Destination).StartsWith([IO.Path]::GetFullPath($Root), [StringComparison]::OrdinalIgnoreCase)) { Write-Log "ОШИБКА: $Destination внутри $Root — это не другое устройство"; exit 1 }
if ((Split-Path -Qualifier ([IO.Path]::GetFullPath($Destination)) -ErrorAction SilentlyContinue) -eq (Split-Path -Qualifier ([IO.Path]::GetFullPath($source)) -ErrorAction SilentlyContinue)) {
  Write-Log "ВНИМАНИЕ: $Destination на том же диске, что и копии ($source). При отказе диска пропадут обе. Нужен внешний диск или сетевая папка."
}
if (-not (Test-Path $Destination)) {
  try { New-Item -ItemType Directory -Force -Path $Destination | Out-Null } catch { Write-Log "ОШИБКА: место недоступно: $Destination ($($_.Exception.Message))"; exit 1 }
}

$pattern = '^medsync-backup-\d{8}-\d{6}Z?\.json$'
$copied = 0; $failed = 0
foreach ($f in Get-ChildItem -Path $source -File | Where-Object { $_.Name -match $pattern }) {
  $dst = Join-Path $Destination $f.Name
  if (Test-Path $dst) { continue } # копии не меняются после записи: одинаковое имя — та же копия
  try {
    Copy-Item -Path $f.FullName -Destination "$dst.part" -Force
    if ((Get-FileHash "$dst.part" -Algorithm SHA256).Hash -ne (Get-FileHash $f.FullName -Algorithm SHA256).Hash) { throw "контрольная сумма не совпала" }
    Move-Item -Path "$dst.part" -Destination $dst -Force
    $copied++
  } catch {
    $failed++
    Remove-Item "$dst.part" -Force -ErrorAction SilentlyContinue
    Write-Log "ОШИБКА: $($f.Name) не скопирован: $($_.Exception.Message)"
  }
}
$removed = 0
$limit = (Get-Date).AddDays(-$KeepDays)
$kept = @(Get-ChildItem -Path $Destination -File | Where-Object { $_.Name -match $pattern } | Sort-Object LastWriteTime -Descending)
# Самые новые 7 копий остаются всегда, даже если старые (например, сервер долго не работал).
foreach ($f in $kept | Select-Object -Skip 7 | Where-Object { $_.LastWriteTime -lt $limit }) { Remove-Item $f.FullName -Force; $removed++ }
Write-Log "Скопировано $copied, ошибок $failed, удалено старше $KeepDays дн.: $removed. Всего на втором устройстве: $($kept.Count - $removed). Куда: $Destination"
exit ($(if ($failed) { 1 } else { 0 }))
