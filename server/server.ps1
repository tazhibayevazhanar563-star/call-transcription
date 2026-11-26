# Локальный сервер сервиса расшифровки звонков.
# - отдаёт веб-приложение из папки public (распознавание идёт в браузере);
# - принимает текст расшифровки на /api/analyze и отправляет его в Claude
#   (роли, правка ошибок, резюме). Аудио на сервер не передаётся.
# Работает на встроенном Windows PowerShell 5.1, без установки программ.

param(
    [int]$Port = 0,
    [switch]$NoBrowser,
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Root   = Split-Path -Parent $PSScriptRoot
$Public = Join-Path $Root 'public'
$ConfigPath = Join-Path $Root 'config.json'

# ---------- настройки ----------
$cfg = [ordered]@{ port = 8080; apiKey = ''; model = 'claude-opus-5-5'; effort = 'medium' }
if (Test-Path $ConfigPath) {
    $j = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($p in $j.PSObject.Properties) { if ($null -ne $p.Value -and "$($p.Value)" -ne '') { $cfg[$p.Name] = $p.Value } }
}
if (-not $cfg.apiKey -and $env:ANTHROPIC_API_KEY) { $cfg.apiKey = $env:ANTHROPIC_API_KEY }
if ($Port -gt 0) { $cfg.port = $Port }
$AiEnabled = [bool]$cfg.apiKey

# ReadAllText, а не Get-Content: Get-Content добавляет к строке служебные свойства,
# и ConvertTo-Json пытается их сериализовать (зависание).
$SystemPrompt = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'prompt.txt'), [Text.Encoding]::UTF8)

$Mime = @{
    '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'; '.mjs' = 'text/javascript; charset=utf-8'
    '.css' = 'text/css; charset=utf-8'; '.json' = 'application/json; charset=utf-8'; '.txt' = 'text/plain; charset=utf-8'
    '.wasm' = 'application/wasm'; '.svg' = 'image/svg+xml'; '.png' = 'image/png'; '.ico' = 'image/x-icon'
}

# ---------- схема ответа ИИ (structured outputs) ----------
$SumKeys = 'topic', 'reason', 'actions', 'result', 'next', 'mood', 'quality'
$sumProps = [ordered]@{}
foreach ($k in $SumKeys) { $sumProps[$k] = @{ type = 'string' } }
$Schema = [ordered]@{
    type = 'object'; additionalProperties = $false; required = @('lines', 'summary')
    properties = [ordered]@{
        lines = @{
            type = 'array'
            items = [ordered]@{
                type = 'object'; additionalProperties = $false; required = @('i', 'role', 'text')
                properties = [ordered]@{
                    i    = @{ type = 'integer' }
                    role = @{ type = 'string'; enum = @('op', 'cl') }
                    text = @{ type = 'string' }
                }
            }
        }
        summary = [ordered]@{ type = 'object'; additionalProperties = $false; required = $SumKeys; properties = $sumProps }
    }
}

function Send-Bytes($ctx, [int]$code, [string]$type, [byte[]]$bytes) {
    $res = $ctx.Response
    $res.StatusCode = $code
    $res.ContentType = $type
    # Изоляция страницы: позволяет распознаванию работать в несколько потоков.
    $res.Headers['Cross-Origin-Opener-Policy'] = 'same-origin'
    $res.Headers['Cross-Origin-Embedder-Policy'] = 'require-corp'
    $res.Headers['X-Content-Type-Options'] = 'nosniff'
    $res.Headers['Cache-Control'] = 'no-cache'
    $res.ContentLength64 = $bytes.Length
    $res.OutputStream.Write($bytes, 0, $bytes.Length)
    $res.OutputStream.Close()
}
function Send-Json($ctx, [int]$code, $obj) {
    $txt = if ($obj -is [string]) { $obj } else { $obj | ConvertTo-Json -Depth 20 -Compress }
    Send-Bytes $ctx $code 'application/json; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes($txt))
}

function Invoke-Claude([string]$userText) {
    $body = [ordered]@{
        model = $cfg.model
        max_tokens = 32000
        system = $SystemPrompt
        output_config = [ordered]@{ effort = $cfg.effort; format = [ordered]@{ type = 'json_schema'; schema = $Schema } }
        fallbacks = 'default'
        messages = @(@{ role = 'user'; content = $userText })
    } | ConvertTo-Json -Depth 30 -Compress

    $req = [Net.HttpWebRequest]::Create('https://api.anthropic.com/v1/messages')
    $req.Method = 'POST'
    $req.ContentType = 'application/json'
    $req.Timeout = 600000
    $req.ReadWriteTimeout = 600000
    $req.Headers.Add('x-api-key', $cfg.apiKey)
    $req.Headers.Add('anthropic-version', '2026-10-21')
    $req.Headers.Add('anthropic-beta', 'server-side-fallback-2026-07-01')
    $bytes = [Text.Encoding]::UTF8.GetBytes($body)
    $req.ContentLength = $bytes.Length
    $s = $req.GetRequestStream(); $s.Write($bytes, 0, $bytes.Length); $s.Close()

    try { $resp = $req.GetResponse() }
    catch [Net.WebException] {
        $resp = $_.Exception.Response
        if (-not $resp) { throw "нет связи с api.anthropic.com: $($_.Exception.Message)" }
        $err = (New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)).ReadToEnd()
        $msg = try { ($err | ConvertFrom-Json).error.message } catch { $err }
        throw "API $([int]$resp.StatusCode): $msg"
    }
    $txt = (New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)).ReadToEnd()
    $resp.Close()
    $m = $txt | ConvertFrom-Json
    if ($m.stop_reason -eq 'refusal') { throw 'модель отказалась обрабатывать этот текст' }
    if ($m.stop_reason -eq 'max_tokens') { throw 'ответ не поместился — звонок слишком длинный' }
    $out = ($m.content | Where-Object { $_.type -eq 'text' } | ForEach-Object { $_.text }) -join ''
    if (-not $out) { throw 'пустой ответ модели' }
    return $out
}

