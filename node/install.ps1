# Waffles: install it on this Windows computer.
#   irm https://waffles.to/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://waffles.to/install.ps1))) -DryRun
#
# Installs the same app as Waffles-setup.exe: puts it and the `waffles` command in
# %USERPROFILE%\.waffles\bin (and on your PATH), starts it, now and at every login
# (a "Waffles" entry in Task Manager > Startup apps; no administrator needed), adds
# it to the Start menu and to Settings > Apps, and to Claude Code if that is here.
# Then it opens the Waffles window, where you sign in. Over SSH, or without the app,
# you sign in from the terminal instead. Running this again updates it in place.
#
# WhatsApp on Windows is read from WhatsApp for Windows' own files. It keeps
# message text encrypted there, so connecting it restarts WhatsApp once to
# read the key. Waffles never links a device and never sends to WhatsApp.
#
#   -DryRun      say what it would do, change nothing      (WAFFLES_DRY_RUN=1)
#   -NoService   don't start it now or at login             (WAFFLES_NO_SERVICE=1)
#   -NoLogin     don't sign in now                          (WAFFLES_NO_LOGIN=1)
#   -NoClaude    don't add Waffles to Claude Code           (WAFFLES_NO_CLAUDE=1)
#   -NoOpen      don't open your chats at the end           (WAFFLES_NO_OPEN=1)
#   -Uninstall   stop it and remove the program; keeps your keys and messages
#
# With `irm … | iex` there are no switches: set the environment variables
# instead ($env:WAFFLES_DRY_RUN = 1). WAFFLES_SERVER (default https://waffles.to),
# WAFFLES_HOME (default %USERPROFILE%\.waffles).
#
# Works in Windows PowerShell 5.1 (built in) and PowerShell 7.
param(
  [switch]$DryRun,
  [switch]$NoService,
  [switch]$NoLogin,
  [switch]$NoClaude,
  [switch]$NoOpen,
  [switch]$Uninstall
)

