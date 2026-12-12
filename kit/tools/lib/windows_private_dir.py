import base64
import os
import subprocess

from lib.contractlib import ToolError

SYSTEM_SID = 'S-1-5-18'
ADMINISTRATORS_SID = 'S-1-5-32-544'
FULL_CONTROL = 2032127
INHERIT_DOWN = 'ContainerInherit, ObjectInherit'
TARGET_ENV = 'MOUSECREW_PRIVATE_DIR'
SECONDS = 30

# 和 kit/core/private-file/privateFileSids.js 认同一组：当前用户、SYSTEM、Administrators。
PROTECT_SCRIPT = r'''
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $self = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $info = [IO.DirectoryInfo]::new($env:MOUSECREW_PRIVATE_DIR)
  $old = $info.GetAccessControl()
  $owner = $old.GetOwner([Security.Principal.SecurityIdentifier])
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($owner)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in @($self.Value, 'S-1-5-18', 'S-1-5-32-544')) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit', [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
  }
  $info.SetAccessControl($acl)
  $check = [IO.DirectoryInfo]::new($env:MOUSECREW_PRIVATE_DIR).GetAccessControl()
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($check.GetSecurityDescriptorBinaryForm(), 0)
  $tab = [string][char]9
  [Console]::Out.WriteLine('CURRENT' + $tab + $self.Value)
  [Console]::Out.WriteLine('OLDOWNER' + $tab + $owner.Value)
  [Console]::Out.WriteLine('OWNER' + $tab + $check.GetOwner([Security.Principal.SecurityIdentifier]).Value)
  [Console]::Out.WriteLine('DACL' + $tab + ($null -ne $raw.DiscretionaryAcl).ToString())
  [Console]::Out.WriteLine('PROTECTED' + $tab + $check.AreAccessRulesProtected.ToString())
  [Console]::Out.WriteLine('COUNT' + $tab + $raw.DiscretionaryAcl.Count.ToString())
  foreach ($rule in $check.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    [Console]::Out.WriteLine('RULE' + $tab + $rule.IdentityReference.Value + $tab + [string]$rule.AccessControlType + $tab + ([int]$rule.FileSystemRights).ToString() + $tab + $rule.IsInherited.ToString() + $tab + [string]$rule.InheritanceFlags + $tab + [string]$rule.PropagationFlags)
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
'''


def run_protect(directory):
    system_root = os.environ.get('SystemRoot') or os.environ.get('WINDIR')
    if not system_root:
        raise ToolError('test-run：没有 SystemRoot，找不到 PowerShell 来把现场设成私密')
    powershell = os.path.join(system_root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    encoded = base64.b64encode(PROTECT_SCRIPT.encode('utf-16-le')).decode('ascii')
    env = {'SystemRoot': system_root, TARGET_ENV: directory}
    try:
        done = subprocess.run(
            [powershell, '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
            env=env, capture_output=True, timeout=SECONDS,
            creationflags=subprocess.CREATE_NO_WINDOW)
    except subprocess.TimeoutExpired:
        raise ToolError('test-run：把现场 %s 设成私密超过 %d 秒没做完' % (directory, SECONDS)) from None
    except OSError as error:
        raise ToolError('test-run：起不了 PowerShell 来把现场设成私密：%s' % error) from None
    if done.returncode != 0:
        message = done.stderr.decode('utf-8', 'replace').strip().splitlines()
        raise ToolError('test-run：把现场 %s 设成私密失败：%s' % (directory, message[-1] if message else '退出码 %d' % done.returncode))
    return done.stdout.decode('utf-8', 'replace')


def acl_problem(readback):
    lines = [line.split('\t') for line in readback.strip().splitlines()]
    fields = {line[0]: line[1] for line in lines if line[0] != 'RULE' and len(line) == 2}
    rules = [line[1:] for line in lines if line[0] == 'RULE']
    current = fields.get('CURRENT')
    if not current:
        return '读不出当前用户'
    if fields.get('OWNER') != fields.get('OLDOWNER'):
        return '所有者从 %s 变成了 %s' % (fields.get('OLDOWNER'), fields.get('OWNER'))
    if fields.get('DACL') != 'True':
        return '没有权限表'
    if fields.get('PROTECTED') != 'True':
        return '还在继承上一层的权限'
    trusted = {current, SYSTEM_SID, ADMINISTRATORS_SID}
    if fields.get('COUNT') != str(len(rules)):
        return '权限表有 %s 条，能读成规则的只有 %d 条' % (fields.get('COUNT'), len(rules))
    sids = [rule[0] for rule in rules if rule]
    if sorted(sids) != sorted(trusted):
        return '身份不是当前用户、SYSTEM、Administrators 各一条：%s' % '、'.join(sids)
    for rule in rules:
        if len(rule) != 6:
            return '读不懂这一条规则：%s' % ' '.join(rule)
        sid, kind, mask, inherited, inheritance, propagation = rule
        if kind != 'Allow' or mask != str(FULL_CONTROL):
            return '%s 不是完全控制（%s %s）' % (sid, kind, mask)
        if inherited != 'False':
            return '%s 是继承来的' % sid
        if inheritance != INHERIT_DOWN or propagation != 'None':
            return '%s 没有往下继承到子目录和文件（%s / %s）' % (sid, inheritance, propagation)
    return None


def make_private_dir(directory):
    readback = run_protect(directory)
    problem = acl_problem(readback)
    if problem is not None:
        raise ToolError('test-run：现场 %s 没设成私密：%s' % (directory, problem))
