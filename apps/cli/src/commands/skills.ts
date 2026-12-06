/**
 * Apache-2.0 — `nexaforge skills [list|inspect|verify|install] ... [--dir <path>] [--json]`
 */
import path from 'node:path';
import {
  CLI_EXIT_CODES,
  createNexaError,
  nowIso,
  type CliExitCode,
} from '@nexaforge/contracts';
import { createSkillRegistry } from '@nexaforge/skills';
import { mapErrorCodeToCliExit, openCliProjectContext } from '../context.js';
import { renderAsciiTable, writeCliError, writeJsonStdout, type CliIo } from '../format.js';

export interface RunSkillsCommandOptions {
  readonly dir?: string;
  readonly subcommand: string;
  readonly target?: string;
  readonly approveExternal?: boolean;
  readonly json: boolean;
}

export async function runSkillsCommand(
  opts: RunSkillsCommandOptions,
  io: CliIo,
): Promise<CliExitCode> {
  const ctxRes = await openCliProjectContext(io, {
    ...(opts.dir !== undefined ? { dir: opts.dir } : {}),
    autoInitializeDb: true,
  });
  if (!ctxRes.ok) {
    writeCliError(io, ctxRes.error.error, { json: opts.json });
    return ctxRes.error.exitCode;
  }

  const ctx = ctxRes.value;
  try {
    const skillRegistry = createSkillRegistry({
      db: ctx.db,
      eventStore: ctx.eventStore,
    });
    // Seed built-in checksum-verified skills idempotently
    skillRegistry.seedBuiltinSkills();

    if (opts.subcommand === 'list') {
      const skills = skillRegistry.listSkills();
      if (opts.json) {
        writeJsonStdout(io, {
          count: skills.length,
          skills,
          queriedAt: nowIso(),
        });
      } else {
        io.stdout(
          renderAsciiTable(
            ['SKILL ID', 'VERSION', 'TRUST TIER', 'ENABLED', 'PERMISSIONS'],
            skills.map((s) => [
              s.id,
              s.version,
              s.trustTier,
              s.enabled ? 'YES' : 'NO',
              s.manifest.requiredPermissions.join(', '),
            ]),
          ),
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'inspect') {
      if (!opts.target) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Provide '<skillId>' for 'nexaforge skills inspect'`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      const inspected = skillRegistry.inspectSkill(opts.target);
      if (!inspected.ok) {
        writeCliError(io, inspected.error, { json: opts.json });
        return CLI_EXIT_CODES.FAILURE;
      }
      if (opts.json) {
        writeJsonStdout(io, inspected.value);
      } else {
        const sk = inspected.value.skill;
        io.stdout(
          [
            `Skill ${sk.id} (${sk.manifest.name} v${sk.version})`,
            `  Trust Tier  : ${sk.trustTier}`,
            `  Enabled     : ${String(sk.enabled)}`,
            `  Permissions : ${sk.manifest.requiredPermissions.join(', ')}`,
            `  SHA-256     : ${sk.manifest.manifestSha256}`,
            `  Description : ${sk.manifest.description}`,
            '',
          ].join('\n'),
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    if (opts.subcommand === 'verify') {
      if (opts.target) {
        const res = skillRegistry.verifySkill(opts.target);
        if (!res.ok) {
          writeCliError(io, res.error, { json: opts.json });
          return mapErrorCodeToCliExit(res.error.code);
        }
        if (opts.json) {
          writeJsonStdout(io, res.value);
        } else {
          io.stdout(
            `Skill ${opts.target}: valid=${String(res.value.valid)} (sha256=${res.value.manifestSha256})\n`,
          );
        }
        return res.value.valid ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.POLICY_DENIED;
      }

      const allRes = skillRegistry.verifyAllSkills();
      if (!allRes.ok) {
        writeCliError(io, allRes.error, { json: opts.json });
        return mapErrorCodeToCliExit(allRes.error.code);
      }
      const allValid = allRes.value.every((r) => r.valid);
      if (opts.json) {
        writeJsonStdout(io, {
          ok: allValid,
          results: allRes.value,
          verifiedAt: nowIso(),
        });
      } else {
        io.stdout(
          renderAsciiTable(
            ['SKILL ID', 'VALID', 'TRUST TIER'],
            allRes.value.map((r) => [r.id, r.valid ? 'PASS' : 'FAIL', r.trustTier]),
          ),
        );
      }
      return allValid ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.POLICY_DENIED;
    }

    if (opts.subcommand === 'install') {
      if (!opts.target) {
        writeCliError(
          io,
          createNexaError('E_VALIDATION', `Provide '<skillDir>' for 'nexaforge skills install'`),
          { json: opts.json },
        );
        return CLI_EXIT_CODES.USAGE;
      }
      const skillDirAbs = path.resolve(io.cwd, opts.target);
      const installed = skillRegistry.installSkillFromDirectory(skillDirAbs, {
        trustTierOverride: opts.approveExternal ? 'EXTERNAL_PINNED' : 'UNVERIFIED',
      });
      if (!installed.ok) {
        writeCliError(io, installed.error, { json: opts.json });
        return mapErrorCodeToCliExit(installed.error.code);
      }
      if (opts.json) {
        writeJsonStdout(io, installed.value);
      } else {
        io.stdout(
          `Installed skill ${installed.value.id} (trustTier=${installed.value.trustTier})\n`,
        );
      }
      return CLI_EXIT_CODES.OK;
    }

    writeCliError(
      io,
      createNexaError(
        'E_VALIDATION',
        `Unknown skills subcommand '${opts.subcommand}'. Expected list, inspect, verify, or install.`,
      ),
      { json: opts.json },
    );
    return CLI_EXIT_CODES.USAGE;
  } finally {
    ctx.close();
  }
}
