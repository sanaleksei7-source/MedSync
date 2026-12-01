# Озвучивает реплики встроенными голосами Windows (офлайн, ничего не уходит в сеть).
# Вход: JSON-файл [{ "voice": "Pavel" | "Irina", "text": "...", "out": "C:\...\001.wav" }, ...]
# Используется scripts/diarize-dialogues.ts (шаг 2.6). Только вымышленный текст.
param([Parameter(Mandatory = $true)][string]$Jobs)

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Wait-Op($op, [Type]$type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}
[Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime] | Out-Null

$synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
$voices = @{}
foreach ($v in [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices) {
  if ($v.Language -eq 'ru-RU') { $voices[($v.DisplayName -split ' ')[1]] = $v }
}
foreach ($name in 'Pavel', 'Irina') { if (-not $voices.ContainsKey($name)) { throw "Нет голоса Windows: $name (ru-RU)" } }

$list = Get-Content -Raw -Encoding UTF8 $Jobs | ConvertFrom-Json
foreach ($job in $list) {
  $synth.Voice = $voices[$job.voice]
  $stream = Wait-Op ($synth.SynthesizeTextToStreamAsync($job.text)) ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
  $src = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
  $dst = [System.IO.File]::Create($job.out)
  $src.CopyTo($dst)
  $dst.Close(); $src.Close()
}
Write-Output "OK $($list.Count)"
