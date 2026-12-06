/**
 * Apache-2.0 — Clean zero-bloat human table & JSON output formatters for @nexaforge/cli
 */
import type { NexaError } from '@nexaforge/contracts';
import { redactString, stripControlSequences } from '@nexaforge/security';

export interface CliIo {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function createDefaultCliIo(): CliIo {
  return {
    stdout: (chunk: string) => {
      process.stdout.write(chunk);
    },
    stderr: (chunk: string) => {
      process.stderr.write(chunk);
    },
    cwd: process.cwd(),
    env: process.env,
  };
}

export function sanitizeCell(value: string): string {
  return redactString(stripControlSequences(value));
}

export function renderAsciiTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const cleanHeaders = headers.map((h) => sanitizeCell(h));
  const cleanRows = rows.map((r) => r.map((cell) => sanitizeCell(cell)));
  const widths = cleanHeaders.map((header, idx) => {
    let max = header.length;
    for (const row of cleanRows) {
      const cellLen = (row[idx] ?? '').length;
      if (cellLen > max) {
        max = cellLen;
      }
    }
    return max;
  });

  const formatRow = (cells: readonly string[]): string =>
    cells
      .map((cell, idx) => cell.padEnd(widths[idx] ?? cell.length))
      .join('  ')
      .trimEnd();

  const divider = widths.map((w) => '-'.repeat(w)).join('  ');
  const lines = [formatRow(cleanHeaders), divider, ...cleanRows.map((r) => formatRow(r))];
  return `${lines.join('\n')}\n`;
}

export function writeJsonStdout(io: CliIo, payload: unknown): void {
  io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
}

export function writeCliError(
  io: CliIo,
  error: NexaError,
  opts: { readonly json: boolean },
): void {
  const safeMessage = sanitizeCell(error.message);
  if (opts.json) {
    writeJsonStdout(io, {
      ok: false,
      error: {
        code: error.code,
        message: safeMessage,
        retriable: error.retriable,
        details: error.details,
      },
    });
  }
  io.stderr(`Error [${error.code}]: ${safeMessage}\n`);
}
