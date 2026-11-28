@echo off
setlocal EnableExtensions
title Programming-Related Local Launcher
cd /d "%~dp0"

if not exist "%~dp0index.html" (
    echo [!] index.html not found in "%~dp0".
    echo [i] Run this launcher from the root of the Programming-Related web application.
    pause
    exit /b 1
)

set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS_EXE%" set "PS_EXE=powershell.exe"

set "GUID_DIR=%TEMP%\pr_launch_%RANDOM%_%RANDOM%"
mkdir "%GUID_DIR%" 2>nul
if not exist "%GUID_DIR%" (
    echo [!] Failed to create temporary directory.
    pause
    exit /b 1
)

set "HOST_PS1=%GUID_DIR%\launch_host.ps1"
> "%HOST_PS1%" (
    echo $ErrorActionPreference = 'Stop'
    echo $WebRoot = [System.IO.Path]::GetFullPath('%~dp0'.TrimEnd('\'^)^)
    echo $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
    echo $arch = $env:PROCESSOR_ARCHITECTURE
    echo if ($env:PROCESSOR_ARCHITEW6432^) { $arch = $env:PROCESSOR_ARCHITEW6432 }
    echo Write-Host "[*] OS: $($os.Caption^) (Build $($os.BuildNumber^), $arch^)"
    echo $port = $null
    echo for ($p = 8000; $p -le 8010; $p++^) {
    echo     try {
    echo         $l = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $p^)
    echo         $l.Start(^); $l.Stop(^); $port = $p; break
    echo     } catch {}
    echo }
    echo if (-not $port^) { Write-Host "[!] All ports 8000-8010 are occupied." -ForegroundColor Red; exit 1 }
    echo $url = "http://127.0.0.1:$port/"
    echo $srvProc = $null
    echo try {
    echo     $py = Get-Command python -ErrorAction SilentlyContinue
    echo     $php = Get-Command php -ErrorAction SilentlyContinue
    echo     $node = Get-Command node -ErrorAction SilentlyContinue
    echo     if ($py^) {
    echo         Write-Host "[*] Starting Python HTTP server on $url"
    echo         $pyCode = "import http.server,os,sys;root=os.path.realpath(sys.argv[1]);port=int(sys.argv[2]);"`
    echo         $pyCode += "`nclass H(http.server.SimpleHTTPRequestHandler):`n def translate_path(self,p):`n  rel=p.split('?',1)[0].split('#',1)[0].lstrip('/')`n  full=os.path.realpath(os.path.join(root,rel))`n  return full if full==root or full.startswith(root+os.sep) else os.path.join(root,'__forbidden__')`n def list_directory(self,p): self.send_error(403); return None`nhttp.server.ThreadingHTTPServer(('127.0.0.1',port),H).serve_forever()"
    echo         $pyFile = Join-Path $PSScriptRoot 'srv.py'
    echo         Set-Content -LiteralPath $pyFile -Value $pyCode -Encoding UTF8
    echo         $srvProc = Start-Process -FilePath $py.Source -ArgumentList @($pyFile, $WebRoot, $port^) -PassThru -WindowStyle Hidden
    echo     } elseif ($php^) {
    echo         Write-Host "[*] Starting PHP built-in server on $url"
    echo         $srvProc = Start-Process -FilePath $php.Source -ArgumentList @('-S', "127.0.0.1:$port", '-t', $WebRoot^) -PassThru -WindowStyle Hidden
    echo     } elseif ($node^) {
    echo         Write-Host "[*] Starting Node.js HTTP server on $url"
    echo         $jsCode = "const http=require('http'),fs=require('fs'),path=require('path');const root=fs.realpathSync(process.argv[1]);const port=+process.argv[2];const mime={'.html':'text/html','.css':'text/css','.js':'application/javascript','.json':'application/json','.md':'text/markdown','.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon'};http.createServer((req,res)=>{if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405);return res.end();}const host=(req.headers.host||'').split(':')[0];if(host&&host!=='127.0.0.1'&&host!=='localhost'){res.writeHead(403);return res.end();}let u=decodeURIComponent((req.url||'/').split('?')[0]);if(u==='/')u='/index.html';const fp=path.resolve(root,'.'+u);try{const rp=fs.realpathSync(fp);if(rp!==root&&!rp.startsWith(root+path.sep)){res.writeHead(403);return res.end();}if(fs.statSync(rp).isDirectory()){res.writeHead(403);return res.end();}res.writeHead(200,{'Content-Type':mime[path.extname(rp).toLowerCase()]||'application/octet-stream'});if(req.method==='HEAD')return res.end();fs.createReadStream(rp).pipe(res);}catch(e){res.writeHead(404);res.end('Not Found');}}).listen(port,'127.0.0.1');"
    echo         $jsFile = Join-Path $PSScriptRoot 'srv.js'
    echo         Set-Content -LiteralPath $jsFile -Value $jsCode -Encoding UTF8
    echo         $srvProc = Start-Process -FilePath $node.Source -ArgumentList @($jsFile, $WebRoot, $port^) -PassThru -WindowStyle Hidden
    echo     } else {
    echo         Write-Host "[*] No Python/PHP/Node found; starting hardened PowerShell HttpListener on $url"
    echo         $psSrv = Join-Path $PSScriptRoot 'srv_ps.ps1'
    echo         $psSrvCode = @'
    echo param([string]$Root, [int]$Port^)
    echo Add-Type -TypeDefinition 'using System;using System.Text;using System.Runtime.InteropServices;using Microsoft.Win32.SafeHandles;public static class PathCheck{[DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern uint GetFinalPathNameByHandleW(SafeFileHandle h,StringBuilder b,uint c,uint f);public static string FinalPath(SafeFileHandle h){var sb=new StringBuilder(1024);uint n=GetFinalPathNameByHandleW(h,sb,1024,0);if(n==0||n^>=1024)return null;string s=sb.ToString();if(s.StartsWith("\\\\?\\UNC\\"))return "\\\\"+s.Substring(8);if(s.StartsWith("\\\\?\\"))return s.Substring(4);return s;}}'
    echo $RootFull = [System.IO.Path]::GetFullPath($Root^).TrimEnd('\'^)
    echo $mime = @{ '.html'='text/html';'.css'='text/css';'.js'='application/javascript';'.json'='application/json';'.md'='text/markdown';'.png'='image/png';'.svg'='image/svg+xml';'.ico'='image/x-icon';'.txt'='text/plain' }
    echo $listener = New-Object System.Net.HttpListener
    echo $listener.Prefixes.Add("http://127.0.0.1:$Port/"^)
    echo $listener.Start(^)
    echo try {
    echo   while ($listener.IsListening^) {
    echo     $ctx = $listener.GetContext(^)
    echo     $req = $ctx.Request; $res = $ctx.Response
    echo     try {
    echo       if ($req.HttpMethod -ne 'GET' -and $req.HttpMethod -ne 'HEAD'^) { $res.StatusCode = 405; continue }
    echo       $h = ($req.Headers['Host'] -split ':'^)[0]
    echo       if ($h -and $h -ne '127.0.0.1' -and $h -ne 'localhost'^) { $res.StatusCode = 403; continue }
    echo       $raw = [Uri]::UnescapeDataString(($req.RawUrl -split '\?'^)[0]^)
    echo       if ($raw -match '(\.\.|\\|:)'^) { $res.StatusCode = 403; continue }
    echo       if ($raw -eq '/'^) { $raw = '/index.html' }
    echo       $rel = $raw.TrimStart('/'^).Replace('/','\'^)
    echo       $full = [System.IO.Path]::GetFullPath((Join-Path $RootFull $rel^)^)
    echo       if (-not ($full.Equals($RootFull, [StringComparison]::OrdinalIgnoreCase^) -or $full.StartsWith($RootFull + '\', [StringComparison]::OrdinalIgnoreCase^)^)^) { $res.StatusCode = 403; continue }
    echo       if (-not (Test-Path -LiteralPath $full -PathType Leaf^)^) { $res.StatusCode = 404; continue }
    echo       $cur = $RootFull; $rpHit = $false
    echo       foreach ($seg in ($rel -split '\\'^)^) {
    echo         if (-not $seg^) { continue }
    echo         $cur = Join-Path $cur $seg
    echo         $ci = Get-Item -LiteralPath $cur -Force -ErrorAction SilentlyContinue
    echo         if (-not $ci -or ($ci.Attributes -band [IO.FileAttributes]::ReparsePoint^)^) { $rpHit = $true; break }
    echo       }
    echo       if ($rpHit^) { $res.StatusCode = 403; continue }
    echo       $ext = [System.IO.Path]::GetExtension($full^).ToLowerInvariant(^)
    echo       $res.ContentType = if ($mime.ContainsKey($ext^)^) { $mime[$ext] } else { 'application/octet-stream' }
    echo       $fs = [System.IO.File]::Open($full, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read^)
    echo       try {
    echo         $fp = [PathCheck]::FinalPath($fs.SafeFileHandle^)
    echo         if (-not $fp -or -not ($fp.Equals($RootFull, [StringComparison]::OrdinalIgnoreCase^) -or $fp.StartsWith($RootFull + '\', [StringComparison]::OrdinalIgnoreCase^)^)^) { $res.StatusCode = 403; continue }
    echo         $res.ContentLength64 = $fs.Length
    echo         if ($req.HttpMethod -ne 'HEAD'^) { $fs.CopyTo($res.OutputStream^) }
    echo       } finally { $fs.Dispose(^) }
    echo     } catch { $res.StatusCode = 500 } finally { $res.Close(^) }
    echo   }
    echo } finally { $listener.Stop(^); $listener.Close(^) }
    echo '@
    echo         Set-Content -LiteralPath $psSrv -Value $psSrvCode -Encoding UTF8
    echo         $psBin = (Get-Process -Id $PID^).Path
    echo         $srvProc = Start-Process -FilePath $psBin -ArgumentList @('-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-File',$psSrv,$WebRoot,$port^) -PassThru -WindowStyle Hidden
    echo     }
    echo     $ready = $false
    echo     for ($i = 0; $i -lt 40; $i++^) {
    echo         if ($srvProc.HasExited^) { break }
    echo         try { $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 1; if ($r.StatusCode -eq 200^) { $ready = $true; break } } catch {}
    echo         Start-Sleep -Milliseconds 250
    echo     }
    echo     if (-not $ready^) { Write-Host "[!] Server failed to become ready on $url" -ForegroundColor Red; exit 1 }
    echo     Write-Host "[OK] Server PID $($srvProc.Id^) listening on $url" -ForegroundColor Green
    echo     Start-Process $url
    echo     Write-Host "[i] Press ENTER to stop the server and exit..."
    echo     [void](Read-Host^)
    echo } finally {
    echo     if ($srvProc -and -not $srvProc.HasExited^) {
    echo         Stop-Process -Id $srvProc.Id -Force -ErrorAction SilentlyContinue
    echo         Write-Host "[*] Stopped server PID $($srvProc.Id^)."
    echo     }
    echo }
)

"%PS_EXE%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%HOST_PS1%"
set "RC=%ERRORLEVEL%"
rmdir /s /q "%GUID_DIR%" 2>nul
exit /b %RC%
