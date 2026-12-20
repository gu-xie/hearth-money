# Shared by the release job and the unprivileged Windows CI check.
$ErrorActionPreference = 'Stop'

function Assert-VaultSignature([string] $Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode') {
        throw "Expected a valid embedded Authenticode signature on $Path ($($signature.Status))"
    }
    if (-not $signature.TimeStamperCertificate) {
        throw "Missing Authenticode timestamp on $Path"
    }

    # Pin the DER-encoded X.500 subject across Azure certificate rotations.
    $subject = $signature.SignerCertificate.SubjectName.RawData
    $digest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($subject))
    if ($env:WINDOWS_PUBLISHER_SHA256 -ne $digest) {
        throw "Unexpected Windows publisher on $Path"
    }
    Write-Host "Verified timestamped Authenticode signature and publisher on $Path"
}

function Invoke-VaultSmokeTest([string] $Path, [string] $Version) {
    $output = Join-Path $env:RUNNER_TEMP 'hearth-vault-smoke.txt'
    Remove-Item -Force $output -ErrorAction SilentlyContinue
    $proc = Start-Process -FilePath $Path -ArgumentList '--smoke-test' -Wait -PassThru -NoNewWindow -RedirectStandardOutput $output
    if ($proc.ExitCode -ne 0 -or (Get-Content -Raw $output).Trim() -ne "hearth-vault $Version ok") {
        throw "Vault $Version smoke test failed for $Path (exit $($proc.ExitCode))"
    }
    Write-Host "Vault $Version smoke test passed for $Path"
}

function New-VaultInstaller([string] $Version) {
    $binary = (Resolve-Path 'dist-vault-stage/hearth-vault.exe').Path
    Assert-VaultSignature $binary
    Invoke-VaultSmokeTest $binary $Version

    $compiler = (Get-Command iscc.exe -ErrorAction SilentlyContinue)?.Source
    if (-not $compiler) { $compiler = 'C:\Program Files (x86)\Inno Setup 6\ISCC.exe' }
    $icon = (Resolve-Path 'crates/vault-agent/assets/hearth-vault.ico').Path
    $out = (New-Item -ItemType Directory -Path 'dist-vault' -Force).FullName
    & $compiler "/DAppVersion=$Version" "/DBinaryPath=$binary" "/DIconPath=$icon" "/DOutputDir=$out" 'scripts/hearth-vault.iss'
    if ($LASTEXITCODE -ne 0) { throw 'Inno Setup installer build failed' }
    $setup = (Resolve-Path "$out/Hearth-Vault-$Version-x64-setup.exe").Path
    "installer=$setup" >> $env:GITHUB_OUTPUT
}

function Test-VaultDistribution([string] $Version) {
    $setup = (Resolve-Path "dist-vault/Hearth-Vault-$Version-x64-setup.exe").Path
    Assert-VaultSignature $setup
    $binary = 'dist-vault-stage/hearth-vault.exe'
    Assert-VaultSignature $binary
    $expected = (Get-FileHash -Algorithm SHA256 -LiteralPath $binary).Hash

    # Exercise the actual per-user installer without starting the tray app.
    $install = Join-Path $env:RUNNER_TEMP 'Installed Hearth Vault'
    $arguments = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/NOICONS', '/TASKS=""', "/DIR=""$install""")
    $proc = Start-Process -FilePath $setup -ArgumentList $arguments -Wait -PassThru
    if ($proc.ExitCode -ne 0) { throw "Vault installation failed (exit $($proc.ExitCode))" }
    $installed = Join-Path $install 'hearth-vault.exe'
    if ((Get-FileHash -LiteralPath $installed).Hash -ne $expected) {
        throw 'The installer did not install the signed Vault executable'
    }
    Assert-VaultSignature $installed
    Invoke-VaultSmokeTest $installed $Version

    $zip = "dist-vault/hearth-vault-v$Version-x86_64-pc-windows-msvc.zip"
    Compress-Archive -LiteralPath $binary -DestinationPath $zip
    $portable = Join-Path $env:RUNNER_TEMP 'Portable Hearth Vault'
    Expand-Archive -LiteralPath $zip -DestinationPath $portable
    if ((Get-FileHash -LiteralPath "$portable/hearth-vault.exe").Hash -ne $expected) {
        throw 'The ZIP does not contain the signed Vault executable'
    }
    # The existing Vault updater adds its own Ed25519 signature to these bytes.
    Copy-Item -LiteralPath $binary -Destination 'dist-vault/windows-x64.update'
    if ((Get-FileHash -LiteralPath 'dist-vault/windows-x64.update').Hash -ne $expected) {
        throw 'The updater payload differs from the signed Vault executable'
    }
    Write-Host 'The installed, portable and update files contain the same signed executable.'
}
