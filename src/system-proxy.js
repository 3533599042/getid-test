import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runPowerShell, utf8Base64 } from './windows.js';

const APPLY_VERIFY_ATTEMPTS = 3;
const APPLY_VERIFY_DELAY_MS = 800;
const REGISTRY_KEYS = ['ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL'];

function refreshScript() {
  return `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class QqChannelWinInetRefresh {
  [DllImport("wininet.dll", SetLastError = true)]
  public static extern bool InternetSetOption(IntPtr hInternet, int option, IntPtr buffer, int length);
}
'@
[QqChannelWinInetRefresh]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null
[QqChannelWinInetRefresh]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null
`;
}

function localProxyScript(port) {
  return `
$path = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
New-ItemProperty -Path $path -Name ProxyEnable -PropertyType DWord -Value 1 -Force | Out-Null
New-ItemProperty -Path $path -Name ProxyServer -PropertyType String -Value '127.0.0.1:${port}' -Force | Out-Null
${refreshScript()}
`;
}

function proxySnapshotValue(snapshot, name) {
  const entry = snapshot?.[name];
  if (!entry || entry.exists !== true) {
    return undefined;
  }
  return entry.value;
}

export function proxySnapshotMatchesLocal(snapshot, port) {
  const expectedServer = `127.0.0.1:${port}`;
  return (
    proxySnapshotValue(snapshot, 'ProxyEnable') === 1 &&
    proxySnapshotValue(snapshot, 'ProxyServer') === expectedServer
  );
}

function proxySnapshotEntryMatches(expected, actual, name) {
  const expectedEntry = expected?.[name];
  const actualEntry = actual?.[name];
  const expectedExists = expectedEntry?.exists === true;
  const actualExists = actualEntry?.exists === true;
  if (expectedExists !== actualExists) {
    return false;
  }
  if (!expectedExists) {
    return true;
  }
  return expectedEntry.value === actualEntry.value;
}

export function proxySnapshotsMatch(expected, actual) {
  return REGISTRY_KEYS.every((name) => proxySnapshotEntryMatches(expected, actual, name));
}

function proxySnapshotSummary(snapshot) {
  const enabled = proxySnapshotValue(snapshot, 'ProxyEnable');
  const server = proxySnapshotValue(snapshot, 'ProxyServer');
  return `ProxyEnable=${enabled === undefined ? '<missing>' : String(enabled)}, ProxyServer=${typeof server === 'string' ? server : '<missing>'}`;
}

async function captureProxySnapshot() {
  const output = await runPowerShell(`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$path = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
$item = Get-ItemProperty -Path $path
$result = [ordered]@{}
foreach ($name in @('ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL')) {
  $property = $item.PSObject.Properties[$name]
  if ($null -eq $property) {
    $result[$name] = @{ exists = $false; value = $null }
  } else {
    $result[$name] = @{ exists = $true; value = $property.Value }
  }
}
$result | ConvertTo-Json -Compress -Depth 4
`);
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new Error(`读取系统代理状态失败: ${error.message}`);
  }
}

async function captureStableProxySnapshot(matchesExpected) {
  const first = await captureProxySnapshot();
  if (!matchesExpected(first)) {
    return first;
  }
  await delay(APPLY_VERIFY_DELAY_MS);
  return captureProxySnapshot();
}

async function applyLocalProxyVerified(port) {
  let lastError = '';
  for (let attempt = 1; attempt <= APPLY_VERIFY_ATTEMPTS; attempt += 1) {
    try {
      await runPowerShell(localProxyScript(port));
      await delay(APPLY_VERIFY_DELAY_MS);
      try {
        const snapshot = await captureStableProxySnapshot((s) =>
          proxySnapshotMatchesLocal(s, port),
        );
        if (proxySnapshotMatchesLocal(snapshot, port)) {
          return;
        }
        lastError = `第 ${attempt} 次写入后的系统代理仍为 ${proxySnapshotSummary(snapshot)}`;
      } catch (readError) {
        lastError = `第 ${attempt} 次写入后无法读回系统代理: ${readError.message}`;
      }
    } catch (writeError) {
      lastError = `第 ${attempt} 次写入系统代理失败: ${writeError.message}`;
    }
    if (attempt < APPLY_VERIFY_ATTEMPTS) {
      await delay(APPLY_VERIFY_DELAY_MS);
    }
  }
  throw new Error(
    `系统代理未能稳定切换到 127.0.0.1:${port}，已尝试 ${APPLY_VERIFY_ATTEMPTS} 次；${lastError}`,
  );
}