function Install-Waffles {
  param([bool]$Dry, [bool]$NoService, [bool]$NoLogin, [bool]$NoClaude, [bool]$NoOpen, [bool]$Uninstall)
  # Not 'Stop': Windows PowerShell 5.1 turns anything a program writes to stderr
  # into a terminating error then. The steps that must succeed say so themselves.
  $ErrorActionPreference = 'Continue'
  $ProgressPreference = 'SilentlyContinue' # Invoke-WebRequest is many times slower with its progress bar

  $Base = if ($env:WAFFLES_SERVER) { $env:WAFFLES_SERVER.TrimEnd('/') } else { 'https://waffles.to' }
  $Dir = if ($env:WAFFLES_HOME) { $env:WAFFLES_HOME.TrimEnd('\', '/') } else { Join-Path $env:USERPROFILE '.waffles' }

  $Self = $MyInvocation.MyCommand.Definition # this function's own text, for uninstalling later without a download

  function Say([string]$s = '') { Write-Host $s }

  $Bin = Join-Path $Dir 'bin'
  $Exe = Join-Path $Bin 'waffles.exe'
  # The Start menu entry and the one in Settings > Apps, as Waffles-setup.exe writes them.
  # They belong to the usual install, so another WAFFLES_HOME leaves them alone.
  $Usual = -not $env:WAFFLES_HOME
  $Shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Waffles.lnk'
  $AppsEntry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Waffles'
  $ClaudeLine = "claude mcp add -s user waffles `"$Exe`" mcp"
  # Run a step, or in a dry run just say it.
  function Step([string]$what, [scriptblock]$do) {
    if ($Dry) { Say "  would $what" } else { & $do }
  }
  # waffles itself. WAFFLES_HOME and WAFFLES_SERVER, when set, are already in its environment.
  function Waffles { & $Exe @args }
  # Claude Code's own program (claude.exe or npm's claude.cmd), not a PowerShell shim.
  function Find-Claude {
    $c = Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { $c.Source } else { $null }
  }
  # The user's PATH (not the machine's), with or without our folder.
  function Set-UserPath([bool]$add) {
    $now = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @(if ($now) { $now -split ';' | Where-Object { $_ -and ($_.TrimEnd('\') -ne $Bin) } })
    if ($add) { $parts += $Bin }
    $next = $parts -join ';'
    if ($next -ne $now) {
      $what = if ($add) { "add $Bin to your PATH" } else { "take $Bin off your PATH" }
      Step $what { [Environment]::SetEnvironmentVariable('Path', $next, 'User') }
    }
    if ($add -and (($env:Path -split ';') -notcontains $Bin)) { $env:Path = "$env:Path;$Bin" }
  }

  if ([Environment]::OSVersion.Platform -ne 'Win32NT') { Say 'This installer is for Windows. On a Mac or Linux: curl -fsSL https://waffles.to/install.sh | sh'; return }
  $Arch = $env:PROCESSOR_ARCHITECTURE
  if ($env:PROCESSOR_ARCHITEW6432) { $Arch = $env:PROCESSOR_ARCHITEW6432 }
  if ($Arch -notin @('AMD64', 'ARM64')) { Say "Sorry, Waffles needs 64-bit Windows (this is $Arch)."; return }
  $Build = [Environment]::OSVersion.Version.Build
  if ($Build -lt 17763) { Say "Sorry, Waffles needs Windows 10 (version 1809) or later."; return }
  if ($Arch -eq 'ARM64' -and $Build -lt 22000) { Say 'On Windows on Arm, Waffles needs Windows 11 (it runs the x64 build).'; return }

  # ── Uninstall ───────────────────────────────────────────────────────────
  if ($Uninstall) {
    Say 'Removing Waffles from this computer...'
    if (Test-Path $Exe) { Step "run: waffles service uninstall" { Waffles service uninstall | Out-Null } }
    elseif (Test-Path (Join-Path $Bin 'waffles.exe')) { Step "run: waffles service uninstall" { & (Join-Path $Bin 'waffles.exe') service uninstall | Out-Null } }
    $claude = Find-Claude
    if ($claude) {
      foreach ($name in @('waffles')) {
        $entry = (& $claude mcp get $name 2>$null) -join "`n"
        if ($entry -and $entry.Contains($Exe)) {
          Step 'remove Waffles from Claude Code' { & $claude mcp remove -s user $name 2>$null | Out-Null }
          Say 'Removed Waffles from Claude Code.'
        }
      }
    }
    foreach ($f in @('waffles.exe', 'wafflesd.exe', 'waffles.exe', 'wafflesd.exe', 'waffles.cmd', 'WafflesApp.exe', 'WafflesApp.exe.config', 'Waffles-setup.exe', 'uninstall.ps1', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'Microsoft.Web.WebView2.Wpf.dll', 'runtimes')) { $p = Join-Path $Bin $f; if (Test-Path $p) { Step "delete $p" { Remove-Item $p -Recurse -Force -ErrorAction SilentlyContinue } } }
    Get-ChildItem $Bin -Filter '*.old' -ErrorAction SilentlyContinue | ForEach-Object { $o = $_.FullName; Step "delete $o" { Remove-Item $o -Force -ErrorAction SilentlyContinue } }
    if ($Usual) {
      if (Test-Path $Shortcut) { Step 'take Waffles out of the Start menu' { Remove-Item $Shortcut -Force -ErrorAction SilentlyContinue } }
      if (Test-Path $AppsEntry) { Step 'take Waffles out of Settings > Apps' { Remove-Item $AppsEntry -Recurse -Force -ErrorAction SilentlyContinue } }
    }
    Set-UserPath $false
    Say ''
    Say "Removed the program. Your keys and messages are still in $Dir."
    Say "To delete those too (this can't be undone):  Remove-Item -Recurse -Force `"$Dir`""
    Say "To unlink this device from your account: $Base/account"
    return
  }

  $Was = Test-Path $Exe
  if ($Was) { Say 'Updating Waffles...' } else { Say 'Installing Waffles...' }

  # 1. Download, and check it before touching anything.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $Tmp = Join-Path ([IO.Path]::GetTempPath()) ("waffles-install-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
  $New = Join-Path $Tmp 'waffles.exe'
  if ($Dry) {
    Say "  would fetch: $Base/dl/waffles-windows.json (the version, and the download's SHA-256)"
    Say "  would fetch: $Base/dl/waffles-windows-x64.exe and check its SHA-256"
  } else {
    New-Item -ItemType Directory -Force $Tmp | Out-Null
    try {
      $info = Invoke-RestMethod -UseBasicParsing "$Base/dl/waffles-windows.json" -ErrorAction Stop
      $file = $info.x64.file
      if (-not $file -or $file -match '[\\/]') { $file = 'waffles-windows-x64.exe' }
      Say "  downloading Waffles $($info.version)"
      Invoke-WebRequest -UseBasicParsing "$Base/dl/$file" -OutFile $New -ErrorAction Stop
      # The tray app (WafflesApp.exe and the WebView2 parts it needs), when it is published.
      if ($info.app -and $info.app.file -and $info.app.file -notmatch '[\\/]') {
        Invoke-WebRequest -UseBasicParsing "$Base/dl/$($info.app.file)" -OutFile (Join-Path $Tmp 'app.zip') -ErrorAction Stop
      }
    } catch { Say "Couldn't download from $Base. Check your connection and try again."; Remove-Item -Recurse -Force $Tmp; return }
    $got = (Get-FileHash -Algorithm SHA256 $New).Hash.ToLower()
    $appZip = Join-Path $Tmp 'app.zip'
    $appOk = (-not (Test-Path $appZip)) -or ($info.app.sha256 -and (Get-FileHash -Algorithm SHA256 $appZip).Hash.ToLower() -eq $info.app.sha256.ToLower())
    if (-not $info.x64.sha256 -or $got -ne $info.x64.sha256.ToLower() -or -not $appOk) {
      Say "The download doesn't match its checksum, so nothing was installed. Try again in a minute."
      Remove-Item -Recurse -Force $Tmp
      return
    }
    if (Test-Path $appZip) { Expand-Archive -Path $appZip -DestinationPath (Join-Path $Tmp 'app') -Force }
  }

  try {
    # 2. Stop the copy that is running (it would hold waffles.exe). Keys, sign-in
    #    and messages live in $Dir and are not touched.
    if ($Was) {
      Step 'stop Waffles while it is updated' { & $New service stop | Out-Null }
    }

    # 3. Put it in place. A waffles.exe still running (Claude Code's `waffles mcp`) can be
    #    moved aside but not overwritten; the old copy goes next time.
    Step "put waffles.exe in $Bin" {
      New-Item -ItemType Directory -Force $Bin -ErrorAction Stop | Out-Null
      Get-ChildItem $Bin -Filter '*.old' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
      if (Test-Path $Exe) {
        $old = "$Exe.old"
        if (Test-Path $old) { $old = "$Exe.$([DateTime]::Now.Ticks).old" }
        Move-Item -Force $Exe $old -ErrorAction Stop
      }
      Move-Item -Force $New $Exe -ErrorAction Stop
      # The tray app beside it: with it there, the app is what starts at login and runs the node.
      $appDir = Join-Path $Tmp 'app'
      if (Test-Path $appDir) { Copy-Item -Path (Join-Path $appDir '*') -Destination $Bin -Recurse -Force -ErrorAction Stop }
      # The build that is here now, for the tray app's updater. Without this file it never looks by itself.
      if ((Test-Path $appDir) -and $info.build) {
        $note = [ordered]@{ version = [string]$info.version; build = [long]$info.build; at = [DateTime]::UtcNow.ToString('o') }
        [IO.File]::WriteAllText((Join-Path $Dir 'installed.json'), (ConvertTo-Json $note -Compress))
      }
    }
    $App = Join-Path $Bin 'WafflesApp.exe'
    Set-UserPath $true

    if ($Usual -and ($Dry -or (Test-Path $App))) {
      Step 'add Waffles to the Start menu and to Settings > Apps' {
        try {
          $lnk = (New-Object -ComObject WScript.Shell).CreateShortcut($Shortcut)
          $lnk.TargetPath = $App; $lnk.WorkingDirectory = $Bin; $lnk.Description = 'Waffles'; $lnk.IconLocation = "$App,0"
          $lnk.Save()
        } catch { Say "  couldn't add the Start menu entry: $($_.Exception.Message)" }
        try {
          # Uninstalling from Settings runs the setup when it is here (the app's updater leaves it),
          # else this script's own -Uninstall, kept beside the app so it needs no download.
          $setup = Join-Path $Bin 'Waffles-setup.exe'
          if (Test-Path $setup) { $remove = "`"$setup`" /uninstall" }
          else {
            $ps1 = Join-Path $Bin 'uninstall.ps1'
            [IO.File]::WriteAllText($ps1, "function Install-Waffles {$Self}`r`nInstall-Waffles -Uninstall `$true`r`n", (New-Object Text.UTF8Encoding $true))
            $remove = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$ps1`""
          }
          New-Item -Path $AppsEntry -Force -ErrorAction Stop | Out-Null
          $values = @{ DisplayName = 'Waffles'; Publisher = 'Waffles'; DisplayIcon = "$App,0"; DisplayVersion = [string]$info.version; InstallLocation = $Bin; UninstallString = $remove }
          foreach ($k in $values.Keys) { Set-ItemProperty -Path $AppsEntry -Name $k -Value $values[$k] }
          foreach ($k in 'NoModify', 'NoRepair') { Set-ItemProperty -Path $AppsEntry -Name $k -Value 1 -Type DWord }
        } catch { Say "  couldn't add the entry in Settings > Apps: $($_.Exception.Message)" }
      }
    }

    # 4. Signing in happens in the app's window, as after Waffles-setup.exe: the browser opens
    #    when the person asks for it, and an unfinished sign-in leaves Waffles running. Only
    #    where that window can't be seen (no app, not started, over SSH) is it done here, first.
    $config = Join-Path $Dir 'config.json'
    $signedIn = (Test-Path $config) -and ((Get-Content -Raw $config) -match '"deviceToken"')
    $window = ($Dry -or (Test-Path $App)) -and -not $NoService -and -not $env:SSH_CONNECTION
    if ($signedIn) {
      Say '  already signed in on this computer'
    } elseif (-not $NoLogin -and -not $window) {
      Say ''
      Say 'Now sign in. A browser window opens: sign in, then press "Link this computer".'
      if ($Dry) { Say '  would run: waffles login' } else {
        Waffles login
        if ($LASTEXITCODE -ne 0) {
          Say ''
          Say "Sign-in didn't finish, so Waffles isn't running yet. When you're ready:"
          Say '  waffles login; waffles service install'
          return
        }
        $signedIn = $true
      }
    }

    # 5. Start it, now and at every login. Signed out, there is no connection to wait for.
    if (-not $NoService) {
      if ($Dry) { Say '  would run: waffles service install   (starts Waffles now and at every login)' } else {
        Waffles service install | Out-Null
        for ($i = 0; $signedIn -and $i -lt 40; $i++) {
          $line = (Waffles status 2>$null) | Where-Object { $_ -like 'Node:*' }
          if ($line -and $line -notmatch 'not running' -and $line -notmatch 'not connected') { break }
          Start-Sleep -Milliseconds 500
        }
      }
    }

    # 6. Claude Code, if it is here: add Waffles's tools, by absolute path.
    $added = ''
    $claude = if ($NoClaude) { $null } else { Find-Claude }
    if ($claude) {
      if ($Dry) { Say "  would run (unless Claude Code already has Waffles): $ClaudeLine" }
      else {
        $entry = (& $claude mcp get waffles 2>$null) -join "`n"
        $had = $LASTEXITCODE -eq 0
        if ($had -and $entry.Contains('waffles.exe')) { & $claude mcp remove -s user waffles *> $null; $had = $false }
        if ($had) { $added = 'had' }
        else {
          & $claude mcp add -s user waffles $Exe mcp *> $null
          if ($LASTEXITCODE -eq 0) { $added = 'now' }
        }
      }
    }

    Say ''
    if ($Dry) { Say 'Dry run: nothing was changed.' }
    elseif ($Was) { Say 'Waffles is updated.' }
    else { Say 'Waffles is installed.' }
    if (-not $Dry -and $signedIn) { Waffles status 2>$null | ForEach-Object { Say "  $_" } }
    Say ''
    if (Test-Path $App) {
      Say '  Waffles   in the Start menu and the system tray. It runs Waffles and starts when you log in'
      Say '            (Task Manager > Startup apps: Waffles). Open it to see all your chats.'
    } else {
      Say '  It runs in the background and starts when you log in (Task Manager > Startup apps: Waffles).'
      Say '  waffles open shows your chats in the browser.'
    }
    Say '  waffles   the command, on your PATH in new terminal windows.'
    Say ''
    Say "WhatsApp: read from WhatsApp for Windows on this computer once you connect it"
    Say "(waffles whatsapp link, or Connect in the app). Connecting restarts WhatsApp once."
    Say "It never links a device and never sends."
    Say ''
    switch ($added) {
      'now' {
        Say 'Claude Code: added, for every project, with'
        Say "  $ClaudeLine"
        Say 'Start a new Claude Code session and ask "what''s new in my chats?". (Undo: claude mcp remove -s user waffles)'
      }
      'had' { Say 'Claude Code already has Waffles (see: claude mcp get waffles). Nothing changed there.' }
      default {
        Say 'To use it from Claude Code, run this once:'
        Say "  $ClaudeLine"
        Say "Claude Desktop local setup: $Base/add"
      }
    }
    # Last: the Waffles window. `service install` started the app in the tray; starting it again
    # brings its window up (only one copy ever runs). An update of a signed-in copy opens nothing.
    $open = $window -and -not $NoOpen -and (-not $Was -or (-not $signedIn -and -not $NoLogin))
    if ($window -and -not $signedIn -and -not $NoLogin) {
      Say ''
      if ($open) { Say 'Next: sign in, in the Waffles window that just opened.' }
      else { Say 'Next: open Waffles from the Start menu and sign in there.' }
    }
    if ($Dry) { if ($open) { Say '  would open the Waffles window' } }
    elseif ($open) {
      Start-Process $App
      # Windows opens it behind this terminal: bring it to the front once it is there.
      for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 250
        $w = Get-Process -Name 'WafflesApp' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
        if ($w) { try { $front = (New-Object -ComObject WScript.Shell).AppActivate($w.Id) } catch { $front = $false }; if ($front) { break } }
      }
    }
    elseif (-not $NoService -and -not $NoOpen) {
      if (Test-Path $App) {
        if (-not (Get-Process -Name 'WafflesApp' -ErrorAction SilentlyContinue)) { Start-Process $App }
      } elseif (-not $Was) { Waffles open | Out-Null }
    }
  } finally {
    if (Test-Path $Tmp) { Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue }
  }
}

$on = { param($v) $v -and $v -ne '0' }
Install-Waffles -Dry ($DryRun -or (& $on $env:WAFFLES_DRY_RUN)) `
  -NoService ($NoService -or (& $on $env:WAFFLES_NO_SERVICE)) `
  -NoLogin ($NoLogin -or (& $on $env:WAFFLES_NO_LOGIN)) `
  -NoClaude ($NoClaude -or (& $on $env:WAFFLES_NO_CLAUDE)) `
  -NoOpen ($NoOpen -or (& $on $env:WAFFLES_NO_OPEN)) `
  -Uninstall ([bool]$Uninstall)
