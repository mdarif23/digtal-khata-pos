# Read-only check of one independently reviewed release file. No signing or publishing.
# Requires PowerShell 7 on an isolated Windows verifier. Supply only public pins.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('Windows','AndroidDirect','AndroidPlayDelivery')][string]$Channel,
  [Parameter(Mandatory)][string]$File,
  [Parameter(Mandatory)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$FileSha256,
  [Parameter(Mandatory)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$SignerSha256,
  [string]$SignTool,
  [string]$BuildTools,
  [string]$Java,
  [int]$VersionCode
)
$ErrorActionPreference = 'Stop'
$inputFile = Get-Item -LiteralPath $File
if ($inputFile.PSIsContainer -or ($inputFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  throw 'Expected a regular signed file'
}
$path = $inputFile.FullName
function Assert-ReviewedBytes {
  if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $FileSha256) {
    throw 'Reviewed file digest mismatch'
  }
}
Assert-ReviewedBytes
if ($Channel -eq 'Windows') {
  if ($inputFile.Extension -ne '.exe') { throw 'Expected an EXE' }
  $signature = Get-AuthenticodeSignature -LiteralPath $path
  if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
      !$signature.TimeStamperCertificate -or !$signature.SignerCertificate) {
    throw 'Missing trusted Windows signature or timestamp'
  }
  $leaf = $signature.SignerCertificate
  if ($leaf.Subject -match 'LAB ONLY' -or $leaf.GetCertHashString([Security.Cryptography.HashAlgorithmName]::SHA256) -ne $SignerSha256) {
    throw 'Unexpected Windows signing certificate'
  }
  $sdk = (Get-Item -LiteralPath $SignTool).FullName
  & $sdk verify /pa /all /tw /v $path | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'SignTool returned warnings or errors' }
} else {
  if ($inputFile.Extension -ne '.apk' -or $VersionCode -lt 1) {
    throw 'Expected an APK and its independently approved version code'
  }
  $bt = (Get-Item -LiteralPath $BuildTools).FullName
  $jdk = (Get-Item -LiteralPath $Java).FullName
  $result = & $jdk -jar (Join-Path $bt 'lib/apksigner.jar') verify --verbose --print-certs -Werr $path
  if ($LASTEXITCODE -ne 0) { throw 'Rejected APK signature' }
  $pins = @($result | Select-String '^Signer #\d+ certificate SHA-256 digest: ([a-fA-F0-9]{64})$')
  if ($pins.Count -ne 1 -or $pins[0].Matches[0].Groups[1].Value -ne $SignerSha256 -or
      ($result -match 'certificate DN: .*?(Android Debug|LAB ONLY)')) {
    throw 'Unexpected APK signer or lab certificate'
  }
  foreach ($scheme in 'v2','v3') {
    $line = "Verified using $scheme scheme (APK Signature Scheme " + $scheme + '): true'
    if ($result -notcontains $line) { throw "Missing APK signature scheme $scheme" }
  }
  & (Join-Path $bt 'zipalign.exe') -c -P 16 4 $path | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'APK alignment check failed' }
  $aapt = Join-Path $bt 'aapt.exe'
  $badging = & $aapt dump badging $path
  $identity = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'd01-identity.json') -Raw | ConvertFrom-Json
  $package = $identity.androidId
  if ($LASTEXITCODE -ne 0 -or $package -ne 'com.ezpos.mobile' -or
      !$badging[0].StartsWith("package: name='$package' versionCode='$VersionCode' ") -or
      ($badging -match '^application-debuggable|^application-label.*Lab') -or
      !($badging -match "^native-code: .*'arm64-v8a'")) {
    throw 'Unexpected package, version, ABI or debug settings'
  }
  $manifest = & $aapt dump xmltree $path AndroidManifest.xml
  if ($LASTEXITCODE -ne 0 -or !($manifest -match 'android:allowBackup.*\)0x0$') -or
      ($manifest -match 'android:(usesCleartextTraffic|debuggable|testOnly).*\)0xffffffff')) {
    throw 'Unexpected manifest policy'
  }
}
Assert-ReviewedBytes
[pscustomobject]@{
  Channel = $Channel
  FileSha256 = $FileSha256
  SignerSha256 = $SignerSha256
  SignatureChecked = $true
  Distribution = 'hold'
}
