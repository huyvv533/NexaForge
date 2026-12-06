#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { CLI_EXIT_CODES } from '@nexaforge/contracts';
import { runDesktopCli } from './cli.js';

runDesktopCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((cause: unknown) => {
    const msg = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`Fatal NexaForge Desktop error: ${msg}\n`);
    process.exitCode = CLI_EXIT_CODES.FAILURE;
  });
