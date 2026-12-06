// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';

function windowsRoot(): string {
  return process.env['SystemRoot'] ?? 'C:\\Windows';
}

function realIfExists(candidate: string): string {
  return fs.existsSync(candidate) ? fs.realpathSync.native(candidate) : candidate;
}

/**
 * Absolute path of a Windows system binary under `%SystemRoot%\System32` (`SC-CMD-02`): system tools are
 * NEVER resolved via `PATH` or the current directory, so a repository cannot plant its own `taskkill.exe`.
 */
export function resolveSystem32Exe(exeName: string): string {
  return realIfExists(path.win32.join(windowsRoot(), 'System32', exeName));
}

/** Absolute path of Windows PowerShell 5.1 (`-Command` is used only with integer-validated input). */
export function resolveWindowsPowerShellExe(): string {
  return realIfExists(path.win32.join(windowsRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
}
