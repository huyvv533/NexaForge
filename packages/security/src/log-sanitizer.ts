import os from 'node:os';
import path from 'node:path';
import { isContainedPath, stripWindowsExtendedPrefix } from './path-guard.js';

const OSC_SEQUENCE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DCS_SOS_PM_APC_RE = /\x1b[PX^_][\s\S]*?(?:\x07|\x1b\\)/g;
const CSI_SEQUENCE_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ESC_TWO_BYTE_RE = /\x1b[@-Z\\-_]/g;
const BARE_ESC_RE = /\x1b/g;
const C0_EXCEPT_TAB_LF_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const C1_CONTROLS_RE = /[\u0080-\u009F]/g;
const BIDI_CONTROL_RE = /[\u061C\u202A-\u202E\u2066-\u2069]/g;

export function stripControlSequences(text: string): string {
  if (text.length === 0) {
    return '';
  }

  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '')
    .replace(OSC_SEQUENCE_RE, '')
    .replace(DCS_SOS_PM_APC_RE, '')
    .replace(CSI_SEQUENCE_RE, '')
    .replace(ESC_TWO_BYTE_RE, '')
    .replace(BARE_ESC_RE, '')
    .replace(C0_EXCEPT_TAB_LF_RE, '')
    .replace(C1_CONTROLS_RE, '')
    .replace(BIDI_CONTROL_RE, (ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return `<U+${code.toString(16).toUpperCase().padStart(4, '0')}>`;
    });
}

export function normalizeDisplayPath(
  filePath: string,
  opts: { readonly repoRoot?: string; readonly homeDir?: string; readonly platform?: NodeJS.Platform } = {},
): string {
  const platform = opts.platform ?? process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const clean = stripWindowsExtendedPrefix(filePath);

  if (opts.repoRoot) {
    const cleanRepo = stripWindowsExtendedPrefix(opts.repoRoot);
    if (isContainedPath(cleanRepo, clean, platform)) {
      const rel = pathMod.relative(cleanRepo, clean).replace(/\\/g, '/');
      return rel.length === 0 ? '.' : rel;
    }
  }

  const home = stripWindowsExtendedPrefix(opts.homeDir ?? os.homedir());
  if (home.length > 0 && isContainedPath(home, clean, platform)) {
    const relHome = pathMod.relative(home, clean).replace(/\\/g, '/');
    return relHome.length === 0 ? '~' : `~/${relHome}`;
  }

  return clean.replace(/\\/g, '/');
}
