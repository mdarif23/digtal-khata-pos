# Input directories are staged release artifacts. Signing keys remain outside.
param(
  [Parameter(Mandatory=$true)][string]$Stage,
  [Parameter(Mandatory=$true)][string]$PublicKey,
  [Parameter(Mandatory=$true)][string]$Output,
  [Parameter(Mandatory=$true)][int]$Version,
  [string]$SignerThumbprint,
  [switch]$TestOnly
)
$ErrorActionPreference='Stop'
if ($Version -lt 1 -or (Test-Path -LiteralPath $Output)) {throw 'Use a new version and output directory'}
if (!$TestOnly -and !$SignerThumbprint) {throw 'An approved Windows signing certificate is required'}
$work=(New-Item -ItemType Directory -Path $Output).FullName
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$node=(Get-Command node.exe).Source
$archiveArgs=@()
$cases=''
Add-Type -AssemblyName System.IO.Compression.FileSystem
foreach($role in @('counter','server','combined')) {
    $folder=Join-Path $Stage $role
    $artifact=Join-Path $Stage "$role.signed.json"
    & $node "$PSScriptRoot\..\release.mjs" verify $folder $role $Version $PublicKey $artifact
    if($LASTEXITCODE){throw 'Role package verification failed'}
    $zip=Join-Path $work "$role.zip"
    [System.IO.Compression.ZipFile]::CreateFromDirectory($folder,$zip)
    # Check actual ZIP entries too. A dependency may disappear or change between
    # verification and compression, even if CreateFromDirectory reports success.
    $inventory=(Get-Content -LiteralPath $artifact -Raw | ConvertFrom-Json).body.files
    $expected=[Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
    foreach($record in $inventory){$expected.Add($record.path,$record)}
    $payload=[IO.Compression.ZipFile]::OpenRead($zip)
    try{
        foreach($entry in $payload.Entries){
            if(!$entry.Name){continue}
            $path=$entry.FullName.Replace('\','/')
            if(!$expected.ContainsKey($path)){throw 'Unexpected ZIP member'}
            $record=$expected[$path]
            $inputStream=$entry.Open()
            try{$actual=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($inputStream))}
            finally{$inputStream.Dispose()}
            if($actual -ne $record.sha256 -or $entry.Length -ne $record.bytes){throw 'ZIP member integrity failure'}
            $null=$expected.Remove($path)
        }
        if($expected.Count){throw 'Missing ZIP members'}
    }finally{$payload.Dispose()}
    $digest=(Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
    $archiveArgs+="/resource:$zip,$role"
    $cases+='case "'+$role+'":return "'+$digest+'";'
}
$flag=if($TestOnly){'true'}else{'false'}
$source=Join-Path $work 'Release.cs'
Set-Content -LiteralPath $source -Encoding UTF8 -Value ('static class Release {public const string Version="'+$Version+'";public static readonly bool TestOnly='+$flag+';public static string Hash(string name){switch(name){'+$cases+'default:throw new System.Exception();}}}')
$exe=Join-Path $work "ezPos-Setup-$Version.exe"
& $compiler /nologo /target:winexe /platform:x64 /codepage:65001 /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll "/out:$exe" @archiveArgs "$PSScriptRoot\Setup.cs" $source
if($LASTEXITCODE){throw 'Windows setup compilation failed'}
if(!$TestOnly){
    $cert=Get-Item -LiteralPath "Cert:\CurrentUser\My\$SignerThumbprint"
    $signed=Set-AuthenticodeSignature -FilePath $exe -Certificate $cert -HashAlgorithm SHA256
    if($signed.Status -ne 'Valid'){throw 'Installer signature verification failed'}
}
if($TestOnly){
    # Inspect managed resource bytes without loading or launching installer code.
    $stream=[System.IO.File]::OpenRead($exe)
    $pe=[System.Reflection.PortableExecutable.PEReader]::new($stream)
    try {
        $metadata=[System.Reflection.Metadata.PEReaderExtensions]::GetMetadataReader($pe)
        $resources=$pe.GetSectionData($pe.PEHeaders.CorHeader.ResourcesDirectory.RelativeVirtualAddress)
        $verified=@()
        foreach($handle in $metadata.ManifestResources){
            $info=$metadata.GetManifestResource($handle)
            $name=$metadata.GetString($info.Name)
            if($name -notin @('counter','server','combined')){throw 'Unexpected resource'}
            $reader=$resources.GetReader([int]$info.Offset,$resources.Length-[int]$info.Offset)
            $length=$reader.ReadInt32()
            $bytes=$reader.ReadBytes($length)
            $hash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes))
            if($hash -ne (Get-FileHash -LiteralPath (Join-Path $work "$name.zip")).Hash){throw 'Embedded role mismatch'}
            $verified+=$name
        }
        if(($verified|Sort-Object -Unique).Count -ne 3){throw 'Incomplete installer'}
        Write-Output 'Three embedded roles verified statically. No installer execution.'
    }finally{$pe.Dispose();$stream.Dispose()}
}else{
    $verify=Start-Process -FilePath $exe -ArgumentList '--verify' -WindowStyle Hidden -PassThru -Wait
    if($verify.ExitCode -ne 0){throw 'Embedded package verification failed'}
}
Get-FileHash -LiteralPath $exe -Algorithm SHA256
