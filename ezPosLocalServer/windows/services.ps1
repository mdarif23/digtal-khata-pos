# Offline administration from an elevated, trusted release workstation.
# Defaults to planning. Does not start services, delete data, or change trust.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('counter','server','combined')][string]$Role,
  [Parameter(Mandatory)][ValidateSet('install','repair','update','rollback','uninstall')][string]$Action,
  [Parameter(Mandatory)][ValidateRange(1,2147483647)][int]$Version,
  [string]$PgService='postgresql-x64-18',
  [string]$PublicKey,
  [string]$Manifest,
  [pscredential]$StoreAccount,
  [pscredential]$BridgeAccount,
  [string]$VerifiedBackup,
  [string]$InstalledManifest,
  [int]$BrowserPending=-1,
  [switch]$Apply
)
$ErrorActionPreference='Stop'
if($PgService -notmatch '^[a-zA-Z0-9_.-]+$'){throw 'Invalid PostgreSQL service name'}
$release=Join-Path $env:ProgramFiles "ezPos\releases\$Version-$Role"
$serviceHost=Join-Path $release 'ezpos-service.exe'
$plans=@()
if($Role -ne 'counter'){
  $plans+=@{Name='ezPosStore';Mode='store';Profile='.env';Account=$StoreAccount;Dependency=$PgService}
}
if($Role -ne 'server'){
  $dependency=if($Role -eq 'combined'){'ezPosStore'}else{$null}
  $plans+=@{Name='ezPosBridge';Mode='bridge';Profile='config.json';Account=$BridgeAccount;Dependency=$dependency}
}
if($Action -eq 'uninstall'){[array]::Reverse($plans)}
foreach($plan in $plans){
  [pscustomobject]@{Action=$Action;Name=$plan.Name;Dependency=$plan.Dependency;Root=$release;Start='Automatic';Recovery='15s, 60s, then stop'}
}
if(!$Apply){return}
if(!$PublicKey -or !$Manifest){throw 'Supply the pinned key and signed manifest'}
if(!(Test-Path -LiteralPath $serviceHost)){throw 'Stage the verified, unchanged version in Program Files first.'}
$node=(Get-Command node.exe -CommandType Application).Source
& $node "$PSScriptRoot\..\release.mjs" verify $release $Role $Version $PublicKey $Manifest
if($LASTEXITCODE){throw 'Invalid release inventory'}
# Reject writeable shared profiles before touching service registrations.
function Test-ProfileProtection {
  param([string]$ProfilePath)
  $item=Get-Item -LiteralPath $ProfilePath -Force
  if($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint){throw 'Use a local, protected profile without links.'}
  $acl=Get-Acl -LiteralPath $ProfilePath
  $broad=@('S-1-1-0','S-1-5-11','S-1-5-32-545','S-1-5-32-546')
  foreach($rule in $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])){
    if($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -notin $broad){continue}
    $risk=[System.Security.AccessControl.FileSystemRights]'ReadData, WriteData, AppendData, Delete, ChangePermissions, TakeOwnership'
    if($rule.FileSystemRights -band $risk){throw 'Restrict the profile and its credential files to the intended service account and administrators.'}
  }
}
$previous=@()
foreach($plan in $plans){
  $name=$plan.Name
  $dir=Join-Path $env:ProgramData "ezPos\$name"
  if(!(Test-Path -LiteralPath (Join-Path $dir $plan.Profile) -PathType Leaf)){throw "Missing protected profile for $name"}
  if($name -eq 'ezPosBridge' -and !(Test-Path -LiteralPath (Join-Path $dir 'credentials.json'))){throw 'Pair the bridge under its service account first.'}
  Test-ProfileProtection -ProfilePath $dir
  Test-ProfileProtection -ProfilePath (Join-Path $dir $plan.Profile)
  if($name -eq 'ezPosBridge'){Test-ProfileProtection -ProfilePath (Join-Path $dir 'credentials.json')}
  $svc=Get-CimInstance -ClassName Win32_Service -Filter "Name='$name'"
  if($Action -eq 'install'){
    if($svc -or !$plan.Account){throw 'Installation requires an unused name and a dedicated credential.'}
    if($plan.Account.UserName -match '(?i)(LocalSystem|SYSTEM|Administrator|LocalService|NetworkService)$'){throw 'Use a dedicated service account.'}
    if($Role -eq 'combined' -and $StoreAccount.UserName -eq $BridgeAccount.UserName){throw 'Use different accounts.'}
    if($name -eq 'ezPosStore'){Get-Service -Name $PgService -ErrorAction Stop | Out-Null}
  }else{
    if(!$svc -or $svc.State -ne 'Stopped'){throw 'Stop checkout and both services before maintenance.'}
    $prefix=[regex]::Escape((Join-Path $env:ProgramFiles 'ezPos\releases\'))
    if($svc.PathName -notmatch ('^"'+$prefix+'([0-9]+)-'+$Role+'\\ezpos-service\.exe" '+$plan.Mode+'$')){throw 'Service ownership or role mismatch.'}
    $old=[int]$Matches[1]
    if($Action -eq 'rollback'){
      if(!$InstalledManifest -or $Version -ge $old){throw 'Supply the currently installed manifest and specify an earlier compatible release.'}
      $installedRoot=Join-Path $env:ProgramFiles "ezPos\releases\$old-$Role"
      & $node "$PSScriptRoot\..\release.mjs" verify-rollback $release $Role $Version $PublicKey $Manifest $installedRoot $old $InstalledManifest
      if($LASTEXITCODE){throw 'Cannot verify both signed releases for rollback.'}
    }elseif(($Action -eq 'update' -and $Version -le $old) -or ($Action -ne 'update' -and $Version -ne $old)){throw 'Version mismatch or downgrade.'}
    $previous+=@{Name=$name;Binary=$svc.PathName}
  }
}
if($Action -eq 'repair'){Write-Output 'Current inventory verified. No profiles changed.';return}
if($Action -in @('uninstall','update','rollback')){
  if($BrowserPending -ne 0 -or !$VerifiedBackup){throw 'Reconcile all browsers and supply a verified backup first.'}
  & $node "$PSScriptRoot\..\maintenance.mjs" $VerifiedBackup
  if($LASTEXITCODE){throw 'Reconcile receipts, hardware, shifts and backup keys first.'}
}
function Invoke-ServiceChange {
  param([string[]]$Options)
  & "$env:SystemRoot\System32\sc.exe" @Options
  if($LASTEXITCODE){throw 'Service configuration failed. Leave checkout stopped.'}
}
try{
  foreach($plan in $plans){
    $name=$plan.Name
    $binary='"'+$serviceHost+'" '+$plan.Mode
    if($Action -eq 'uninstall'){Invoke-ServiceChange -Options @('delete',$name);continue}
    if($Action -eq 'install'){
      $options=@{Name=$name;BinaryPathName=$binary;StartupType='Automatic';Credential=$plan.Account}
      if($plan.Dependency){$options.DependsOn=@($plan.Dependency)}
      New-Service @options | Out-Null
    }else{Invoke-ServiceChange -Options @('config',$name,'binPath=',$binary)}
    Invoke-ServiceChange -Options @('failure',$name,'reset=','86400','actions=','restart/15000/restart/60000/none/0')
  }
}catch{
  if($Action -in @('update','rollback')){
    foreach($oldService in $previous){Invoke-ServiceChange -Options @('config',$oldService.Name,'binPath=',$oldService.Binary)}
  }
  throw
}
Write-Output 'Configuration complete. Services remain stopped. Verify identities, schema and backups before starting.'
