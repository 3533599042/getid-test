import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function utf8Base64(value) {
  return Buffer.from(String(value), 'utf8').toString('base64');
}

function encodeUtf16LeBase64(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function wrapPowerShellScript(script) {
  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
try {
  & {
${script}
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;
}

function powershellPath() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * Execute a PowerShell script hidden with UTF-16LE EncodedCommand.
 */
export async function runPowerShell(script, timeoutMs = 30_000) {
  const encoded = encodeUtf16LeBase64(wrapPowerShellScript(script));
  try {
    const { stdout } = await execFileAsync(
      powershellPath(),
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-OutputFormat',
        'Text',
        '-EncodedCommand',
        encoded,
      ],
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      },
    );
    return stdout.replace(/^\uFEFF/, '').trim();
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
    if (stderr) {
      throw new Error(stderr);
    }
    throw new Error(`PowerShell 执行失败: ${error?.message || String(error)}`);
  }
}

/**
 * Open a local dashboard URL in the user's default browser without blocking Node.
 */
export function openUrlInBrowser(url) {
  try {
    const child = spawn('cmd.exe', ['/c', 'start', '""', url], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {
    // Ignore browser launch errors; the URL is printed to stdout.
  }
}