async function restoreAndReadbackProxySnapshot(snapshot) {
  const encoded = utf8Base64(JSON.stringify(snapshot));
  const output = await runPowerShell(
    `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$path = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
$json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))
$state = $json | ConvertFrom-Json
foreach ($name in @('ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL')) {
  $entry = $state.$name
  if ($entry.exists) {
    $type = if ($name -eq 'ProxyEnable') { 'DWord' } else { 'String' }
    New-ItemProperty -Path $path -Name $name -PropertyType $type -Value $entry.value -Force | Out-Null
  } else {
    Remove-ItemProperty -Path $path -Name $name -ErrorAction SilentlyContinue
  }
}
${refreshScript()}
$item = Get-ItemProperty -Path $path
$result = [ordered]@{}
foreach ($name in @('ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL')) {
  $property = $item.PSObject.Properties[$name]
  if ($null -eq $property) {
    $result[$name] = @{ exists = $false; value = $null }
  } else {
    $result[$name] = @{ exists = $true; value = $property.Value }
  }
}
$result | ConvertTo-Json -Compress -Depth 4
`,
    10_000,
  );
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new Error(`恢复后读取系统代理状态失败: ${error.message}`);
  }
}

async function restoreProxySnapshotVerified(expected) {
  let lastError = '';
  for (let attempt = 1; attempt <= APPLY_VERIFY_ATTEMPTS; attempt += 1) {
    try {
      const snapshot = await restoreAndReadbackProxySnapshot(expected);
      if (proxySnapshotsMatch(expected, snapshot)) {
        return;
      }
      lastError = `第 ${attempt} 次恢复后的系统代理仍为 ${proxySnapshotSummary(snapshot)}`;
    } catch (error) {
      lastError = `第 ${attempt} 次恢复系统代理失败: ${error.message}`;
    }
    if (attempt < APPLY_VERIFY_ATTEMPTS) {
      await delay(350);
    }
  }
  throw new Error(`系统代理未能恢复到启动前状态，备份文件已保留以便重试；${lastError}`);
}

async function writeJsonAtomic(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(value, null, 2), 'utf8');
  await fs.rename(tempPath, filePath);
}

/**
 * Manage HKCU Internet Settings proxy with atomic backup & verified restore.
 */
export class SystemProxyManager {
  constructor(dataDir) {
    this.backupPath = path.join(dataDir, 'system-proxy-backup.json');
  }

  hasBackup() {
    return existsSync(this.backupPath);
  }

  async enable(port) {
    await this.recoverStale();
    const snapshot = await captureProxySnapshot();
    await writeJsonAtomic(this.backupPath, snapshot);
    try {
      await applyLocalProxyVerified(port);
    } catch (error) {
      try {
        await this.restore();
      } catch {
        // Keep backup if restore failed so user can retry cleanup.
      }
      throw error;
    }
  }

  async restore() {
    if (!existsSync(this.backupPath)) {
      return false;
    }
    const content = await fs.readFile(this.backupPath, 'utf8');
    let snapshot;
    try {
      snapshot = JSON.parse(content);
    } catch (error) {
      throw new Error(`代理备份格式无效: ${error.message}`);
    }
    await restoreProxySnapshotVerified(snapshot);
    await fs.unlink(this.backupPath);
    return true;
  }

  async recoverStale() {
    return this.restore();
  }
}
