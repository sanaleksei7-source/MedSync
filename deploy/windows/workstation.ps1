# Правила рабочего места врача (шаг 4.3, docs/WORKSTATION_RULES.md).
#
# Проверка (ничего не меняет, права администратора не нужны):
#   powershell -ExecutionPolicy Bypass -File workstation.ps1 -Mode Check -ServerOrigin https://192.168.1.10
# Применение настроек Chrome/Edge и блокировки экрана (от имени администратора, на ноутбуке врача):
#   powershell -ExecutionPolicy Bypass -File workstation.ps1 -Mode Apply -ServerOrigin https://192.168.1.10 -RootCa D:\rootCA.crt [-MicOnlyForMedSync]
#
# Настройки пишутся в ветки политик (HKLM\SOFTWARE\Policies\...) — так же, как их задаёт групповая политика домена.
# В домене лучше задать то же самое через групповую политику; этот скрипт — для ноутбуков вне домена.
param(
  [ValidateSet("Check", "Apply")][string]$Mode = "Check",
  [string]$ServerOrigin = "",
  [string]$RootCa = "",
  [switch]$MicOnlyForMedSync,
  [int]$LockAfterSeconds = 300
)
$ErrorActionPreference = "Stop"
$MinBrowserMajor = 111

# Одна таблица на всё: что задаём и что проверяем. Имена политик одинаковы для Chrome и Edge.
$BrowserPolicies = [ordered]@{
  PasswordManagerEnabled    = 0  # браузер не предлагает сохранить пароль (ни для MedSync, ни для других сайтов)
  BrowserSignin             = 0  # нельзя войти в браузер своим аккаунтом Google/Microsoft
  SyncDisabled              = 1  # ничего из браузера не уходит в облако
  AutofillAddressEnabled    = 0
  AutofillCreditCardEnabled = 0
}
$Browsers = @(
  @{ Name = "Google Chrome"; Key = "HKLM:\SOFTWARE\Policies\Google\Chrome"; Exe = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe") },
  @{ Name = "Microsoft Edge"; Key = "HKLM:\SOFTWARE\Policies\Microsoft\Edge"; Exe = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") }
)
$LockKey = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"

$results = New-Object System.Collections.ArrayList
function Add-Result([string]$name, [string]$state, [string]$note = "") { [void]$results.Add([pscustomobject]@{ Проверка = $name; Итог = $state; Подробности = $note }) }
function Get-Reg([string]$key, [string]$name) { try { return (Get-ItemProperty -Path $key -Name $name -ErrorAction Stop).$name } catch { return $null } }

function Test-Admin {
  $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($ServerOrigin -and $ServerOrigin -notmatch '^https://[A-Za-z0-9.\-]+(:\d+)?$') { Write-Host "ServerOrigin должен быть вида https://192.168.1.10 или https://192.168.1.10:8443" -ForegroundColor Red; exit 2 }

if ($Mode -eq "Apply") {
  if (-not (Test-Admin)) { Write-Host "Запустите PowerShell от имени администратора." -ForegroundColor Red; exit 1 }
  foreach ($b in $Browsers) {
    New-Item -Path $b.Key -Force | Out-Null
    foreach ($p in $BrowserPolicies.GetEnumerator()) { New-ItemProperty -Path $b.Key -Name $p.Key -Value $p.Value -PropertyType DWord -Force | Out-Null }
    # Расширения запрещены все; ИТ клиники может добавить разрешённые в ExtensionInstallAllowlist.
    New-Item -Path "$($b.Key)\ExtensionInstallBlocklist" -Force | Out-Null
    New-ItemProperty -Path "$($b.Key)\ExtensionInstallBlocklist" -Name "1" -Value "*" -PropertyType String -Force | Out-Null
    if ($MicOnlyForMedSync) {
      if (-not $ServerOrigin) { Write-Host "Для -MicOnlyForMedSync укажите -ServerOrigin" -ForegroundColor Red; exit 2 }
      New-ItemProperty -Path $b.Key -Name "AudioCaptureAllowed" -Value 0 -PropertyType DWord -Force | Out-Null
      New-Item -Path "$($b.Key)\AudioCaptureAllowedUrls" -Force | Out-Null
      New-ItemProperty -Path "$($b.Key)\AudioCaptureAllowedUrls" -Name "1" -Value $ServerOrigin -PropertyType String -Force | Out-Null
    }
    Write-Host "Настройки $($b.Name) записаны."
  }
  New-Item -Path $LockKey -Force | Out-Null
  New-ItemProperty -Path $LockKey -Name "InactivityTimeoutSecs" -Value $LockAfterSeconds -PropertyType DWord -Force | Out-Null
  Write-Host "Блокировка экрана после $LockAfterSeconds с бездействия (вступит в силу после перезагрузки)."
  if ($RootCa) {
    & certutil -addstore -f Root $RootCa | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Host "Корневой сертификат не установлен" -ForegroundColor Red; exit 1 }
    Write-Host "Корневой сертификат клиники установлен."
  }
  Write-Host "Готово. Перезапустите браузеры и перезагрузите компьютер, затем запустите проверку (-Mode Check)." -ForegroundColor Green
  exit 0
}

# ---- Проверка: только чтение ----
$os = Get-CimInstance Win32_OperatingSystem
$isHome = $os.Caption -match "Home|Домашн"
Add-Result "Windows (Pro или Enterprise, поддерживаемая сборка)" ($(if ([int]$os.BuildNumber -ge 19045 -and -not $isHome) { "ok" } else { "ПЛОХО" })) "$($os.Caption), сборка $($os.BuildNumber)$(if ($isHome) { ' — в Домашней нет групповых политик и BitLocker-управления; для работы нужна Pro' })"

$hot = Get-HotFix -ErrorAction SilentlyContinue | Where-Object { $_.InstalledOn } | Sort-Object InstalledOn -Descending | Select-Object -First 1
if ($hot) { $age = [int]((Get-Date) - $hot.InstalledOn).TotalDays; Add-Result "Обновления Windows" ($(if ($age -le 45) { "ok" } else { "ПЛОХО" })) "последнее обновление $age дн. назад" }
else { Add-Result "Обновления Windows" "?" "не удалось узнать" }

try {
  $mp = Get-MpComputerStatus -ErrorAction Stop
  Add-Result "Антивирус (Defender)" ($(if ($mp.RealTimeProtectionEnabled) { "ok" } else { "ПЛОХО" })) "защита в реальном времени: $($mp.RealTimeProtectionEnabled)"
} catch { Add-Result "Антивирус (Defender)" "?" "не удалось узнать (другой антивирус?)" }

try {
  $bl = (New-Object -ComObject Shell.Application).NameSpace("C:").Self.ExtendedProperty("System.Volume.BitLockerProtection")
  $blText = switch ($bl) { 1 { "включено" } 3 { "включено" } 5 { "включено" } 2 { "выключено" } default { "неизвестно ($bl)" } }
  Add-Result "Шифрование диска C: (BitLocker)" ($(if ($bl -in 1, 3, 5) { "ok" } else { "ПЛОХО" })) $blText
} catch { Add-Result "Шифрование диска C: (BitLocker)" "?" "не удалось узнать" }

$lock = Get-Reg $LockKey "InactivityTimeoutSecs"
Add-Result "Блокировка экрана при бездействии" ($(if ($lock -and $lock -le 900) { "ok" } else { "ПЛОХО" })) ($(if ($lock) { "$lock с" } else { "не задана политикой" }))

$auto = Get-Reg "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" "AutoAdminLogon"
Add-Result "Нет автоматического входа в Windows" ($(if ($auto -ne "1") { "ok" } else { "ПЛОХО" })) ""

$admin = Test-Admin
Add-Result "Текущий пользователь без прав администратора" ($(if (-not $admin) { "ok" } else { "внимание" })) "$env:USERNAME$(if ($admin) { ' — администратор; врачам нужна обычная учётная запись' })"
$users = @(Get-LocalUser -ErrorAction SilentlyContinue | Where-Object { $_.Enabled })
Add-Result "Включённые локальные учётные записи" "смотреть" (($users | ForEach-Object { $_.Name }) -join ", ")

foreach ($b in $Browsers) {
  $exe = $b.Exe | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $exe) { Add-Result $b.Name "нет" "не установлен"; continue }
  $ver = (Get-Item $exe).VersionInfo.ProductVersion
  $major = [int]($ver.Split(".")[0])
  Add-Result "$($b.Name): версия" ($(if ($major -ge $MinBrowserMajor) { "ok" } else { "ПЛОХО" })) "$ver (нужна $MinBrowserMajor или новее)"
  $missing = @()
  foreach ($p in $BrowserPolicies.GetEnumerator()) { if ((Get-Reg $b.Key $p.Key) -ne $p.Value) { $missing += $p.Key } }
  if ((Get-Reg "$($b.Key)\ExtensionInstallBlocklist" "1") -ne "*") { $missing += "ExtensionInstallBlocklist" }
  Add-Result "$($b.Name): политики" ($(if ($missing.Count -eq 0) { "ok" } else { "ПЛОХО" })) ($(if ($missing.Count) { "не заданы: " + ($missing -join ", ") } else { "пароли не сохраняются, расширения запрещены, синхронизация выключена" }))
  if ($ServerOrigin) {
    $micAll = Get-Reg $b.Key "AudioCaptureAllowed"
    $micUrl = Get-Reg "$($b.Key)\AudioCaptureAllowedUrls" "1"
    Add-Result "$($b.Name): микрофон" "смотреть" ($(if ($micAll -eq 0 -and $micUrl -eq $ServerOrigin) { "только для $ServerOrigin" } elseif ($micAll -eq 0) { "запрещён всем, MedSync не разрешён — запись не будет работать!" } else { "разрешён по запросу для любых сайтов" }))
  }
}

$ca = @(Get-ChildItem Cert:\LocalMachine\Root -ErrorAction SilentlyContinue | Where-Object { $_.Subject -eq "CN=MedSync clinic CA" })
Add-Result "Корневой сертификат клиники" ($(if ($ca.Count -ge 1) { "ok" } else { "ПЛОХО" })) ($(if ($ca.Count) { "до " + $ca[0].NotAfter.ToString("yyyy-MM-dd") } else { "не установлен: MedSync откроется с предупреждением" }))

if ($ServerOrigin) {
  try {
    $r = Invoke-WebRequest -Uri "$ServerOrigin/api/me" -UseBasicParsing -TimeoutSec 5 -ErrorAction Stop
    Add-Result "Связь с сервером MedSync" "ПЛОХО" "неожиданный ответ $($r.StatusCode)"
  } catch {
    $code = $_.Exception.Response.StatusCode.value__
    if ($code -eq 401) { Add-Result "Связь с сервером MedSync" "ok" "$ServerOrigin отвечает по https с доверенным сертификатом" }
    else { Add-Result "Связь с сервером MedSync" "ПЛОХО" $_.Exception.Message }
  }
}

$results | Format-Table -AutoSize -Wrap | Out-String -Width 200 | Write-Host
$bad = @($results | Where-Object { $_.Итог -eq "ПЛОХО" }).Count
Write-Host ($(if ($bad) { "Не выполнено правил: $bad (см. docs/WORKSTATION_RULES.md)" } else { "Все проверяемые правила выполнены. Пункты «смотреть» проверьте глазами." }))
exit ($(if ($bad) { 1 } else { 0 }))
