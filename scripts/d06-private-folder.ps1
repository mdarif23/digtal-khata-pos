# The Node harness creates an empty, randomly named directory beside the checkout.
# Restrict only that directory before writing any bytes. Never change a parent ACL.
param(
  [Parameter(Mandatory)][ValidateSet('protect','verify')][string] $Action,
  [Parameter(Mandatory)][ValidatePattern('^D06-private-[a-zA-Z0-9]{6}$')][string] $Name
)
$ErrorActionPreference = 'Stop'
$lab = Get-Item -LiteralPath (Join-Path $PSScriptRoot '..\..\lab')
$dir = Get-Item -LiteralPath (Join-Path $lab.FullName $Name)
foreach ($item in @($lab,$dir)) {
  if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Expected a local lab directory'
  }
}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($Action -eq 'protect') {
  if (Get-ChildItem -Force -LiteralPath $dir.FullName) { throw 'Expected a new empty directory' }
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  $dir.SetAccessControl($acl)
}
$acl = $dir.GetAccessControl()
$rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or
    $rules[0].IdentityReference.Value -ne $sid.Value -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
    $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or
    $rules[0].PropagationFlags -ne 'None') { throw 'Private lab access check failed' }
foreach ($child in @('inbox','issuer.pem','inbox\artifact.bin','inbox\ticket.json','decision.json')) {
  $path = Join-Path $dir.FullName $child
  if (!(Test-Path -LiteralPath $path)) { continue }
  $entry = Get-Item -Force -LiteralPath $path
  if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked lab entry' }
  $permissions = $entry.GetAccessControl().GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
  if ($permissions.Count -ne 1 -or !$permissions[0].IsInherited -or
      $permissions[0].IdentityReference.Value -ne $sid.Value -or
      $permissions[0].AccessControlType -ne 'Allow') { throw 'Unexpected lab entry permissions' }
}
