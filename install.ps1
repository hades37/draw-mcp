[CmdletBinding()]
param(
    [Alias('DrawioExe')]
    [string] $DrawioPath,

    [Alias('NodeExe')]
    [string] $NodePath,

    [Alias('CodexExe')]
    [string] $CodexPath,

    [ValidatePattern('^[A-Za-z0-9_-]{1,64}$')]
    [string] $Name = 'drawio_desktop',

    [ValidateRange(1, 65535)]
    [int] $Port = 9333,

    [switch] $VerifyOnly,
    [switch] $Replace
)

$ErrorActionPreference = 'Stop'
# Handle native exit codes explicitly in PowerShell versions that support this preference.
$PSNativeCommandUseErrorActionPreference = $false

if ($env:OS -ne 'Windows_NT') { throw 'This installer requires Windows.' }
if ($VerifyOnly -and $Replace) { throw '-VerifyOnly and -Replace cannot be used together.' }

function Resolve-ExistingFile([string] $Candidate) {
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return }
    $expanded = [Environment]::ExpandEnvironmentVariables($Candidate.Trim().Trim('"'))
    $item = Get-Item -LiteralPath $expanded -ErrorAction SilentlyContinue
    if ($item -is [System.IO.FileInfo]) { $item.FullName }
}

function Get-CommandPaths([string[]] $Names) {
    foreach ($commandName in $Names) {
        Get-Command -Name $commandName -CommandType Application -All -ErrorAction SilentlyContinue |
            ForEach-Object { $_.Source }
    }
}

function Get-AppPaths([string[]] $ExecutableNames) {
    $roots = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths'
    )
    foreach ($root in $roots) {
        foreach ($fileName in $ExecutableNames) {
            $key = Get-Item -LiteralPath (Join-Path $root $fileName) -ErrorAction SilentlyContinue
            if ($null -ne $key) {
                try { $key.GetValue('') } finally { $key.Close() }
            }
        }
    }
}

function Get-UninstallPaths([string] $DisplayNamePattern, [string] $ExecutableName) {
    $roots = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($entry in (Get-ItemProperty -Path $roots -ErrorAction SilentlyContinue)) {
        if ($entry.DisplayName -notmatch $DisplayNamePattern) { continue }
        if ($entry.DisplayIcon) {
            $icon = ($entry.DisplayIcon -replace '\s*,\s*-?\d+\s*$', '').Trim().Trim('"')
            if ([IO.Path]::GetFileName($icon) -ieq $ExecutableName) { $icon }
        }
        if ($entry.InstallLocation) {
            Join-Path ($entry.InstallLocation.Trim().Trim('"')) $ExecutableName
        }
    }
}

function Get-DrawingCandidates {
    if ($env:DRAWIO_EXE) { $env:DRAWIO_EXE }
    Get-CommandPaths @('draw.io.exe', 'drawio.exe')
    Get-AppPaths @('draw.io.exe', 'drawio.exe')
    Get-UninstallPaths '^draw\.io(?:\s|$)' 'draw.io.exe'
    if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\draw.io\draw.io.exe' }
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if ($base) { Join-Path $base 'draw.io\draw.io.exe' }
    }
}

function Get-NodeCandidates {
    Get-CommandPaths @('node.exe')
    Get-AppPaths @('node.exe')
    Get-UninstallPaths '^Node\.js(?:\s|$)' 'node.exe'
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if ($base) { Join-Path $base 'nodejs\node.exe' }
    }
    if ($env:LOCALAPPDATA) {
        Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'
        Join-Path $env:LOCALAPPDATA 'Volta\bin\node.exe'
    }
    foreach ($base in @($env:NVM_SYMLINK, $env:VOLTA_HOME)) {
        if ($base) {
            Join-Path $base 'node.exe'
            Join-Path $base 'bin\node.exe'
        }
    }
}

function Get-CodexCandidates {
    Get-CommandPaths @('codex.exe', 'codex.cmd')
    Get-AppPaths @('codex.exe')
    if (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue) {
        $packages = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue |
            Sort-Object Version -Descending
        foreach ($package in $packages) {
            if ($package.InstallLocation) {
                Join-Path $package.InstallLocation 'app\resources\codex.exe'
            }
        }
    }
    if ($env:LOCALAPPDATA) {
        Join-Path $env:LOCALAPPDATA 'Programs\Codex\resources\codex.exe'
        Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\codex.exe'
    }
    if ($env:APPDATA) { Join-Path $env:APPDATA 'npm\codex.cmd' }
}

function Resolve-Executable([string] $Requested, [scriptblock] $Discover, [string] $Parameter) {
    if ($Requested) {
        $resolved = Resolve-ExistingFile $Requested
        if (-not $resolved) { throw "Invalid -${Parameter} executable path: $Requested" }
        return $resolved
    }
    foreach ($candidate in (& $Discover)) {
        $resolved = Resolve-ExistingFile $candidate
        if ($resolved) { return $resolved }
    }
    throw "Could not detect the executable. Install it or pass -$Parameter with its full path."
}

function Get-SupportedNodeVersion([string] $Executable) {
    try {
        $versionText = @(& $Executable '--version' 2>$null) -join ''
        if ($LASTEXITCODE -eq 0 -and $versionText.Trim() -match '^v(?<Major>\d+)\.' -and [int]$Matches.Major -ge 22) {
            $versionText.Trim()
        }
    } catch {
        # Try the next executable when an auto-detected candidate cannot start.
    }
}

