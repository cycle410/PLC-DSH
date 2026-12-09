param(
    [Parameter(Mandatory = $true)][string]$CommandFile,
    [Parameter(Mandatory = $true)][string]$ResultFile
)

$ErrorActionPreference = 'Stop'

function Write-Result([object]$Payload) {
    $json = $Payload | ConvertTo-Json -Depth 8 -Compress
    [System.IO.File]::WriteAllText($ResultFile, $json, (New-Object System.Text.UTF8Encoding($false)))
}

function Find-EplanInstalls {
    $roots = @()
    if ($env:EPLAN_PLATFORM_ROOT) { $roots += $env:EPLAN_PLATFORM_ROOT }
    $roots += @('C:\Program Files\EPLAN\Platform', 'D:\EPLAN\Platform')
    $found = @()
    foreach ($root in $roots) {
        if (-not (Test-Path $root)) { continue }
        foreach ($dir in Get-ChildItem $root -Directory -ErrorAction SilentlyContinue) {
            $dll = Join-Path $dir.FullName 'Bin\Eplan.EplApi.RemoteClientu.dll'
            if (Test-Path $dll) {
                $found += [pscustomobject]@{ version = $dir.Name; path = $dir.FullName; dll = $dll }
            }
        }
    }
    $found | Sort-Object { [version]($_.version -replace '[^0-9.]', '') } -Descending
}

function Get-EplanPort {
    $proc = Get-Process -Name EPLAN -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $proc) {
        $listener = Get-NetTCPConnection -OwningProcess $proc.Id -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $listener) { return [int]$listener.LocalPort }
    }
    return 49152
}

function Connect-Eplan([string]$Dll, [string]$HostName, [int]$Port) {
    [System.Reflection.Assembly]::LoadFrom($Dll) | Out-Null
    $client = New-Object Eplan.EplApi.RemoteClient.EplanRemoteClient
    $client.Connect($HostName, "$Port", 10000)
    return $client
}

function Invoke-EplanAction($Client, [string]$ActionName, $Parameters) {
    $ctx = New-Object Eplan.EplApi.Remoting.CallingContext
    foreach ($key in @($Parameters.Keys)) {
        if ($null -ne $Parameters[$key]) { $ctx.Set($key, [string]$Parameters[$key]) }
    }
    $ok = $Client.ExecuteAction($ActionName, [ref]$ctx)
    $returned = [ordered]@{}
    if ($null -ne $ctx.Parameters) {
        foreach ($key in $ctx.Parameters.Keys) { $returned[$key] = [string]$ctx.Parameters[$key] }
    }
    return [pscustomobject]@{ ok = [bool]$ok; succeed = [bool]$ctx.Succeed; message = "$($ctx.Message)"; parameters = $returned }
}

try {
    $command = Get-Content -Raw -LiteralPath $CommandFile -Encoding UTF8 | ConvertFrom-Json
    $action = "$($command.action)"
    $installs = @(Find-EplanInstalls)
    $process = Get-Process -Name EPLAN -ErrorAction SilentlyContinue | Select-Object -First 1
    $port = Get-EplanPort

    if ($action -eq 'status') {
        Write-Result ([pscustomobject]@{
            ok = $true
            action = 'status'
            installs = @($installs | ForEach-Object { [pscustomobject]@{ version = $_.version; path = $_.path; dll = $_.dll } })
            process = if ($null -ne $process) { [pscustomobject]@{ id = $process.Id; path = "$($process.Path)"; responding = $process.Responding } } else { $null }
            port = $port
            remoteClientDll = if ($installs.Count -gt 0) { $installs[0].dll } else { $null }
        })
        exit 0
    }

    if ($installs.Count -eq 0) { throw 'No EPLAN installation with the Remote Client DLL was found.' }
    $client = Connect-Eplan $installs[0].dll 'localhost' $port
    try {
        switch ($action) {
            'open' {
                $result = Invoke-EplanAction $client 'ProjectOpen' @{ Project = "$($command.path)"; OpenMode = "$($command.openMode)" }
                Write-Result ([pscustomobject]@{ ok = $result.ok -and $result.succeed; action = 'open'; path = "$($command.path)"; result = $result })
            }
            'exportPdf' {
                $output = "$($command.output)"
                if (-not $output) { throw 'output is required for exportPdf.' }
                $parameters = @{ TYPE = 'PDFPROJECTSCHEME'; EXPORTFILE = $output }
                if ("$($command.projectName)" -ne '') { $parameters.PROJECTNAME = "$($command.projectName)" }
                if ("$($command.exportScheme)" -ne '') { $parameters.EXPORTSCHEME = "$($command.exportScheme)" }
                $result = Invoke-EplanAction $client 'export' $parameters
                $deadline = (Get-Date).AddSeconds(120)
                $lastSize = -1
                $stable = 0
                while ((Get-Date) -lt $deadline) {
                    if (Test-Path $output) {
                        $currentSize = (Get-Item $output).Length
                        if ($currentSize -gt 0 -and $currentSize -eq $lastSize) { $stable += 1 } else { $stable = 0 }
                        $lastSize = $currentSize
                        if ($stable -ge 2) { break }
                    }
                    Start-Sleep -Milliseconds 500
                }
                $size = if (Test-Path $output) { (Get-Item $output).Length } else { $null }
                Write-Result ([pscustomobject]@{ ok = $result.ok -and $result.succeed -and ($null -ne $size); action = 'exportPdf'; output = $output; sizeBytes = $size; result = $result })
            }
            'action' {
                if (-not "$($command.name)") { throw 'name is required for action.' }
                $parameters = @{}
                if ($null -ne $command.parameters) {
                    foreach ($property in $command.parameters.PSObject.Properties) { $parameters[$property.Name] = $property.Value }
                }
                $result = Invoke-EplanAction $client "$($command.name)" $parameters
                Write-Result ([pscustomobject]@{ ok = $result.ok -and $result.succeed; action = 'action'; name = "$($command.name)"; result = $result })
            }
            'script' {
                # EPLAN's ExecuteScript rejects backslash paths supplied through CallingContext; use forward slashes.
                $scriptFile = ("$($command.scriptPath)" -replace '\\', '/')
                if (-not $scriptFile) { throw 'scriptPath is required for script.' }
                if (-not (Test-Path -LiteralPath $scriptFile)) { throw "Script file not found: $scriptFile" }
                $result = Invoke-EplanAction $client 'ExecuteScript' @{ ScriptFile = $scriptFile }
                Write-Result ([pscustomobject]@{ ok = $result.ok -and $result.succeed; action = 'script'; scriptPath = $scriptFile; result = $result })
            }
            default { throw "Unknown action: $action" }
        }
    }
    finally {
        try { $client.Disconnect() } catch { }
    }
}
catch {
    Write-Result ([pscustomobject]@{ ok = $false; error = "$($_.Exception.Message)" })
    exit 1
}
