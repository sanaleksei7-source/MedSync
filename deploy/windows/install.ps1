# Установка MedSync на компьютер-сервер клиники (Windows 10/11, шаг 4.2). Запускать от имени администратора:
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Zip D:\medsync-0.1.0-20261130-abcd1234.zip -ServerIp 192.168.1.10
# Параметры: -Root (по умолчанию C:\MedSync), -Port (443), -Name (имя в сети, например medsync.local),
#            -AdminUsername (первый администратор, по умолчанию admin1), -AdminName,
#            -OffsiteDir (второе устройство для копий: внешний диск E:\MedSync-backups или сетевая папка \nas\medsync),
#            -RestoreFrom <копия .json> (восстановление на новом компьютере: ключ DATA_KEYS из сейфа вместо нового,
#             данные и пользователи из копии, новый администратор не создаётся; -DataKeysFile — ключ из файла вместо вопроса),
#            -NoService (без службы и без прав администратора — только для проверки).
param(
  [Parameter(Mandatory = $true)][string]$Zip,
  [Parameter(Mandatory = $true)][string]$ServerIp,
  [string]$Root = "C:\MedSync",
  [int]$Port = 443,
  [string]$Name = "",
  [string]$AdminUsername = "admin1",
  [string]$AdminName = "Администратор",
  [string]$ListenHost = "0.0.0.0",
  [string]$OffsiteDir = "",
  [string]$RestoreFrom = "",
  [string]$DataKeysFile = "",
  [switch]$NoService
)
. (Join-Path $PSScriptRoot "common.ps1")

if (-not $NoService -and -not (Test-Admin)) { Fail "Запустите PowerShell от имени администратора." }
if ($Root -match "OneDrive") { Fail "Не ставьте MedSync в папку OneDrive: синхронизация блокирует файлы базы." }
if (Test-Path (Join-Path $Root "state.json")) { Fail "MedSync уже установлен в $Root. Для новой версии используйте update.ps1." }
$node = Get-NodeExe
$origin = if ($Port -eq 443) { "https://$ServerIp" } else { "https://${ServerIp}:$Port" }

Write-Step "Папки в $Root"
foreach ($d in "releases", "config", "data", "certs", "ca", "backups", "logs") { New-Item -ItemType Directory -Force (Join-Path $Root $d) | Out-Null }

Write-Step "Распаковка пакета"
$release = Expand-Release $Root $Zip
Build-Release $Root $release
Set-Current $Root $release

Write-Step "Сертификаты для https в сети клиники"
Push-Location (Join-Path $Root "current")
$certArgs = @("node_modules\tsx\dist\cli.mjs", "scripts\clinic-certs.ts", "--ip", $ServerIp, "--dir", (Join-Path $Root "ca"))
if ($Name) { $certArgs += @("--name", $Name) }
& $node @certArgs
if ($LASTEXITCODE -ne 0) { Pop-Location; Fail "Сертификаты не созданы" }
Pop-Location
foreach ($f in "server.crt", "server.key", "rootCA.crt") { Copy-Item (Join-Path $Root "ca\$f") (Join-Path $Root "certs\$f") -Force }

