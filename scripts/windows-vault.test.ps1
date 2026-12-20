# Exercise Windows' actual Authenticode verifier without an Azure login or a signing key.
. "$PSScriptRoot/windows-vault.ps1"

function Assert-Rejected([string] $Path, [string] $Reason) {
    try {
        Assert-VaultSignature $Path
    } catch {
        if ($_.Exception.Message -notlike "$Reason*") { throw }
        return
    }
    throw "Expected verification to reject $Path"
}

# GitHub's Windows image ships signed Node and PowerShell binaries.
$fixture = @((Get-Command node.exe).Source, "$PSHOME/pwsh.exe") | Where-Object {
    $sig = Get-AuthenticodeSignature -LiteralPath $_
    $sig.Status -eq 'Valid' -and $sig.SignatureType -eq 'Authenticode' -and $sig.TimeStamperCertificate
} | Select-Object -First 1
if (-not $fixture) { throw 'Missing a signed, timestamped executable on this runner' }

$env:WINDOWS_PUBLISHER_SHA256 = '0' * 64
Assert-Rejected $fixture 'Unexpected Windows publisher'
$subject = (Get-AuthenticodeSignature -LiteralPath $fixture).SignerCertificate.SubjectName.RawData
$env:WINDOWS_PUBLISHER_SHA256 = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($subject)).ToLowerInvariant()
Assert-VaultSignature $fixture

$copy = Join-Path $env:RUNNER_TEMP 'vault-signature-test.exe'
try {
    $bytes = [IO.File]::ReadAllBytes($fixture)
    # Corrupt the copied file while retaining its embedded signature.
    $bytes[70] = $bytes[70] -bxor 1
    [IO.File]::WriteAllBytes($copy, $bytes)
    Assert-Rejected $copy 'Expected a valid embedded Authenticode signature'
} finally {
    Remove-Item -LiteralPath $copy -Force -ErrorAction SilentlyContinue
}
Write-Host 'Windows rejected the unexpected publisher and tampered executable.'
