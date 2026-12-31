# Nền tảng CI/CD chung (cicd.dmst.vn) chạy trên PC quản trị.
#
# Mã của trang chạy từ clone riêng WORK\cicd, luôn đặt về origin/main trước mỗi lần chạy server.ts (không chạy mã chưa push
# của bản checkout đang sửa). Bản xem trước (PREVIEW=1, mặc định) không tự cập nhật trong lúc chạy; mã mới được lấy ở lần
# khởi động lại kế tiếp (server thoát, đăng nhập lại Windows, hoặc Restart task). Bản chạy thật cập nhật không ngắt trang:
# giam-sat.ts giữ cổng 8090 và cloudflared, chạy bản server.ts mới song song rồi mới chuyển sang. Riêng khi sửa CHÍNH tệp
# start.ps1 này thì phải khởi động lại task mới có hiệu lực.
#
# Cài lần đầu (hoặc sửa Scheduled Task), từ bất kỳ bản checkout nào của dmst-cicd:
#   powershell -ExecutionPolicy Bypass -File platform\start.ps1 -Install
#   -> tạo Scheduled Task "dmst-cicd" chạy CHÍNH tệp này khi đăng nhập Windows, rồi khởi động ngay.
# Chạy thật (không giả lập):  ... -Install -Live   (WORK mặc định đổi sang D:\DMST\cicd-work, xem platform/lib.ts)
# Gỡ:  Unregister-ScheduledTask dmst-cicd -Confirm:$false
# Log: WORK\server.out.log, server.err.log (lần chạy hiện tại), server.log (các lần trước).
#
# Tunnel: luật cicd.dmst.vn -> http://127.0.0.1:8090 nằm trong tunnel stg-deploy-pc (cùng tunnel với prod-deploy-sangiaodich).
# Bản chạy thật tự giữ cloudflared (WORK\bin\cloudflared.exe, TUNNEL_TOKEN trong WORK\secrets.json); bản xem trước thì không.
param([switch]$Install, [switch]$Live)
$ErrorActionPreference = "Stop"
$Name = "dmst-cicd"
$Work = if ($Live) { "D:\DMST\cicd-work" } else { "D:\DMST\cicd-preview-work" }
$env:PREVIEW = if ($Live) { "0" } else { "1" }
$env:WORK_DIR = $Work
$env:CLOUDFLARED = Join-Path $Work "bin\cloudflared.exe"
# 8090 cổng công khai (giam-sat.ts); hai khe server.ts: 8091 + kubectl proxy 8088/8089, 8092 + kubectl proxy 8098/8099
$Ports = 8090, 8091, 8092, 8088, 8089, 8098, 8099
$Tool = Join-Path $Work "cicd"
$Branch = "main"
$RepoUrl = "git@github-tt47:vantt47/dmst-cicd.git"
$AppDir = Join-Path $Tool "platform"
$log = Join-Path $Work "server.log"
function Log($m) { Add-Content -Encoding utf8 $log "$(Get-Date -Format s) --- $m" }

# Đặt clone cicd về origin/main. Lỗi mạng: giữ mã đang có (nếu có) và chạy tiếp.
function Update-Tool {
  if (-not (Test-Path (Join-Path $Tool ".git"))) {
    git -c core.autocrlf=false clone -q --branch $Branch $RepoUrl $Tool
    if ($LASTEXITCODE) { throw "git clone $RepoUrl lỗi" }
    git -C $Tool config core.autocrlf false
  }
  git -C $Tool fetch -q --prune origin
  if ($LASTEXITCODE) { Log "git fetch lỗi, dùng mã đang có trong $Tool" }
  git -C $Tool checkout -q --force --detach "origin/$Branch"
  if ($LASTEXITCODE) { Log "git checkout origin/$Branch trong $Tool lỗi, dùng mã đang có" }
  Log "mã trang: $(git -C $Tool log -1 --format='%h %s' -- platform)"
}

# Dừng tiến trình còn sót của lần chạy trước (giám sát, bun server, kubectl proxy theo cổng; cloudflared trong WORK)
function Stop-Leftovers {
  Get-NetTCPConnection -LocalPort $Ports -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  Get-Process cloudflared -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Work\*" } | Stop-Process -Force -ErrorAction SilentlyContinue
}

if ($Install) {
  New-Item -ItemType Directory -Force $Work | Out-Null
  Update-Tool
  $mode = if ($Live) { " -Live" } else { "" }
  $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`"$mode"
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Settings $settings -Description "Nền tảng CI/CD chung (cicd.dmst.vn, cổng 8090), mã chạy từ $AppDir (origin/main của dmst-cicd)" -Force | Out-Null
  Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
  Stop-Leftovers
  Start-ScheduledTask -TaskName $Name
  Write-Host "Đã cài và khởi động task $Name (mã: $AppDir). Log: $log"
  exit 0
}

# Chạy (do Scheduled Task gọi): lấy mã mới, giữ sống giam-sat.ts, ghi log, chạy lại khi thoát.
$env:GITHUB_CLASSIC_TOKEN = [Environment]::GetEnvironmentVariable("GITHUB_CLASSIC_TOKEN", "User")
$bun = (Get-Command bun -ErrorAction SilentlyContinue).Source
if (-not $bun) { $bun = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\Oven-sh.Bun*\bun-windows-x64\bun.exe" | Select-Object -First 1 -ExpandProperty FullName }
New-Item -ItemType Directory -Force $Work | Out-Null
while ($true) {
  if ((Test-Path $log) -and (Get-Item $log).Length -gt 20MB) { Move-Item -Force $log "$log.1" }
  try { Update-Tool } catch { Log "cập nhật mã lỗi: $($_.Exception.Message)" }
  Stop-Leftovers
  Log "khởi động $Name (PREVIEW=$env:PREVIEW)"
  $p = Start-Process -FilePath $bun -ArgumentList "giam-sat.ts" -WorkingDirectory $AppDir -NoNewWindow -PassThru `
    -RedirectStandardOutput "$Work\server.out.log" -RedirectStandardError "$Work\server.err.log"
  $p.WaitForExit()
  foreach ($f in "$Work\server.out.log", "$Work\server.err.log") { if (Test-Path $f) { Get-Content -Encoding utf8 $f | Add-Content -Encoding utf8 $log } }
  Log "$Name thoát mã $($p.ExitCode), chạy lại sau 5 giây"
  Start-Sleep -Seconds 5
}