Write-Step "Настройки ($Root\config\medsync.env)"
if ($RestoreFrom) {
  # Восстановление: нужен тот же ключ, которым зашифрована копия (из сейфа или менеджера паролей).
  if (-not (Test-Path $RestoreFrom)) { Fail "Нет файла копии $RestoreFrom" }
  if ($DataKeysFile) { $dataKeys = (Get-Content $DataKeysFile -Raw).Trim() }
  else {
    $sec = Read-Host "Вставьте DATA_KEYS из сейфа (весь текст после «DATA_KEYS=»)" -AsSecureString
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { $dataKeys = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
  }
  if ($dataKeys -notmatch '^[A-Za-z0-9_-]{1,32}:[A-Za-z0-9+/=]{40,}(,[A-Za-z0-9_-]{1,32}:[A-Za-z0-9+/=]{40,})*$') { Fail "Это не похоже на DATA_KEYS (ожидается id:base64)" }
} else {
  $dataKeys = "k1:" + (& $node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))")
}
$signKey = & $node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))"
$envText = @"
# Настройки MedSync. Создано install.ps1 $(Get-Date -Format "yyyy-MM-dd"). Доступ только у администраторов и службы.
NODE_ENV=production
# КЛЮЧ ШИФРОВАНИЯ ДАННЫХ. Сохраните копию отдельно от резервных копий (сейф, менеджер паролей). Без него данные не прочитать.
DATA_KEYS=$dataKeys
DB_DIR=$Root\data\db
LISTEN_HOST=$ListenHost
LISTEN_PORT=$Port
PUBLIC_ORIGIN=$origin
TLS_CERT_FILE=$Root\certs\server.crt
TLS_KEY_FILE=$Root\certs\server.key
STATIC_DIR=$Root\current\dist
SIGNING_DEMO_KEY=$signKey
AUDIT_RETENTION_YEARS=5
# Резервные копии по расписанию (шифрованные, с проверкой восстановления; docs/DB_OPERATIONS.md, раздел 5):
BACKUP_DIR=$Root\backups
BACKUP_EVERY_MINUTES=60
BACKUP_KEEP=48
# Аккуратная остановка сервера скриптами (Stop-MedSync в common.ps1): файл-запрос остановки.
STOP_FILE=$Root\data\stop.request
# Второе устройство для копий (внешний диск или сетевая папка; копирует задание «MedSync offsite copy» каждый час):
$(if ($OffsiteDir) { "OFFSITE_DIR=$OffsiteDir" } else { "# OFFSITE_DIR=E:\MedSync-backups" })

# Реквизиты клиники для шапки печатных документов:
# CLINIC_NAME=ЦСМ № 1 г. Бишкек
# CLINIC_ADDRESS=г. Бишкек, ул. ..., 1
# CLINIC_PHONE=+996 312 ...

# Распознавание речи (решение 4.1: Deepgram). Реальные пациенты — только после письменного разрешения юриста.
# ASR_ENGINE=deepgram
# DEEPGRAM_API_KEY=
# DEEPGRAM_ACK_CLOUD=1
# DEEPGRAM_ALLOW_PRODUCTION=1
# DEEPGRAM_REGION=eu

# Составление документа (Anthropic):
# ANTHROPIC_API_KEY=

# Тревоги (хотя бы одно; см. docs/DEPLOY.md):
# ALERT_WEBHOOK_URL=
# ALERT_TELEGRAM_BOT_TOKEN=
# ALERT_TELEGRAM_CHAT_ID=
"@
[IO.File]::WriteAllText((Join-Path $Root "config\medsync.env"), $envText, (New-Object Text.UTF8Encoding($false)))
Write-Launcher $Root $node

$state = [pscustomobject]@{ current = $release; previous = $null; port = $Port; ip = $ServerIp }
Save-State $Root $state

