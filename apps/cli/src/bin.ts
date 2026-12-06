#!/usr/bin/env node
/**
 * Apache-2.0 — Forge CLI executable entrypoint (`nexaforge`)
 */
import { CLI_EXIT_CODES } from '@nexaforge/contracts';
import { runCli } from './cli.js';

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Fatal CLI error: ${msg}\n`);
    process.exitCode = CLI_EXIT_CODES.FAILURE;
  });
