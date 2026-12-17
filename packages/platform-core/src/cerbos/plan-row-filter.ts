import type {
  CerbosOperand,
  CerbosPlanInput,
  CerbosPlanKind,
  ColumnWhitelist,
} from '@local-bi/contracts';
import {
  compileCerbosPlanToDuckDbWhere,
  InvalidDrilldownFilterError,
  type CompileCerbosWhereOptions,
} from './plan-to-duckdb-where.ts';

const VALID_PLAN_KINDS = new Set<CerbosPlanKind>([
  'KIND_ALWAYS_ALLOWED',
  'KIND_ALWAYS_DENIED',
  'KIND_CONDITIONAL',
  'ALWAYS_ALLOWED',
  'ALWAYS_DENIED',
  'CONDITIONAL',
]);

function isPlainRecord<T extends object>(value: T | null | undefined): value is T;
function isPlainRecord(value: unknown): value is Record<string, unknown>;
function isPlainRecord(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizePlanKind(
  kind: CerbosPlanKind,
): 'ALWAYS_ALLOWED' | 'ALWAYS_DENIED' | 'CONDITIONAL' {
  if (kind === 'KIND_ALWAYS_ALLOWED' || kind === 'ALWAYS_ALLOWED') {
    return 'ALWAYS_ALLOWED';
  }
  if (kind === 'KIND_ALWAYS_DENIED' || kind === 'ALWAYS_DENIED') {
    return 'ALWAYS_DENIED';
  }
  return 'CONDITIONAL';
}

function assertValidPlanObject(plan: CerbosPlanInput, label: string): CerbosPlanInput {
  if (
    !isPlainRecord(plan) ||
    typeof plan.kind !== 'string' ||
    !VALID_PLAN_KINDS.has(plan.kind as CerbosPlanKind)
  ) {
    throw new InvalidDrilldownFilterError(
      `Invalid Cerbos ${label} plan kind "${String((plan as { kind?: unknown } | null)?.kind)}"`,
    );
  }
  const kind = normalizePlanKind(plan.kind);
  if (kind === 'CONDITIONAL' && !isPlainRecord(plan.condition)) {
    throw new InvalidDrilldownFilterError(
      `Conditional Cerbos ${label} plan must include a condition AST`,
    );
  }
  return plan;
}

function resolveTargetWhitelist(
  targetKind: string,
  columnWhitelists: ColumnWhitelist,
): Record<string, { readonly col: string; readonly duckdbType: string }> {
  if (
    typeof targetKind !== 'string' ||
    !isPlainRecord(columnWhitelists) ||
    !Object.hasOwn(columnWhitelists, targetKind)
  ) {
    throw new InvalidDrilldownFilterError(`Unknown Cerbos targetKind "${String(targetKind)}"`);
  }
  const targetWhitelist = columnWhitelists[targetKind];
  if (!isPlainRecord(targetWhitelist)) {
    throw new InvalidDrilldownFilterError(`Unknown Cerbos targetKind "${targetKind}"`);
  }
  return targetWhitelist;
}

function resolveWhitelistColumnName(
  rawVar: string,
  targetWhitelist: Record<string, { readonly col: string; readonly duckdbType: string }>,
): { readonly col: string; readonly duckdbType: string } {
  const normalized = rawVar.replace(/^request\.resource\.attr\./, '');
  if (Object.hasOwn(targetWhitelist, normalized)) {
    return targetWhitelist[normalized]!;
  }
  if (Object.hasOwn(targetWhitelist, rawVar)) {
    return targetWhitelist[rawVar]!;
  }
  throw new InvalidDrilldownFilterError(
    `Cerbos attribute "${rawVar}" is not in the registered whitelist`,
  );
}

function normalizeRowValueForType(
  rawVal: unknown,
  duckdbType: string,
): string | number | boolean | undefined {
  if (rawVal === undefined || rawVal === null) {
    return undefined;
  }
  if (duckdbType === 'DATE') {
    if (rawVal instanceof Date && Number.isFinite(rawVal.getTime())) {
      return rawVal.toISOString().slice(0, 10);
    }
    return typeof rawVal === 'string' ? rawVal : undefined;
  }
  if (duckdbType === 'VARCHAR') {
    return typeof rawVal === 'string' ? rawVal : undefined;
  }
  if (duckdbType === 'BOOLEAN') {
    return typeof rawVal === 'boolean' ? rawVal : undefined;
  }
  if (duckdbType === 'DOUBLE') {
    if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
      return rawVal;
    }
    if (typeof rawVal === 'bigint') {
      const n = Number(rawVal);
      return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
  }
  return undefined;
}

function readRowColumnValue(
  row: Record<string, unknown>,
  colSpec: { readonly col: string; readonly duckdbType: string },
): string | number | boolean | undefined {
  if (!Object.hasOwn(row, colSpec.col)) {
    return undefined;
  }
  return normalizeRowValueForType(row[colSpec.col], colSpec.duckdbType);
}

function compareScalars(
  left: string | number | boolean,
  right: string | number | boolean,
  op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte',
): boolean {
  switch (op) {
    case 'eq':
      return left === right;
    case 'ne':
      return left !== right;
    case 'lt':
      return left < right;
    case 'lte':
      return left <= right;
    case 'gt':
      return left > right;
    case 'gte':
      return left >= right;
  }
}

const FLIPPED_OP: Record<string, 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte'> = {
  eq: 'eq',
  ne: 'ne',
  lt: 'gt',
  lte: 'gte',
  gt: 'lt',
  gte: 'lte',
};

