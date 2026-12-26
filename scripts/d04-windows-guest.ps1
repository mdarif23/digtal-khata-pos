# Guest only. Put this script and pinned inputs on a read-only D04 optical disc.
# Prepare a clean Windows profile separately from the timed installer run.
[CmdletBinding(DefaultParameterSetName='Install')]
param(
    [Parameter(ParameterSetName='Install')][switch]$LoadTest,
    [Parameter(ParameterSetName='Install')][switch]$ResumeInstalled,
    [Parameter(ParameterSetName='Stage',Mandatory)][switch]$InstallOnly,
    [Parameter(ParameterSetName='Install')][switch]$SteadyLoad,
    [Parameter(ParameterSetName='Prepare',Mandatory)][switch]$PrepareOnly
)
$ErrorActionPreference = 'Stop'
if ($SteadyLoad -and !$LoadTest) { throw 'SteadyLoad requires LoadTest' }
$drive = [IO.Path]::GetPathRoot($PSCommandPath)
if ($env:USERNAME -ne 'd04test' -or $env:COMPUTERNAME -ne 'D04LAB' -or
    [IO.DriveInfo]::new($drive).DriveType -ne 'CDRom' -or
    (Get-CimInstance Win32_ComputerSystem).Model -notmatch 'VirtualBox' -or
    (Get-CimInstance Win32_NetworkAdapter | Where-Object PhysicalAdapter)) {
    throw 'D04 offline guest required'
}

