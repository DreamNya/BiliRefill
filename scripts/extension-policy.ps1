[CmdletBinding()]
param(
    [ValidateSet('Add', 'Remove')] [string]$Action,
    [ValidateSet('Edge', 'Chrome')] [string]$Browser = 'Edge',
    [ValidateSet('User', 'Machine')] [string]$Scope = 'Machine',
    [switch]$Dev,
    [switch]$Release,
    [switch]$Both,
    [string]$ExpectedSid,
    [string]$ExpectedId
)

$ErrorActionPreference = 'Stop'
if (!$Action) { throw '请指定 -Action Add 或 -Action Remove。' }
if (($Dev -and $Release) -or ($Both -and ($Dev -or $Release))) {
    throw '-Dev、-Release 和 -Both 只能选择一个。'
}
# 未指定单个版本时默认处理两个版本。
$Both = -not ($Dev -or $Release)
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($ExpectedSid -and $identity.User.Value -ne $ExpectedSid) {
    throw '提权后账户发生变化，已停止写入。'
}

# 提权后只接收已选定的 ID，不再运行项目中的 Node 脚本。
if ($ExpectedSid) {
    $ids = @($ExpectedId -split ',')
} else {
    $json = & node "$PSScriptRoot\extension-id.mjs" --json
    if ($LASTEXITCODE -ne 0) { throw '读取扩展 ID 失败。' }
    $config = $json | ConvertFrom-Json
    $ids = @(
        if (-not $Dev) { $config.githubId }
        if (-not $Release) { $config.devId }
    )
}
$expectedCount = if ($Both) { 2 } else { 1 }
if ($ids.Count -ne $expectedCount) { throw '扩展 ID 数量不符。' }
foreach ($id in $ids) {
    if ($id -isnot [string] -or $id -cnotmatch '\A[a-p]{32}\z') {
        throw '扩展 ID 必须是 32 个 a 到 p 的小写字母。'
    }
}

$vendor = if ($Browser -eq 'Edge') { 'Microsoft\Edge' } else { 'Google\Chrome' }
$path = "Software\Policies\$vendor\ExtensionInstallAllowlist"
$hives = [ordered]@{
    HKLM = [Microsoft.Win32.Registry]::LocalMachine
    HKCU = [Microsoft.Win32.Registry]::CurrentUser
}
$target = if ($Scope -eq 'Machine') { 'HKLM' } else { 'HKCU' }
$hive = $hives[$target]

function Get-AllowlistEntries($key) {
    if ($null -eq $key) { return }
    foreach ($name in $key.GetValueNames()) {
        if ($name -cmatch '^[1-9][0-9]*$' -and $key.GetValueKind($name) -eq 'String') {
            [pscustomobject]@{ Slot = $name; Id = $key.GetValue($name) }
        }
    }
}

function Read-Allowlist($base) {
    $key = $base.OpenSubKey($path)
    if ($null -eq $key) { return }
    try { Get-AllowlistEntries $key } finally { $key.Dispose() }
}

# 同名列表通常由整机策略优先，不能只读回刚写入的范围就认定浏览器已采纳。
$lists = @{}
foreach ($label in $hives.Keys) {
    $lists[$label] = @(Read-Allowlist $hives[$label])
}
if ($lists.HKLM.Count -gt 0 -and $target -eq 'HKCU') {
    $missing = @($ids | Where-Object { $lists.HKLM.Id -cnotcontains $_ })
    if ($missing.Count) {
        Write-Warning '已存在 HKLM 允许列表，HKCU 可能被覆盖。省略 -Scope User 即操作整机列表。'
    }
}

$adding = $Action -eq 'Add'
$pending = @($ids | Where-Object { ($lists[$target].Id -ccontains $_) -ne $adding })
if (!$pending.Count) { Write-Host "$target 无需修改。"; return }
Write-Host "$Action $target\$path $($pending -join ', ')"
if ($target -eq 'HKLM') { Write-Warning '此操作影响本机所有 Windows 用户。' }
if ($adding) {
    Write-Warning '仅添加允许列表例外。浏览器可能显示由组织管理，仍可能限制商店外 CRX。'
    if ($Browser -eq 'Edge') { Write-Warning '允许列表不会关闭 Edge 的开发人员模式扩展通知。' }
}

$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    if ($ExpectedSid) { throw '未获得管理员权限。' }
    $arguments = @('-NoProfile', '-File', ('"' + $PSCommandPath + '"'), '-Action', $Action,
        '-Browser', $Browser, '-Scope', $Scope, '-ExpectedSid', $identity.User.Value, '-ExpectedId', ($ids -join ','))
    if ($Dev) { $arguments += '-Dev' }
    if ($Release) { $arguments += '-Release' }
    if ($Both) { $arguments += '-Both' }
    $child = Start-Process -FilePath "$PSHOME\powershell.exe" -ArgumentList $arguments -Verb RunAs -WindowStyle Hidden -Wait -PassThru
    if ($child.ExitCode -ne 0) {
        throw '写入失败。请使用同一账户的管理员终端重试以查看具体错误。'
    }
} else {
    $key = if ($adding) { $hive.CreateSubKey($path) } else { $hive.OpenSubKey($path, $true) }
    if ($null -eq $key) { throw '策略项已变化，请重新查询。' }
    try {
        foreach ($id in $pending) {
            $matchesForId = @(Get-AllowlistEntries $key | Where-Object { $_.Id -ceq $id })
            if ($adding) {
                if ($matchesForId.Count) { continue }
                $slot = 1
                $names = $key.GetValueNames()
                while ($names -contains "$slot") { $slot++ }
                $key.SetValue("$slot", $id, [Microsoft.Win32.RegistryValueKind]::String)
            } else {
                foreach ($entry in $matchesForId) {
                    if ($key.GetValue($entry.Slot) -ceq $id) { $key.DeleteValue($entry.Slot) }
                }
            }
        }
    } finally {
        $key.Dispose()
    }
}

$after = @(Read-Allowlist $hive)
foreach ($id in $ids) {
    if (($after.Id -ccontains $id) -ne $adding) { throw "$target 回读校验失败：$id" }
}
Write-Host "$target 回读校验通过。请在 $($Browser.ToLowerInvariant())://policy 重新加载并检查浏览器实际采用的列表。"