function evalConditionOnRow(
  node: CerbosOperand,
  targetWhitelist: Record<string, { readonly col: string; readonly duckdbType: string }>,
  row: Record<string, unknown>,
): boolean | undefined {
  const expr = node.expression;
  if (!expr) {
    return false;
  }
  const op = expr.operator;
  const ops = expr.operands;

  if (op === 'and') {
    let hasUnknown = false;
    for (const child of ops) {
      const val = evalConditionOnRow(child, targetWhitelist, row);
      if (val === false) {
        return false;
      }
      if (val === undefined) {
        hasUnknown = true;
      }
    }
    return hasUnknown ? undefined : true;
  }
  if (op === 'or') {
    let hasUnknown = false;
    for (const child of ops) {
      const val = evalConditionOnRow(child, targetWhitelist, row);
      if (val === true) {
        return true;
      }
      if (val === undefined) {
        hasUnknown = true;
      }
    }
    return hasUnknown ? undefined : false;
  }
  if (op === 'not') {
    const inner = evalConditionOnRow(ops[0]!, targetWhitelist, row);
    if (inner === undefined) {
      return undefined;
    }
    return !inner;
  }
  if (op === 'isSet') {
    if (ops.length !== 1 || typeof (ops[0] as { readonly variable?: unknown })?.variable !== 'string') {
      return false;
    }
    const colSpec = resolveWhitelistColumnName(
      (ops[0] as { readonly variable: string }).variable,
      targetWhitelist,
    );
    return readRowColumnValue(row, colSpec) !== undefined;
  }
  if (op === 'in') {
    const varOp = ops[0] as { readonly variable: string };
    const valOp = ops[1] as { readonly value: readonly unknown[] };
    if (valOp.value.length === 0) {
      return false;
    }
    const colSpec = resolveWhitelistColumnName(varOp.variable, targetWhitelist);
    const rowVal = readRowColumnValue(row, colSpec);
    if (rowVal === undefined) {
      return undefined;
    }
    return valOp.value.includes(rowVal);
  }

  if (op === 'eq' || op === 'ne' || op === 'lt' || op === 'lte' || op === 'gt' || op === 'gte') {
    const left = ops[0] as { readonly variable?: string; readonly value?: unknown };
    const right = ops[1] as { readonly variable?: string; readonly value?: unknown };

    if (typeof left.variable === 'string' && Object.hasOwn(right, 'value')) {
      const colSpec = resolveWhitelistColumnName(left.variable, targetWhitelist);
      const rowVal = readRowColumnValue(row, colSpec);
      if (rowVal === undefined) {
        return undefined;
      }
      return compareScalars(rowVal, right.value as string | number | boolean, op);
    }

    if (Object.hasOwn(left, 'value') && typeof right.variable === 'string') {
      const colSpec = resolveWhitelistColumnName(right.variable, targetWhitelist);
      const rowVal = readRowColumnValue(row, colSpec);
      if (rowVal === undefined) {
        return undefined;
      }
      return compareScalars(rowVal, left.value as string | number | boolean, FLIPPED_OP[op]!);
    }
  }

  return false;
}

export function intersectCerbosPlans(
  serverPlan: CerbosPlanInput,
  clientPlan?: CerbosPlanInput,
): CerbosPlanInput {
  const validServer = assertValidPlanObject(serverPlan, 'server');
  if (clientPlan === undefined) {
    return validServer;
  }
  const validClient = assertValidPlanObject(clientPlan, 'client');

  const serverKind = normalizePlanKind(validServer.kind);
  const clientKind = normalizePlanKind(validClient.kind);

  if (serverKind === 'ALWAYS_DENIED' || clientKind === 'ALWAYS_DENIED') {
    return { kind: 'KIND_ALWAYS_DENIED' };
  }
  if (serverKind === 'ALWAYS_ALLOWED') {
    return validClient;
  }
  if (clientKind === 'ALWAYS_ALLOWED') {
    return validServer;
  }

  return {
    kind: 'KIND_CONDITIONAL',
    condition: {
      expression: {
        operator: 'and',
        operands: [validServer.condition!, validClient.condition!],
      },
    },
  };
}

export function evaluateCerbosPlanOnRow(
  plan: CerbosPlanInput,
  targetKind: string,
  columnWhitelists: ColumnWhitelist,
  row: unknown,
  options?: CompileCerbosWhereOptions,
): boolean {
  const targetWhitelist = resolveTargetWhitelist(targetKind, columnWhitelists);
  const compiled = compileCerbosPlanToDuckDbWhere(plan, targetKind, columnWhitelists, options);
  if (!compiled.allowed) {
    return false;
  }
  const kind = normalizePlanKind(plan.kind);
  if (kind === 'ALWAYS_ALLOWED') {
    return true;
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    return false;
  }
  return evalConditionOnRow(plan.condition!, targetWhitelist, row as Record<string, unknown>) === true;
}

export function filterRowsByCerbosPlan<T extends Record<string, unknown>>(
  plan: CerbosPlanInput,
  targetKind: string,
  columnWhitelists: ColumnWhitelist,
  rows: readonly T[],
  options?: CompileCerbosWhereOptions,
): T[] {
  const targetWhitelist = resolveTargetWhitelist(targetKind, columnWhitelists);
  const compiled = compileCerbosPlanToDuckDbWhere(plan, targetKind, columnWhitelists, options);
  if (!compiled.allowed) {
    return [];
  }
  const kind = normalizePlanKind(plan.kind);
  if (kind === 'ALWAYS_ALLOWED') {
    return [...rows];
  }
  return rows.filter(
    (row) =>
      row !== null &&
      typeof row === 'object' &&
      !Array.isArray(row) &&
      evalConditionOnRow(plan.condition!, targetWhitelist, row) === true,
  );
}
