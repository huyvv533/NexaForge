// SPDX-License-Identifier: Apache-2.0
import {
  BenchmarkCategory,
  createNexaError,
  err,
  ok,
  type NexaError,
  type Result,
} from '@nexaforge/contracts';

/**
 * All 13 evaluation domains from Directive §7, mapped bijectively onto the 13
 * normative `@nexaforge/contracts#BenchmarkCategory` values.
 */
export const DIRECTIVE_BENCHMARK_DOMAINS = [
  'PROGRAMMING_LOGIC',
  'ARCHITECTURE',
  'DEBUGGING',
  'REFACTORING',
  'UI_UX',
  'DOCUMENTATION',
  'TRANSLATION',
  'BATCH_PROCESSING',
  'SECURITY_REVIEW',
  'INSTRUCTION_FOLLOWING',
  'TOOL_USAGE',
  'LONG_CONTEXT',
  'TEST_GENERATION',
] as const;

export type DirectiveBenchmarkDomain = (typeof DIRECTIVE_BENCHMARK_DOMAINS)[number];
export type AnyBenchmarkCategory = BenchmarkCategory | DirectiveBenchmarkDomain;

export const DIRECTIVE_TO_CONTRACT_CATEGORY: Readonly<
  Record<DirectiveBenchmarkDomain, BenchmarkCategory>
> = {
  PROGRAMMING_LOGIC: 'FEATURE_IMPLEMENTATION',
  ARCHITECTURE: 'CODE_ANALYSIS',
  DEBUGGING: 'BUG_FIX',
  REFACTORING: 'REFACTORING',
  UI_UX: 'UI_FRONTEND',
  DOCUMENTATION: 'DOCUMENTATION',
  TRANSLATION: 'DATA_MIGRATION',
  BATCH_PROCESSING: 'DEVOPS_CI',
  SECURITY_REVIEW: 'SECURITY_AUDIT',
  INSTRUCTION_FOLLOWING: 'CODE_REVIEW',
  TOOL_USAGE: 'DEPENDENCY_UPGRADE',
  LONG_CONTEXT: 'PERFORMANCE_OPTIMIZATION',
  TEST_GENERATION: 'TEST_GENERATION',
} as const;

export const CONTRACT_TO_DIRECTIVE_CATEGORY: Readonly<
  Record<BenchmarkCategory, DirectiveBenchmarkDomain>
> = {
  FEATURE_IMPLEMENTATION: 'PROGRAMMING_LOGIC',
  CODE_ANALYSIS: 'ARCHITECTURE',
  BUG_FIX: 'DEBUGGING',
  REFACTORING: 'REFACTORING',
  UI_FRONTEND: 'UI_UX',
  DOCUMENTATION: 'DOCUMENTATION',
  DATA_MIGRATION: 'TRANSLATION',
  DEVOPS_CI: 'BATCH_PROCESSING',
  SECURITY_AUDIT: 'SECURITY_REVIEW',
  CODE_REVIEW: 'INSTRUCTION_FOLLOWING',
  DEPENDENCY_UPGRADE: 'TOOL_USAGE',
  PERFORMANCE_OPTIMIZATION: 'LONG_CONTEXT',
  TEST_GENERATION: 'TEST_GENERATION',
} as const;

export function resolveBenchmarkCategory(
  raw: string,
): Result<{ contractCategory: BenchmarkCategory; directiveDomain: DirectiveBenchmarkDomain }, NexaError> {
  const upper = raw.trim().toUpperCase();
  const parsedContract = BenchmarkCategory.safeParse(upper);
  if (parsedContract.success) {
    return ok({
      contractCategory: parsedContract.data,
      directiveDomain: CONTRACT_TO_DIRECTIVE_CATEGORY[parsedContract.data],
    });
  }
  if (upper in DIRECTIVE_TO_CONTRACT_CATEGORY) {
    const domain = upper as DirectiveBenchmarkDomain;
    const contractCategory = DIRECTIVE_TO_CONTRACT_CATEGORY[domain];
    return ok({ contractCategory, directiveDomain: domain });
  }
  return err(
    createNexaError('E_VALIDATION', `Unknown benchmark category or domain: '${raw}'`, {
      details: {
        acceptedContractCategories: BenchmarkCategory.options,
        acceptedDirectiveDomains: DIRECTIVE_BENCHMARK_DOMAINS,
      },
    }),
  );
}

export function normalizeBenchmarkCategory(categoryOrDomain: AnyBenchmarkCategory): BenchmarkCategory {
  const res = resolveBenchmarkCategory(categoryOrDomain);
  if (!res.ok) {
    throw new Error(res.error.message);
  }
  return res.value.contractCategory;
}

export function mapContractCategoryToDirectiveDomain(
  category: BenchmarkCategory,
): DirectiveBenchmarkDomain {
  return CONTRACT_TO_DIRECTIVE_CATEGORY[category];
}