function Resolve-Node([string] $Requested) {
    if ($Requested) {
        $candidate = Resolve-ExistingFile $Requested
        if ($candidate) {
            $version = Get-SupportedNodeVersion $candidate
            if ($version) { return @{ Path = $candidate; Version = $version } }
        }
        throw 'The -NodePath executable must be a working Node.js 22 or newer.'
    }
    foreach ($possible in (Get-NodeCandidates | Select-Object -Unique)) {
        $candidate = Resolve-ExistingFile $possible
        if (-not $candidate) { continue }
        $version = Get-SupportedNodeVersion $candidate
        if ($version) { return @{ Path = $candidate; Version = $version } }
    }
    throw 'Node.js 22 or newer was not found. Install Node.js or pass -NodePath.'
}

function Read-CodexJson([string[]] $CliArguments) {
    # Codex writes UTF-8 JSON even in a legacy Windows PowerShell console.
    $previousEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        $stdout = @(& $codex @CliArguments)
        if ($LASTEXITCODE -ne 0) {
            throw "Codex CLI could not read the MCP configuration (exit $LASTEXITCODE)."
        }
    } finally {
        [Console]::OutputEncoding = $previousEncoding
    }
    try {
        ConvertFrom-Json -InputObject ($stdout -join "`n") -ErrorAction Stop
    } catch {
        throw 'Codex CLI did not return valid MCP configuration JSON. Update Codex and retry.'
    }
}

function Get-Registration {
    $entries = @(Read-CodexJson @('mcp', 'list', '--json'))
    if (@($entries | Where-Object { $_.name -ceq $Name }).Count -gt 0) {
        Read-CodexJson @('mcp', 'get', $Name, '--json')
    }
}

function Test-Registration($Entry) {
    if ($null -eq $Entry -or $Entry.enabled -ne $true -or $Entry.transport.type -ne 'stdio') {
        return $false
    }
    $transport = $Entry.transport
    $cliArgs = @($transport.args)
    return ($transport.command -ieq $node -and
        $cliArgs.Count -eq 2 -and $cliArgs[0] -ieq $entryScript -and $cliArgs[1] -ceq 'mcp' -and
        $transport.env.DRAWIO_EXE -ieq $drawioExe -and [string]$transport.env.DRAWIO_CDP_PORT -ceq [string]$Port)
}

function Assert-AvailableName($Entry) {
    if ($null -ne $Entry -and -not (Test-Registration $Entry) -and -not $Replace) {
        if ($VerifyOnly) { throw "MCP server '$Name' differs from this installation or is disabled. Verify with the original options." }
        throw "MCP server '$Name' differs from this installation or is disabled. Use a different -Name or explicitly pass -Replace."
    }
}

$entryScript = Resolve-ExistingFile (Join-Path $PSScriptRoot 'src\cli.mjs')
$verifier = Resolve-ExistingFile (Join-Path $PSScriptRoot 'tools\verify-mcp.mjs')
if (-not $entryScript -or -not $verifier) {
    throw 'Missing project files. Run install.ps1 from a complete checkout or release archive.'
}

$nodeInfo = Resolve-Node $NodePath
$node = $nodeInfo.Path
$drawioExe = Resolve-Executable $DrawioPath { Get-DrawingCandidates } 'DrawioPath'
$codex = Resolve-Executable $CodexPath { Get-CodexCandidates } 'CodexPath'

# Global registration should not depend on the project from which the script was invoked.
Push-Location -LiteralPath ([IO.Path]::GetTempPath())
try {
    $entry = Get-Registration
    Assert-AvailableName $entry
    if ($VerifyOnly -and $null -eq $entry) { throw "MCP server '$Name' is not registered." }

    & $node $verifier $entryScript $drawioExe ([string]$Port)
    if ($LASTEXITCODE -ne 0) { throw "Local draw.io MCP verification failed (exit $LASTEXITCODE)." }

    if ($VerifyOnly) {
        if (-not (Test-Registration (Get-Registration))) { throw "MCP server '$Name' changed during verification." }
        Write-Host "Verified enabled MCP server '$Name' (Node $($nodeInfo.Version), draw.io port $Port)."
        return
    }

    # Read again after the verifier in case another process registered the same name.
    $entry = Get-Registration
    Assert-AvailableName $entry
    if (Test-Registration $entry) {
        Write-Host "MCP server '$Name' is already configured and verified."
        return
    }

    $registerArgs = @('mcp', 'add', $Name,
        '--env', "DRAWIO_EXE=$drawioExe", '--env', "DRAWIO_CDP_PORT=$Port",
        '--', $node, $entryScript, 'mcp')
    & $codex @registerArgs
    if ($LASTEXITCODE -ne 0) { throw "Codex CLI could not register MCP server '$Name' (exit $LASTEXITCODE)." }
    if (-not (Test-Registration (Get-Registration))) {
        throw "Codex did not report the expected enabled MCP registration for '$Name'."
    }
    Write-Host "Registered and verified '$Name'. Open a new Codex chat or restart Codex to load it."
} finally {
    Pop-Location
}
