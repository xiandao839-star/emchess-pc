<#
.SYNOPSIS
    Boc bao ve EM-Chess-PC.exe va engine\core_svc.bin bang VMProtect CLI (Ultra + Anti-Debug + Memory Protection).
.DESCRIPTION
    Chay script nay tren may Windows da cai VMProtect (Ban quyen) de tao file duoc bao ve bang VMProtect_Con.exe:
      - Che do: Ultra (Virtualization + Mutation)
      - Chong Debug: User-mode + Kernel-mode Debugger Detection
      - Bao ve Bo nho (Memory Protection) + Bao ve Import + Pack Output
.EXAMPLE
    .\scripts\protect-vmprotect.ps1
    .\scripts\protect-vmprotect.ps1 -VmpPath "C:\Program Files\VMProtect Ultimate\VMProtect_Con.exe"
#>

param(
    [string]$VmpPath = "",
    [string]$PortableExe = ".\release\EM-Chess-PC.exe",
    [string]$CoreBinary = ".\engine\core_svc.bin",
    [string]$OutputDir = ".\release\protected"
)

$ErrorActionPreference = "Stop"

function Resolve-VmpCli {
    param([string]$Hint)
    if ($Hint -and (Test-Path $Hint)) { return (Resolve-Path $Hint).Path }

    $candidates = @(
        "C:\Program Files\VMProtect Ultimate\VMProtect_Con.exe",
        "C:\Program Files\VMProtect Professional\VMProtect_Con.exe",
        "C:\Program Files\VMProtect\VMProtect_Con.exe",
        "C:\Program Files (x86)\VMProtect Ultimate\VMProtect_Con.exe",
        "C:\Program Files (x86)\VMProtect Professional\VMProtect_Con.exe"
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { return $c }
    }

    $inPath = Get-Command "VMProtect_Con.exe" -ErrorAction SilentlyContinue
    if ($inPath) { return $inPath.Source }

    throw "Khong tim thay VMProtect_Con.exe! Hay cai VMProtect hoac truyen tham so -VmpPath `"C:\Duong\Dan\VMProtect_Con.exe`"."
}

function Write-VmpProjectFile {
    param(
        [string]$ProjectPath,
        [string]$InputFile,
        [string]$OutputFile,
        [bool]$PackOutput = $false
    )

    # Options bitmask (VMProtect 3.x):
    #   Memory Protection + Import Protection + Resource Protection +
    #   Debugger Detection (User + Kernel) + Virtualization Tools Detection
    $options = if ($PackOutput) { 1019 } else { 987 }

    $xml = @"
<?xml version="1.0" encoding="UTF-8" ?>
<Document Version="2">
    <Protection
        InputFileName="$InputFile"
        Options="$options"
        VMCodeSectionName=".vmp0"
        OutputFileName="$OutputFile"
        CheckKernelDebugger="true"
        MemoryProtection="true"
        ImportProtection="true"
        ResourceProtection="true"
        StripDebugInfo="true">
        <Messages />
        <Folders />
        <Procedures>
            <Procedure MapAddress="EntryPoint" Options="0" CompilationType="2" />
        </Procedures>
        <Objects />
    </Protection>
    <DLLBox>
        <Folders />
    </DLLBox>
    <Script />
</Document>
"@
    Set-Content -Path $ProjectPath -Value $xml -Encoding UTF8
}

$vmpCli = Resolve-VmpCli -Hint $VmpPath
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

Write-Host "=== EM Chess PC — VMProtect CLI Hardening ===" -ForegroundColor Cyan
Write-Host "VMProtect CLI: $vmpCli"

# 1. Boc engine\core_svc.bin (truoc khi pack portable EXE hoac boc rieng)
if (Test-Path $CoreBinary) {
    $coreIn = (Resolve-Path $CoreBinary).Path
    $coreOut = Join-Path (Resolve-Path $OutputDir).Path "core_svc.bin"
    $coreProj = Join-Path $env:TEMP "emchess_core_svc.vmp"
    Write-VmpProjectFile -ProjectPath $coreProj -InputFile $coreIn -OutputFile $coreOut -PackOutput $false

    Write-Host "`n[1/2] Dang boc core_svc.bin (Ultra + Anti-Debug + Memory Protection)..." -ForegroundColor Yellow
    & $vmpCli $coreIn $coreOut -pf $coreProj
    if ($LASTEXITCODE -ne 0) { throw "VMProtect that bai tren core_svc.bin (exit=$LASTEXITCODE)" }
    Remove-Item $coreProj -Force -ErrorAction SilentlyContinue
    Write-Host "  -> Da xuat: $coreOut" -ForegroundColor Green
} else {
    Write-Host "`n[1/2] Bo qua core_svc.bin (khong thay $CoreBinary)" -ForegroundColor DarkYellow
}

# 2. Boc release\EM-Chess-PC.exe
if (Test-Path $PortableExe) {
    $exeIn = (Resolve-Path $PortableExe).Path
    $exeOut = Join-Path (Resolve-Path $OutputDir).Path "EM-Chess-PC.exe"
    $exeProj = Join-Path $env:TEMP "emchess_portable.vmp"
    # Khong nen pack lai portable NSIS EXE (PackOutput=$false) de tranh hong overlay NSIS/Electron ASAR
    Write-VmpProjectFile -ProjectPath $exeProj -InputFile $exeIn -OutputFile $exeOut -PackOutput $false

    Write-Host "`n[2/2] Dang boc EM-Chess-PC.exe (Ultra + Anti-Debug + Memory Protection)..." -ForegroundColor Yellow
    & $vmpCli $exeIn $exeOut -pf $exeProj
    if ($LASTEXITCODE -ne 0) { throw "VMProtect that bai tren EM-Chess-PC.exe (exit=$LASTEXITCODE)" }
    Remove-Item $exeProj -Force -ErrorAction SilentlyContinue
    $hash = (Get-FileHash -Path $exeOut -Algorithm SHA256).Hash
    Write-Host "  -> Da xuat: $exeOut" -ForegroundColor Green
    Write-Host "  -> SHA256 : $hash" -ForegroundColor Gray
} else {
    Write-Host "`n[2/2] Khong thay $PortableExe. Hay chay 'npm run pack:win' truoc!" -ForegroundColor Red
    exit 1
}

Write-Host "`nHoan tat bao ve VMProtect!" -ForegroundColor Green