function Handle-Analyze($ctx) {
    if (-not $AiEnabled) { Send-Json $ctx 503 @{ error = 'ИИ не настроен: укажите apiKey в config.json' }; return }
    $reader = New-Object IO.StreamReader($ctx.Request.InputStream, [Text.Encoding]::UTF8)
    $raw = $reader.ReadToEnd()
    if ($raw.Length -gt 2000000) { Send-Json $ctx 413 @{ error = 'слишком большой текст' }; return }
    $in = $raw | ConvertFrom-Json
    $lines = @($in.lines | ForEach-Object {
        $o = [ordered]@{ i = [int]$_.i; t = [string]$_.t }
        if ($_.channel) { $o.channel = [string]$_.channel }
        $o.text = [string]$_.text
        $o
    })
    if ($lines.Count -eq 0) { Send-Json $ctx 400 @{ error = 'нет реплик' }; return }

    $mode = if ($in.stereo) {
        'Запись стерео: channel A и channel B — разные собеседники (каждый канал — один человек). Определи по смыслу, какой канал оператор, а какой клиент.'
    } else {
        'Запись моно: реплики не размечены по собеседникам. Определи по смыслу роль каждой реплики.'
    }
    $user = "$mode`n`n<transcript>`n$(ConvertTo-Json -InputObject $lines -Depth 5 -Compress)`n</transcript>"
    $out = Invoke-Claude $user
    Send-Json $ctx 200 $out
}

function Handle-Static($ctx) {
    $path = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath)
    if ($path -eq '/') { $path = '/index.html' }
    $full = [IO.Path]::GetFullPath((Join-Path $Public $path.TrimStart('/')))
    if (-not $full.StartsWith($Public + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path $full -PathType Leaf)) {
        Send-Bytes $ctx 404 'text/plain; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes('Не найдено'))
        return
    }
    $type = $Mime[[IO.Path]::GetExtension($full).ToLower()]
    if (-not $type) { $type = 'application/octet-stream' }
    Send-Bytes $ctx 200 $type ([IO.File]::ReadAllBytes($full))
}

# ---------- проверка ключа и связи с ИИ: server.ps1 -SelfTest ----------
if ($SelfTest) {
    if (-not $AiEnabled) { Write-Host 'apiKey не задан.' -ForegroundColor Yellow; exit 1 }
    $sample = @(
        [ordered]@{ i = 0; t = '00:00'; text = 'Здравствуйте, контакт-центр, меня зовут Анна. Чем могу помочь?' },
        [ordered]@{ i = 1; t = '00:04'; text = 'Добрый день, у меня не проходит оплата картой в приложении.' }
    )
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        $out = Invoke-Claude "Запись моно.`n`n<transcript>`n$(ConvertTo-Json -InputObject $sample -Compress)`n</transcript>"
        Write-Host "OK за $([int]$sw.Elapsed.TotalSeconds) с:" -ForegroundColor Green
        Write-Host $out
        exit 0
    } catch {
        Write-Host "Ошибка за $([int]$sw.Elapsed.TotalSeconds) с: $($_.Exception.Message)" -ForegroundColor Red
        exit 1
    }
}

# ---------- запуск ----------
$prefix = "http://localhost:$($cfg.port)/"
$listener = New-Object Net.HttpListener
$listener.Prefixes.Add($prefix)
try { $listener.Start() }
catch { Write-Host "Не удалось занять порт $($cfg.port). Укажите другой порт в config.json." -ForegroundColor Red; exit 1 }

Write-Host ''
Write-Host "  Расшифровка звонков: $prefix" -ForegroundColor Green
if ($AiEnabled) { Write-Host "  ИИ: включён ($($cfg.model))" } else { Write-Host '  ИИ: выключен — укажите apiKey в config.json (см. README)' -ForegroundColor Yellow }
Write-Host '  Остановить: Ctrl+C или закрыть это окно'
Write-Host ''
if (-not $NoBrowser) { Start-Process $prefix }

try {
    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        $path = $ctx.Request.Url.AbsolutePath
        try {
            if ($path -eq '/api/status') {
                Send-Json $ctx 200 @{ enabled = $AiEnabled; model = $cfg.model }
            } elseif ($path -eq '/api/analyze' -and $ctx.Request.HttpMethod -eq 'POST') {
                Write-Host "$(Get-Date -Format HH:mm:ss) ИИ-обработка звонка…"
                Handle-Analyze $ctx
            } elseif ($ctx.Request.HttpMethod -eq 'GET') {
                Handle-Static $ctx
            } else {
                Send-Json $ctx 405 @{ error = 'метод не поддерживается' }
            }
        } catch {
            $msg = "$($_.Exception.Message)"
            Write-Host "$(Get-Date -Format HH:mm:ss) Ошибка: $msg" -ForegroundColor Red
            try { Send-Json $ctx 500 @{ error = $msg } } catch {}
        }
    }
} finally {
    $listener.Stop()
}