$port = [IO.Ports.SerialPort]::new('COM1',115200)
$port.Open()
function Write-Result($message) {
    $line = "$(Get-Date -Format HH:mm:ss) $message"
    $port.WriteLine($line)
    Write-Host $line
}
function Assert-D04($condition, $message) {
    if (!$condition) { throw $message }
}
function Assert-File($file, $expected) {
    Assert-D04 ((Get-FileHash -LiteralPath $file).Hash -eq $expected) "Wrong file $file"
}
function Get-Registration {
    Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
        Where-Object DisplayName -Like 'ezPos D01 Lab*'
}
function Wait-FirstLogin {
    # This Windows image runs OneDriveSetup at first logon. Never stop it,
    # change its settings, or wait for the resident OneDrive client.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $clear = 0
    do {
        $setup = @(Get-Process | Where-Object ProcessName -eq 'OneDriveSetup')
        Write-Result "First-login setup processes=$($setup.Count), elapsed=$([int]$clock.Elapsed.TotalSeconds) s"
        if ($setup.Count -eq 0) { $clear++ } else { $clear = 0 }
        if ($clear -ge 2) { return }
        Start-Sleep -Seconds 12
    } while ($clock.Elapsed.TotalMinutes -lt 15)
    throw 'Windows first-login setup is still active. Keep this guest uninstalled.'
}
function Test-Journal($mode) {
    Assert-D04 (Test-Path -LiteralPath $journal) 'Register journal missing'
    $result = & "$drive\node.exe" --disable-warning=ExperimentalWarning "$drive\probe.cjs" $journal $mode
    Assert-D04 ($LASTEXITCODE -eq 0) 'SQLite probe failed'
    Write-Result $result
}
function Test-EarlyClose($exe) {
    Write-Result "Logical CPUs=$([Environment]::ProcessorCount), load test=$LoadTest"
    if ($LoadTest) {
        # One ordinary CPU worker in the isolated guest. It self-expires
        # even if the harness crashes. No data, network or device I/O.
        $work = '$clock=[Diagnostics.Stopwatch]::StartNew(); while($clock.Elapsed.TotalSeconds -lt 120){ [void][Math]::Sqrt(12345) }'
        $ready = $null
        try {
            if ($SteadyLoad) {
                # Separate PowerShell startup from a sustained CPU test.
                # The measured workload still runs for the full two minutes.
                $key = 'Local\D04-' + [guid]::NewGuid().ToString('N')
                $ready = [Threading.EventWaitHandle]::new($false, 'AutoReset', $key)
                $warm = '$signal=[Threading.EventWaitHandle]::OpenExisting(''{0}''); ' -f $key
                $warm += '$p=[Diagnostics.Process]::GetCurrentProcess(); $start=$p.TotalProcessorTime.TotalSeconds; do { for ($n=0;$n -lt 10000;$n++){ [void][Math]::Sqrt(12345) }; $p.Refresh() } while ($p.TotalProcessorTime.TotalSeconds-$start -lt 2); [void]$signal.Set(); $signal.Dispose(); '
                $work = $warm + $work
            }
            $worker = Start-Process -FilePath "$PSHOME\powershell.exe" -WindowStyle Hidden -PassThru -ArgumentList '-NoProfile','-NonInteractive','-Command',$work
            $null = $worker.Handle
            if ($SteadyLoad) {
                Assert-D04 ($ready.WaitOne(60000) -and !$worker.HasExited) 'CPU worker never became ready'
                Write-Result 'CPU worker ready before register launch'
            }
        } finally { if ($ready) { $ready.Dispose() } }
    }
    $load = @(Get-Process -Name OneDriveSetup -ErrorAction SilentlyContinue)
    Write-Result "First-login setup processes=$($load.Count), CPU seconds=$(($load | Measure-Object CPU -Sum).Sum)"
    $p = Start-Process -FilePath $exe -PassThru
    $null = $p.Handle
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!$p.HasExited -and ($p.MainWindowHandle -eq [IntPtr]::Zero -or $p.MainWindowTitle -notlike '*Windows register*') -and $timer.ElapsedMilliseconds -lt 60000) {
        Start-Sleep -Milliseconds 50
        $p.Refresh()
    }
    Assert-D04 (!$p.HasExited -and $p.MainWindowHandle -ne [IntPtr]::Zero -and $p.MainWindowTitle -like '*Windows register*') 'Missing startup window'
    Assert-D04 (!(Test-Path $vault)) 'Startup already finished before close'
    if ($LoadTest) { $beforeCPU = $worker.TotalProcessorTime.TotalMilliseconds }
    $requested = Get-Date
    $timer.Restart()
    Assert-D04 ($p.CloseMainWindow()) 'Early close request refused'
    # Use the same 30-second limit, with milestone diagnostics for slow guests.
    $windowGone = $false
    $journalReleased = $false
    $signaled = $false
    while ($timer.ElapsedMilliseconds -lt 30000) {
        if ($p.WaitForExit(250)) { $signaled = $true; break }
        $p.Refresh()
        if (!$windowGone -and $p.MainWindowHandle -eq [IntPtr]::Zero) {
            $windowGone = $true
            Write-Result "Startup window gone at $($timer.ElapsedMilliseconds) ms"
        }
        if (!$journalReleased -and !(Test-Path "$journal-wal") -and !(Test-Path "$journal-shm")) {
            $journalReleased = $true
            Write-Result "SQLite sidecars absent at $($timer.ElapsedMilliseconds) ms"
        }
    }
    if (!$signaled) {
        Write-Result "Process still present at $($timer.ElapsedMilliseconds) ms, CPU seconds=$($p.CPU)"
        if ($p.WaitForExit(60000)) { Write-Result "Late exit $($p.ExitCode) at $($timer.ElapsedMilliseconds) ms" }
        throw 'Early close timed out'
    }
    $observed = $timer.ElapsedMilliseconds
    $p.Refresh()
    $osExit = [math]::Round(($p.ExitTime - $requested).TotalMilliseconds)
    Write-Result "Startup exit OS=$osExit ms observed=$observed ms"
    Assert-D04 ($osExit -ge 0 -and $osExit -le 30000 -and $observed -le 30000) 'Early close timed out'
    Assert-D04 ($p.ExitCode -eq 0) "Startup exit $($p.ExitCode)"
    if ($LoadTest) {
        $worker.Refresh()
        $consumed = [math]::Round($worker.TotalProcessorTime.TotalMilliseconds - $beforeCPU)
        Write-Result "Worker CPU during early close=$consumed ms"
        Assert-D04 (!$worker.HasExited -and $consumed -gt 0) 'CPU load was not sustained'
    }
    Assert-D04 (!(Test-Path "$vault.tmp")) 'Partial vault remained'
    Write-Result "PASS early close $observed ms before vault, exit=0"
}
function Invoke-InstallStage([int]$build, [string]$stage) {
    Write-Result "START $stage"
    if (!$ResumeInstalled -or $stage -ne 'fresh') {
        $file = "$drive\build$build.exe"
        $setup = Start-Process -FilePath $file -ArgumentList '/S','/currentuser' -Wait -PassThru -WindowStyle Hidden
        Write-Result "setup exit=$($setup.ExitCode)"
        Assert-D04 ($setup.ExitCode -eq 0) 'NSIS failed'
    }
    $reg = @(Get-Registration)
    Assert-D04 ($reg.Count -eq 1) "Unexpected uninstall entry count $($reg.Count)"
    Write-Result "registry $($reg[0].DisplayName) version=$($reg[0].DisplayVersion)"
    Assert-D04 ($reg[0].DisplayVersion -eq "0.9.1-d01.$build") 'Wrong installed version'
    $path = $reg[0].UninstallString.Split('"')[1]
    $dir = Split-Path $path
    Assert-D04 ($dir.StartsWith("$env:LOCALAPPDATA\Programs\",[StringComparison]::OrdinalIgnoreCase)) 'Unexpected install directory'
    $exe = Join-Path $dir 'ezPos D01 Lab.exe'
    Assert-File $exe $executables[$build]
    Assert-File "$dir\resources\app.asar" $archives[$build]
    Assert-File $cache $installers[$build]
    Assert-File $pilotCache $pilotPin
    Assert-D04 (Test-Path -LiteralPath $shortcut) 'Missing shortcut'
    Assert-D04 ((New-Object -ComObject WScript.Shell).CreateShortcut($shortcut).TargetPath -eq $exe) 'Broken shortcut'
    Assert-D04 (!(Test-Path -LiteralPath $desktopLink)) 'Unexpected desktop shortcut'
    Write-Result 'Installed files, updater cache and Start menu OK'
    if ($InstallOnly) {
        Assert-D04 (!(Test-Path $journal) -and !(Test-Path $vault)) 'Unexpected first launch'
        Write-Result 'D04 STAGED. Shut down before first launch.'
        return
    }
    if ($stage -eq 'fresh') { Test-EarlyClose $exe } else { Test-Journal read }
    $app = Start-Process -FilePath $exe -PassThru
    $null = $app.Handle
    for ($i=0; $i -lt 60 -and !$app.HasExited; $i++) {
        $app.Refresh()
        if ($app.MainWindowHandle -ne [IntPtr]::Zero -and (Test-Path -LiteralPath $journal)) { break }
        Start-Sleep -Seconds 1
    }
    Write-Result "Window opened $stage"
    for ($i=0; $i -lt 30 -and !(Test-Path $vault); $i++) { Start-Sleep -Seconds 1 }
    Assert-D04 (Test-Path $vault) 'Protected storage unavailable'
    Start-Sleep -Seconds 8
    $app.Refresh()
    Write-Result "Launched $($app.MainWindowTitle)"
    Assert-D04 (!$app.HasExited -and $app.MainWindowHandle -ne [IntPtr]::Zero -and $app.Responding) 'Window unavailable'
    $requested = Get-Date
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    Assert-D04 ($app.CloseMainWindow()) 'Close request refused'
    $signaled = $app.WaitForExit(30000)
    $observed = $elapsed.ElapsedMilliseconds
    if (!$signaled) {
        Write-Result "Close timeout $stage after $observed ms, CPU seconds=$($app.CPU)"
        if ($app.WaitForExit(60000)) { Write-Result "Late exit $($app.ExitCode) at $($elapsed.ElapsedMilliseconds) ms" }
        throw 'Close failed'
    }
    $app.Refresh()
    $osExit = [math]::Round(($app.ExitTime - $requested).TotalMilliseconds)
    Write-Result "Closed $stage OS=$osExit ms observed=$observed ms, exit=$($app.ExitCode)"
    Assert-D04 ($osExit -ge 0 -and $osExit -le 30000 -and $observed -le 30000) 'Close timed out'
    Assert-D04 ($app.ExitCode -eq 0) "App exit $($app.ExitCode)"
    if ($stage -eq 'fresh') { Test-Journal seed } else { Test-Journal read }
    Write-Result "PASS $stage"
}

try {
    Write-Result "D04 $([Environment]::OSVersion.Version) $env:PROCESSOR_ARCHITECTURE"
    $installers = @{
        3 = 'DF632FC81AAE450ACE76D4875E6709C98F49302A5C53D0581125C375DE1B75DD'
        4 = 'C52E77FD1C410535885F1CF8AB29FFCC7DB5CC5979470F5ED913DB1733AB5236'
    }
    $executables = @{
        3 = '0CD8C872778F0C7447DAD8B7D31FF8D735E692FA59E3F347C626A1C6F2A1E064'
        4 = '7F4EAD5ABEF7807F2D17A627537A0C4135C3B4AD0FD73053830E4A6E107C2540'
    }
    $archives = @{
        3 = 'EB6F5B82A1A8BB22C158E3032163F7A6FD5B493C586EED46CE33F6C789040810'
        4 = 'C2020D4BEE4A529F76152E6073D51CF9770E959C0A497C0748B136E7A7D6E06A'
    }
    $journal = "$env:APPDATA\ezPos D01 Lab\register.sqlite"
    $vault = "$env:APPDATA\ezPos D01 Lab\device.bin"
    $pilotCache = "$env:LOCALAPPDATA\ezpos-desktop-updater\installer.exe"
    $cache = "$env:LOCALAPPDATA\ezpos-desktop-d01-lab-updater\installer.exe"
    $shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'ezPos D01 Lab.lnk'
    $desktopLink = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'ezPos D01 Lab.lnk'
    if (!$ResumeInstalled) { Assert-D04 (!(Get-Registration) -and !(Test-Path $journal) -and !(Test-Path $cache) -and !(Test-Path $shortcut)) 'Not a clean VM' }
    Assert-File "$drive\node.exe" '48D1892809AC34D21AED7B21B3FBF6D6A4273B34A6637215E02F2D8FCEFCB38E'
    foreach ($i in 3,4) { Assert-File "$drive\build$i.exe" $installers[$i] }
    if ($ResumeInstalled) {
        Assert-D04 (!(Test-Path $vault) -and !(Test-Path $journal) -and !(Test-Path "$vault.tmp")) 'Not a fresh register'
        Assert-File $pilotCache '373DE0606723E74A0B43025652935A128ACA97EC3870DD4449B83136AA088B1F'
        Write-Result 'Installed, unlaunched profile verified'
    } else {
        Assert-D04 (!(Test-Path $vault) -and !(Test-Path (Split-Path $pilotCache))) 'Existing profile or pilot cache'
        if ($PrepareOnly) {
            Wait-FirstLogin
            Write-Result 'D04 PREPARED. Shut down and snapshot before running the installation test.'
            return
        }
        New-Item -ItemType Directory (Split-Path $pilotCache) | Out-Null
        Set-Content -LiteralPath $pilotCache -Value 'Inert D04 pilot cache marker'
    }
    $pilotPin = (Get-FileHash $pilotCache).Hash
    Invoke-InstallStage 3 fresh
    if ($InstallOnly) { return }
    Invoke-InstallStage 4 upgrade
    Invoke-InstallStage 3 rollback
    $uninstall = (Get-Registration).UninstallString.Split('"')[1]
    $oldExe = Join-Path (Split-Path $uninstall) 'ezPos D01 Lab.exe'
    $un = Start-Process -FilePath $uninstall -ArgumentList '/S','/currentuser' -WindowStyle Hidden -PassThru -Wait
    Assert-D04 ($un.ExitCode -eq 0) 'Uninstaller failed'
    Start-Sleep -Seconds 3
    Assert-D04 (!(Get-Registration) -and !(Test-Path $shortcut) -and !(Test-Path $oldExe)) 'Removal incomplete'
    Test-Journal read
    Write-Result "PASS uninstall retained data. Updater cache exists=$(Test-Path $cache)"
    Assert-File $pilotCache $pilotPin
    Invoke-InstallStage 4 reinstall
    Assert-File $pilotCache $pilotPin
    Write-Result 'PASS pilot cache unchanged'
    Write-Result 'D04 COMPLETE'
} catch {
    Write-Result "FAIL line $($_.InvocationInfo.ScriptLineNumber) $($_.Exception.Message)"
    Write-Result $_.ScriptStackTrace
} finally {
    $port.Close()
}
