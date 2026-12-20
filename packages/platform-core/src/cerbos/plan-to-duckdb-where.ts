import type {
  CerbosOperand,
  CerbosPlanInput,
  CerbosPlanKind,
  ColumnWhitelist,
  CompiledDuckDbWhere,
} from '@local-bi/contracts';

export type { CerbosOperand, CerbosPlanInput, CerbosPlanKind, CompiledDuckDbWhere };

export interface CompileCerbosWhereOptions {
  readonly maxDepth?: number;
  readonly maxNodes?: number;
}

export class InvalidDrilldownFilterError extends Error {
  readonly code = 'INVALID_DRILLDOWN_FILTER' as const;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidDrilldownFilterError';
  }
}

const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_MAX_NODES = 256;
const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const ALLOWED_DUCKDB_TYPES = new Set(['VARCHAR', 'BOOLEAN', 'DATE', 'DOUBLE']);
const VALID_PLAN_KINDS = new Set<CerbosPlanKind>([
  'KIND_ALWAYS_ALLOWED',
  'KIND_ALWAYS_DENIED',
  'KIND_CONDITIONAL',
  'ALWAYS_ALLOWED',
  'ALWAYS_DENIED',
  'CONDITIONAL',
]);

const LOGICAL_OPS = new Set(['and', 'or']);
const BINARY_OPS: Record<string, string> = {
  eq: '=',
  ne: '<>',
  lt: '<',
  lte: '<=',
  gt: '>',
  gte: '>=',
};
const FLIPPED_BINARY_OPS: Record<string, string> = {
  eq: '=',
  ne: '<>',
  lt: '>',
  lte: '>=',
  gt: '<',
  gte: '<=',
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeKind(kind: CerbosPlanKind): 'ALWAYS_ALLOWED' | 'ALWAYS_DENIED' | 'CONDITIONAL' {
  if (kind === 'KIND_ALWAYS_ALLOWED' || kind === 'ALWAYS_ALLOWED') {
    return 'ALWAYS_ALLOWED';
  }
  if (kind === 'KIND_ALWAYS_DENIED' || kind === 'ALWAYS_DENIED') {
    return 'ALWAYS_DENIED';
  }
  return 'CONDITIONAL';
}

function isVariableOperand(node: unknown): node is { readonly variable: string } {
  return (
    isPlainRecord(node) &&
    typeof node.variable === 'string' &&
    node.variable.length > 0 &&
    node.expression === undefined &&
    node.value === undefined
  );
}

function isValueOperand(node: unknown): node is { readonly value: unknown } {
  return (
    isPlainRecord(node) &&
    Object.hasOwn(node, 'value') &&
    node.value !== undefined &&
    node.expression === undefined &&
    node.variable === undefined
  );
}

function resolveWhitelistColumn(
  rawVar: string,
  targetWhitelist: Record<string, { readonly col: string; readonly duckdbType: string }>,
): { readonly col: string; readonly duckdbType: string } {
  const normalized = rawVar.replace(/^request\.resource\.attr\./, '');
  let entry: { readonly col: string; readonly duckdbType: string } | undefined;
  if (Object.hasOwn(targetWhitelist, normalized)) {
    entry = targetWhitelist[normalized];
  } else if (Object.hasOwn(targetWhitelist, rawVar)) {
    entry = targetWhitelist[rawVar];
  }
  if (!entry || !isPlainRecord(entry)) {
    throw new InvalidDrilldownFilterError(
      `Cerbos attribute "${rawVar}" is not in the registered DuckDB whitelist`,
    );
  }
  if (typeof entry.col !== 'string' || !IDENTIFIER_PATTERN.test(entry.col)) {
    throw new InvalidDrilldownFilterError(`Unsafe column identifier "${String(entry.col)}" in whitelist`);
  }
  if (typeof entry.duckdbType !== 'string' || !ALLOWED_DUCKDB_TYPES.has(entry.duckdbType)) {
    throw new InvalidDrilldownFilterError(
      `Unsupported DuckDB column type "${String(entry.duckdbType)}" in whitelist`,
    );
  }
  return entry;
}

function assertScalarMatchesDuckDbType(value: unknown, duckdbType: string, context: string): void {
  if (duckdbType === 'VARCHAR' || duckdbType === 'DATE') {
    if (typeof value !== 'string') {
      throw new InvalidDrilldownFilterError(
        `Invalid ${context} value for ${duckdbType}: expected string`,
      );
    }
    return;
  }
  if (duckdbType === 'BOOLEAN') {
    if (typeof value !== 'boolean') {
      throw new InvalidDrilldownFilterError(
        `Invalid ${context} value for BOOLEAN: expected boolean`,
      );
    }
    return;
  }
  if (duckdbType === 'DOUBLE') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new InvalidDrilldownFilterError(
        `Invalid ${context} value for DOUBLE: expected finite number`,
      );
    }
    return;
  }
  throw new InvalidDrilldownFilterError(`Unsupported DuckDB type "${duckdbType}"`);
}

