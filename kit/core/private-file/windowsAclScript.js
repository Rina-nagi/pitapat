function windowsAclScript() {
  return String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $self = [Security.Principal.WindowsIdentity]::GetCurrent()
  [Console]::Out.WriteLine('VERSION' + [char]9 + '1')
  foreach ($encoded in $env:MOUSECREW_PRIVATE_PATHS.Split([char]10)) {
    $file = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
    $directory = [IO.Directory]::Exists($file)
    $info = if ($directory) { [IO.DirectoryInfo]::new($file) } else { [IO.FileInfo]::new($file) }
    $acl = $info.GetAccessControl()
    if ($env:MOUSECREW_PRIVATE_ACTION -eq 'protect-directory') {
      if (-not $directory) { throw 'Not a directory' }
      $fresh = [Security.AccessControl.DirectorySecurity]::new()
      $fresh.SetOwner($acl.GetOwner([Security.Principal.SecurityIdentifier]))
      $fresh.SetAccessRuleProtection($true, $false)
      foreach ($value in $env:MOUSECREW_PRIVATE_SIDS.Split([char]10)) {
        $sid = if ($value -eq 'CURRENT') { $self.User.Value } else { $value }
        $fresh.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit', [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
      }
      $info.SetAccessControl($fresh)
      $acl = $info.GetAccessControl()
    }
    if ($env:MOUSECREW_PRIVATE_ACTION -eq 'protect-file') {
      if ($directory) { throw 'Not a file' }
      $fresh = [Security.AccessControl.FileSecurity]::new()
      $fresh.SetOwner($self.User)
      $fresh.SetAccessRuleProtection($true, $false)
      foreach ($value in $env:MOUSECREW_PRIVATE_SIDS.Split([char]10)) {
        $sid = if ($value -eq 'CURRENT') { $self.User.Value } else { $value }
        $fresh.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow))
      }
      $info.SetAccessControl($fresh)
      $acl = $info.GetAccessControl()
    }
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    $count = if ($null -eq $raw.DiscretionaryAcl) { 0 } else { $raw.DiscretionaryAcl.Count }
    $tab = [string][char]9
    [Console]::Out.WriteLine('FILE' + $tab + $encoded)
    [Console]::Out.WriteLine('CURRENT' + $tab + $self.User.Value)
    [Console]::Out.WriteLine('OWNER' + $tab + $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value)
    [Console]::Out.WriteLine('DACL' + $tab + ($null -ne $raw.DiscretionaryAcl).ToString())
    [Console]::Out.WriteLine('PROTECTED' + $tab + $acl.AreAccessRulesProtected.ToString())
    [Console]::Out.WriteLine('COUNT' + $tab + $count.ToString())
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      [Console]::Out.WriteLine('ACE' + $tab + [string]$rule.AccessControlType + $tab + $rule.IdentityReference.Value + $tab + ([int]$rule.FileSystemRights).ToString() + $tab + $rule.IsInherited.ToString() + $tab + [string]$rule.InheritanceFlags + $tab + [string]$rule.PropagationFlags + $tab + [string]$rule.FileSystemRights)
    }
    [Console]::Out.WriteLine('END')
  }
} catch {
  [Console]::Error.WriteLine('Windows ACL operation failed')
  exit 1
}
`;
}

module.exports = windowsAclScript;