if (-not $NoService) {
  Write-Step "Учётная запись службы $ServiceUser и права на папки"
  $pw = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ }) + "!aA1"
  $secure = ConvertTo-SecureString $pw -AsPlainText -Force
  if (-not (Get-LocalUser -Name $ServiceUser -ErrorAction SilentlyContinue)) {
    New-LocalUser -Name $ServiceUser -Password $secure -PasswordNeverExpires -UserMayNotChangePassword -Description "MedSync service account" | Out-Null
  } else { Set-LocalUser -Name $ServiceUser -Password $secure }
  & icacls $Root /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "${ServiceUser}:(OI)(CI)RX" | Out-Null
  foreach ($d in "data", "logs", "backups") { & icacls (Join-Path $Root $d) /grant:r "${ServiceUser}:(OI)(CI)M" | Out-Null }
  & icacls (Join-Path $Root "ca") /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" | Out-Null

  Write-Step "Запуск при включении компьютера (Планировщик заданий: $TaskName)"
  $action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$Root\run-server.cmd`"" -WorkingDirectory $Root
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -User $ServiceUser -Password $pw -RunLevel Limited -Description "MedSync server" -Force | Out-Null

  Write-Step "Наблюдение: проверка сервера каждые 5 минут (задание $TaskName monitor)"
  $monAction = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$Root\run-monitor.cmd`"" -WorkingDirectory $Root
  $monTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
  $monSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName "$TaskName monitor" -Action $monAction -Trigger $monTrigger -Settings $monSettings -User $ServiceUser -Password $pw -RunLevel Limited -Description "MedSync health check every 5 minutes" -Force | Out-Null
  $pw = $null

  if ($OffsiteDir) {
    Write-Step "Копия на второе устройство каждый час (задание $TaskName offsite copy): $OffsiteDir"
    # От имени SYSTEM: так задание может писать и на внешний диск, и в сетевую папку (доступ выдаётся учётной записи компьютера).
    $offAction = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$Root\current\deploy\windows\offsite-copy.ps1`" -Root `"$Root`"" -WorkingDirectory $Root
    $offTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(10) -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Days 3650)
    $offSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName "$TaskName offsite copy" -Action $offAction -Trigger $offTrigger -Settings $offSettings -User "SYSTEM" -RunLevel Highest -Description "Copy MedSync backups to a second device" -Force | Out-Null
  } else {
    Write-Host "ВНИМАНИЕ: второе устройство для копий не задано (-OffsiteDir). Копии только на этом диске — настройте до пилота (инструкция, раздел 6.2)." -ForegroundColor Yellow
  }

  Write-Step "Брандмауэр: входящие на порт $Port только в частной и доменной сети"
  if (-not (Get-NetFirewallRule -DisplayName "MedSync HTTPS" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "MedSync HTTPS" -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Private, Domain | Out-Null
  }
}

Push-Location (Join-Path $Root "current")
if ($RestoreFrom) {
  Write-Step "Восстановление базы из копии $RestoreFrom (пользователи — из копии)"
  $restoreArgs = @("--env-file=$Root\config\medsync.env", "node_modules\tsx\dist\cli.mjs", "scripts\db.ts", "restore", $RestoreFrom)
  & $node @restoreArgs
  $stepOk = $LASTEXITCODE -eq 0
  Pop-Location
  if (-not $stepOk) { Fail "База не восстановлена (не тот ключ или повреждённая копия?). Папку $Root удалите и повторите." }
} else {
  Write-Step "Первый администратор ($AdminUsername)"
  $adminArgs = @("--env-file=$Root\config\medsync.env", "node_modules\tsx\dist\cli.mjs", "scripts\create-admin.ts", "--username", $AdminUsername, "--name", $AdminName)
  & $node @adminArgs
  $stepOk = $LASTEXITCODE -eq 0
  Pop-Location
  if (-not $stepOk) { Fail "Администратор не создан" }
}

Write-Step "Запуск и проверка"
Start-MedSync $Root -NoService:$NoService
if (-not (Test-Health $Root $node $state)) { Fail "Сервер не отвечает. Смотрите $Root\logs\medsync.log" }

Write-Host ""
Write-Host "Установлено и работает: $release, адрес $origin" -ForegroundColor Green
Write-Host "Дальше (инструкция, разделы 4–5):"
Write-Host "  1. Сохраните DATA_KEYS из $Root\config\medsync.env в сейф или менеджер паролей — отдельно от резервных копий."
if ($RestoreFrom) { Write-Host "  2. Учётные записи восстановлены из копии: входите прежними паролями и кодами." }
else { Write-Host "  2. Передайте администратору одноразовый пароль и секрет, напечатанные выше (лично, не пересылая)." }
Write-Host "  3. Установите $Root\certs\rootCA.crt на ноутбуки врачей и откройте $origin"
Write-Host "  4. Ключи Deepgram и Anthropic — в $Root\config\medsync.env, затем перезапуск: stop.ps1 и start.ps1"