function resolveBoundOption(raw: number | undefined, fallback: number, name: string): number {
  if (raw === undefined) {
    return fallback;
  }
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new InvalidDrilldownFilterError(`Invalid ${name}: expected a positive integer`);
  }
  return raw;
}

export function compileCerbosPlanToDuckDbWhere(
  plan: CerbosPlanInput,
  targetKind: string,
  columnWhitelists: ColumnWhitelist,
  options?: CompileCerbosWhereOptions,
): CompiledDuckDbWhere {
  if (!isPlainRecord(plan) || typeof plan.kind !== 'string' || !VALID_PLAN_KINDS.has(plan.kind)) {
    throw new InvalidDrilldownFilterError(`Invalid Cerbos plan kind "${String((plan as { kind?: unknown } | null)?.kind)}"`);
  }

  const maxDepth = resolveBoundOption(options?.maxDepth, DEFAULT_MAX_DEPTH, 'maxDepth');
  const maxNodes = resolveBoundOption(options?.maxNodes, DEFAULT_MAX_NODES, 'maxNodes');

  const kind = normalizeKind(plan.kind);
  if (kind === 'ALWAYS_DENIED') {
    return { allowed: false, sql: '1 = 0', params: [] };
  }
  if (kind === 'ALWAYS_ALLOWED') {
    return { allowed: true, sql: '1 = 1', params: [] };
  }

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
  if (!isPlainRecord(plan.condition)) {
    throw new InvalidDrilldownFilterError('Conditional Cerbos plan must include a condition AST');
  }

  const params: unknown[] = [];
  let nodeCount = 0;
  const activeAncestors = new Set<object>();

  const countNode = (node: unknown): void => {
    if (!isPlainRecord(node)) {
      throw new InvalidDrilldownFilterError('Expected plain object node in Cerbos condition AST');
    }
    nodeCount += 1;
    if (nodeCount > maxNodes) {
      throw new InvalidDrilldownFilterError(
        `Cerbos condition AST exceeds maximum node limit (${maxNodes})`,
      );
    }
  };

  const bindParam = (val: unknown): string => {
    params.push(val);
    return `$${params.length}`;
  };

  const compileNode = (node: CerbosOperand, depth: number, inNegation = false): string => {
    if (depth > maxDepth) {
      throw new InvalidDrilldownFilterError(
        `Cerbos condition AST exceeds maximum depth (${maxDepth})`,
      );
    }
    countNode(node);
    if (activeAncestors.has(node)) {
      throw new InvalidDrilldownFilterError('Circular reference detected in Cerbos condition AST');
    }
    if (!isPlainRecord(node.expression)) {
      throw new InvalidDrilldownFilterError('Expected expression node in Cerbos condition AST');
    }

    activeAncestors.add(node);
    try {
      const op = node.expression.operator;
      const ops = node.expression.operands;
      if (typeof op !== 'string' || !Array.isArray(ops)) {
        throw new InvalidDrilldownFilterError('Malformed expression node in Cerbos condition AST');
      }

      if (LOGICAL_OPS.has(op)) {
        if (ops.length === 0) {
          throw new InvalidDrilldownFilterError(
            `Logical operator "${op}" requires at least one operand`,
          );
        }
        const sqlOp = op === 'and' ? ' AND ' : ' OR ';
        return `(${ops.map((child) => compileNode(child, depth + 1, inNegation)).join(sqlOp)})`;
      }

      if (op === 'not') {
        if (ops.length !== 1) {
          throw new InvalidDrilldownFilterError('Operator "not" requires exactly one operand');
        }
        const child = ops[0];
        // Direct NOT(IN(...)) must fail closed on NULL values because DuckDB's
        // list_contains(list, NULL) returns FALSE (not NULL), which would make NOT list_contains TRUE.
        if (
          !inNegation &&
          isPlainRecord(child) &&
          isPlainRecord(child.expression) &&
          child.expression.operator === 'in' &&
          Array.isArray(child.expression.operands) &&
          child.expression.operands.length === 2
        ) {
          if (depth + 1 > maxDepth) {
            throw new InvalidDrilldownFilterError(
              `Cerbos condition AST exceeds maximum depth (${maxDepth})`,
            );
          }
          countNode(child);
          if (activeAncestors.has(child)) {
            throw new InvalidDrilldownFilterError('Circular reference detected in Cerbos condition AST');
          }
          const inOps = child.expression.operands;
          countNode(inOps[0]);
          countNode(inOps[1]);
          if (!isVariableOperand(inOps[0])) {
            throw new InvalidDrilldownFilterError(
              'Left operand of "in" must be a resource attribute variable',
            );
          }
          const colSpec = resolveWhitelistColumn(inOps[0].variable, targetWhitelist);
          if (!isValueOperand(inOps[1]) || !Array.isArray(inOps[1].value)) {
            throw new InvalidDrilldownFilterError('Right operand of "in" must be an array literal');
          }
          if (inOps[1].value.length === 0) {
            return `(${colSpec.col} IS NOT NULL)`;
          }
          for (let i = 0; i < inOps[1].value.length; i += 1) {
            assertScalarMatchesDuckDbType(inOps[1].value[i], colSpec.duckdbType, `"in"[${i}]`);
          }
          const placeholder = bindParam([...inOps[1].value]);
          return `(${colSpec.col} IS NOT NULL AND NOT (list_contains(${placeholder}::${colSpec.duckdbType}[], ${colSpec.col})))`;
        }
        return `(NOT (${compileNode(child, depth + 1, !inNegation)}))`;
      }

      if (op === 'isSet') {
        if (ops.length !== 1 || !isVariableOperand(ops[0])) {
          throw new InvalidDrilldownFilterError(
            'Operator "isSet" requires one resource attribute variable',
          );
        }
        countNode(ops[0]);
        const colSpec = resolveWhitelistColumn(ops[0].variable, targetWhitelist);
        return `(${colSpec.col} IS NOT NULL)`;
      }

      if (op === 'in') {
        if (ops.length !== 2) {
          throw new InvalidDrilldownFilterError('Operator "in" requires two operands');
        }
        countNode(ops[0]);
        countNode(ops[1]);
        if (!isVariableOperand(ops[0])) {
          throw new InvalidDrilldownFilterError(
            'Left operand of "in" must be a resource attribute variable',
          );
        }
        const colSpec = resolveWhitelistColumn(ops[0].variable, targetWhitelist);
        if (!isValueOperand(ops[1]) || !Array.isArray(ops[1].value)) {
          throw new InvalidDrilldownFilterError('Right operand of "in" must be an array literal');
        }
        if (ops[1].value.length === 0) {
          // Empty IN list matches zero rows; under compound negation preserve SQL NULL
          // 3-valued semantics and keep the column referenced for ServerSlicePruner checks.
          if (inNegation) {
            return `(CASE WHEN ${colSpec.col} IS NULL THEN NULL ELSE (1 = 0) END)`;
          }
          return '(1 = 0)';
        }
        for (let i = 0; i < ops[1].value.length; i += 1) {
          assertScalarMatchesDuckDbType(ops[1].value[i], colSpec.duckdbType, `"in"[${i}]`);
        }
        const placeholder = bindParam([...ops[1].value]);
        if (inNegation) {
          return `(CASE WHEN ${colSpec.col} IS NULL THEN NULL ELSE list_contains(${placeholder}::${colSpec.duckdbType}[], ${colSpec.col}) END)`;
        }
        return `list_contains(${placeholder}::${colSpec.duckdbType}[], ${colSpec.col})`;
      }

      const forwardSqlCmp = Object.hasOwn(BINARY_OPS, op) ? BINARY_OPS[op] : undefined;
      const flippedSqlCmp = Object.hasOwn(FLIPPED_BINARY_OPS, op)
        ? FLIPPED_BINARY_OPS[op]
        : undefined;
      if (forwardSqlCmp && flippedSqlCmp) {
        if (ops.length !== 2) {
          throw new InvalidDrilldownFilterError(`Operator "${op}" requires two operands`);
        }
        countNode(ops[0]);
        countNode(ops[1]);

        const leftIsVar = isVariableOperand(ops[0]);
        const rightIsVar = isVariableOperand(ops[1]);
        const leftIsVal = isValueOperand(ops[0]);
        const rightIsVal = isValueOperand(ops[1]);

        if (leftIsVar && rightIsVal) {
          const colSpec = resolveWhitelistColumn(ops[0].variable, targetWhitelist);
          assertScalarMatchesDuckDbType(ops[1].value, colSpec.duckdbType, `"${op}"`);
          const placeholder = bindParam(ops[1].value);
          return `${colSpec.col} ${forwardSqlCmp} ${placeholder}`;
        }

        if (leftIsVal && rightIsVar) {
          const colSpec = resolveWhitelistColumn(ops[1].variable, targetWhitelist);
          assertScalarMatchesDuckDbType(ops[0].value, colSpec.duckdbType, `"${op}"`);
          const placeholder = bindParam(ops[0].value);
          return `${colSpec.col} ${flippedSqlCmp} ${placeholder}`;
        }

        if (leftIsVar && rightIsVar) {
          throw new InvalidDrilldownFilterError(
            `Operator "${op}" cannot compare two attribute variables`,
          );
        }
        throw new InvalidDrilldownFilterError(
          `Operator "${op}" requires one resource attribute variable and one typed scalar literal`,
        );
      }

      throw new InvalidDrilldownFilterError(`Unsupported Cerbos operator "${op}"`);
    } finally {
      activeAncestors.delete(node);
    }
  };

  const sql = compileNode(plan.condition, 1);
  return { allowed: true, sql, params };
}

export function intersectCompiledWhere(
  primary: CompiledDuckDbWhere,
  secondary: CompiledDuckDbWhere,
): CompiledDuckDbWhere {
  if (
    !isPlainRecord(primary) ||
    !isPlainRecord(secondary) ||
    typeof primary.allowed !== 'boolean' ||
    typeof secondary.allowed !== 'boolean' ||
    typeof primary.sql !== 'string' ||
    typeof secondary.sql !== 'string' ||
    !Array.isArray(primary.params) ||
    !Array.isArray(secondary.params)
  ) {
    throw new InvalidDrilldownFilterError('Invalid CompiledDuckDbWhere input');
  }

  const primaryTrimmed = primary.sql.trim();
  const secondaryTrimmed = secondary.sql.trim();

  if (
    !primary.allowed ||
    !secondary.allowed ||
    primaryTrimmed === '1 = 0' ||
    secondaryTrimmed === '1 = 0'
  ) {
    return { allowed: false, sql: '1 = 0', params: [] };
  }

  if (primaryTrimmed === '1 = 1' && primary.params.length === 0) {
    return { allowed: true, sql: secondary.sql, params: [...secondary.params] };
  }
  if (secondaryTrimmed === '1 = 1' && secondary.params.length === 0) {
    return { allowed: true, sql: primary.sql, params: [...primary.params] };
  }
  if (
    primaryTrimmed === secondaryTrimmed &&
    primary.params.length === secondary.params.length &&
    JSON.stringify(primary.params) === JSON.stringify(secondary.params)
  ) {
    return { allowed: true, sql: primary.sql, params: [...primary.params] };
  }

  const offset = primary.params.length;
  const reindexedSecondary = secondary.sql.replace(/\$(\d+)\b/g, (_match, rawIndex: string) => {
    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 1 || index > secondary.params.length) {
      throw new InvalidDrilldownFilterError(
        `Out-of-bounds parameter placeholder "$${rawIndex}" in secondary WHERE clause`,
      );
    }
    return `$${index + offset}`;
  });

  return {
    allowed: true,
    sql: `(${primary.sql}) AND (${reindexedSecondary})`,
    params: [...primary.params, ...secondary.params],
  };
}
