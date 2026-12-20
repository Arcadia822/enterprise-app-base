import type { DomainMcpToolDef, McpToolExecutionContext } from '@local-bi/contracts';
import {
  applyTemplateRecordPatch,
  buildCandidateTemplateRecord,
  canAccessTemplateRecordByV3Rls,
  createTemplateRecordStore,
  filterTemplateRecordsByV3Rls,
  filterTemplateRowsByV3Rls,
  resolveTripleStorageMode,
  validateCreateTemplateRecordInput,
  validateUpdateTemplateRecordInput,
  type TemplateRecordStore,
} from './records-store.ts';

const MAX_SLICE_SCAN_ROWS = 30_000;

function isPrincipalActive(principal: McpToolExecutionContext['principal']): boolean {
  return principal.attr.status === 'active';
}

function isEffectiveAdmin(ctx: McpToolExecutionContext): boolean {
  return (
    (Array.isArray(ctx.principal.roles) && ctx.principal.roles.includes('platform_admin')) ||
    ctx.effectivePermissions?.isAdmin === true
  );
}

const TEMPLATE_READABLE_FIELD_ALIASES: Readonly<Record<string, readonly string[]>> = {
  org_unit: ['org_unit', 'attribution_dept', 'owner_dept_id', 'dept', 'dept_id'],
  attribution_dept: ['attribution_dept', 'org_unit', 'owner_dept_id', 'dept', 'dept_id'],
  owner_dept_id: ['owner_dept_id', 'attribution_dept', 'org_unit', 'dept', 'dept_id'],
  dept: ['dept', 'attribution_dept', 'org_unit', 'owner_dept_id', 'dept_id'],
  record_id: ['record_id', 'source_id', 'id'],
  source_id: ['source_id', 'record_id', 'id'],
  assignee_id: ['assignee_id', 'owner_id'],
  owner_id: ['owner_id', 'assignee_id'],
};

function getCustomWorkItemReadableFieldsLower(ctx: McpToolExecutionContext): ReadonlySet<string> | null {
  if (isEffectiveAdmin(ctx) || ctx.principal.attr.custom?.isGuest === true) {
    return null;
  }
  const fp = ctx.effectivePermissions?.dataSources?.work_items?.fieldPermissions;
  if (!fp || fp.mode !== 'custom') {
    return null;
  }
  const expanded = new Set<string>();
  for (const rawField of fp.readableFields ?? []) {
    const normalized = rawField.trim().toLowerCase();
    if (!normalized) {
      continue;
    }
    expanded.add(normalized);
    const aliases = TEMPLATE_READABLE_FIELD_ALIASES[normalized];
    if (aliases) {
      for (const alias of aliases) {
        expanded.add(alias);
      }
    }
  }
  return expanded;
}

function projectTemplateRowToReadableFields(
  row: Record<string, unknown>,
  readableFieldsLower: ReadonlySet<string> | null,
): Record<string, unknown> | null {
  if (readableFieldsLower === null) {
    return row;
  }
  if (readableFieldsLower.size === 0) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (readableFieldsLower.has(key.toLowerCase())) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function matchesTemplateSyntheticScope(
  row: Record<string, unknown>,
  principal: McpToolExecutionContext['principal'],
  allowPreProjectedMissingFlag = false,
): boolean {
  if (typeof principal.attr.is_synthetic !== 'boolean') {
    return false;
  }
  const hasOwnFlag = Object.hasOwn(row, 'is_synthetic');
  if (!hasOwnFlag) {
    // When ctx.readSliceRows already projected custom readableFields, executor.ts verified
    // is_synthetic on the unpruned raw row before stripping internal columns.
    return allowPreProjectedMissingFlag;
  }
  if (typeof row.is_synthetic !== 'boolean') {
    return false;
  }
  return row.is_synthetic === principal.attr.is_synthetic;
}

function clampLimit(rawLimit: unknown, maxRows: number): number {
  const safeMax = Number.isFinite(maxRows) && maxRows >= 1 ? Math.floor(maxRows) : 1;
  if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit)) {
    return safeMax;
  }
  return Math.min(Math.max(1, Math.floor(rawLimit)), safeMax);
}

function normalizeOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStringField(row: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = row[key];
    if (typeof val === 'string' && val.length > 0) {
      return val;
    }
  }
  return '';
}

async function readAllTemplateSliceRows(
  ctx: McpToolExecutionContext,
  sliceName: string,
  safetyCap = MAX_SLICE_SCAN_ROWS,
): Promise<readonly Record<string, unknown>[]> {
  const pageSize = Number.isFinite(ctx.maxRows) && ctx.maxRows >= 1 ? Math.floor(ctx.maxRows) : 1;
  const out: Record<string, unknown>[] = [];
  let offset = 0;
  while (out.length < safetyCap) {
    let page: readonly Record<string, unknown>[];
    try {
      page = await ctx.readSliceRows(sliceName, { offset, limit: pageSize });
    } catch {
      return [];
    }
    if (page.length === 0) {
      break;
    }
    const remaining = safetyCap - out.length;
    if (page.length <= remaining) {
      out.push(...page);
    } else {
      out.push(...page.slice(0, remaining));
      break;
    }
    if (page.length < pageSize) {
      break;
    }
    offset += page.length;
  }
  return out;
}

function summarizeOltpRows(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const buckets = new Map<
    string,
    {
      readonly biz_month: string;
      readonly dept: string;
      readonly attribution_dept: string;
      record_count: number;
      metric_total: number;
      readonly is_synthetic: boolean;
    }
  >();

  for (const row of rows) {
    const bizMonth = readStringField(row, ['biz_month']) || '2026-12';
    const dept = readStringField(row, ['attribution_dept', 'org_unit', 'dept']) || 'DEPT_NORTH';
    const key = `${bizMonth}::${dept}`;
    const existing = buckets.get(key) ?? {
      biz_month: bizMonth,
      dept,
      attribution_dept: dept,
      record_count: 0,
      metric_total: 0,
      is_synthetic: row.is_synthetic !== false,
    };
    existing.record_count += 1;
    const metricVal =
      typeof row.metric_value === 'number' && Number.isFinite(row.metric_value)
        ? row.metric_value
        : 0;
    existing.metric_total =
      Math.round((existing.metric_total + metricVal + Number.EPSILON) * 100) / 100;
    buckets.set(key, existing);
  }

  return Array.from(buckets.values());
}

export function createTemplateMcpTools(store: TemplateRecordStore): readonly DomainMcpToolDef[] {
  return [
    {
      name: 'query_template_summary',
      description: 'Read department-level summary metrics for the starter template domain (zero-Parquet OLTP + optional lake slice)',
      readOnly: true,
      tier: 'domain',
      dataSourceKey: 'work_items',
      sliceName: 'summary_cube',
      cerbosAction: 'view_agg_cube',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          deptId: {
            type: 'string',
            description: 'Optional department or org_unit filter',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: 'Maximum rows to return (clamped to server maxRows)',
          },
        },
      },
      async execute(args, ctx) {
        const deptFilter = normalizeOptionalString(args.deptId);
        const limit = clampLimit(args.limit, ctx.maxRows);
        const appliedFilters: Record<string, unknown> = { limit };
        if (deptFilter !== undefined) {
          appliedFilters.deptId = deptFilter;
        }

        if (!isPrincipalActive(ctx.principal)) {
          return {
            rows: [],
            totalRows: 0,
            appliedFilters,
            dataVersion: ctx.dataVersion,
          };
        }

        const isAdmin = isEffectiveAdmin(ctx);
        const readableFieldsLower = getCustomWorkItemReadableFieldsLower(ctx);
        if (readableFieldsLower !== null && readableFieldsLower.size === 0) {
          return {
            rows: [],
            totalRows: 0,
            appliedFilters,
            dataVersion: ctx.dataVersion,
          };
        }
        const rawSliceRows = await readAllTemplateSliceRows(ctx, 'summary_cube');

        if (rawSliceRows.length > 0) {
          const alreadyFilteredAndProjectedByExecutor =
            readableFieldsLower !== null &&
            typeof ctx.filterRowsForTargetKind === 'function' &&
            rawSliceRows.every((row) =>
              Object.keys(row).every((key) => readableFieldsLower.has(key.toLowerCase())),
            );
          let authorizedRows: readonly Record<string, unknown>[];
          if (alreadyFilteredAndProjectedByExecutor) {
            // executor.ts readSliceRows has already evaluated matchesSyntheticScope and V3 RLS on
            // the unpruned raw rows before projecting away non-readable columns (including any
            // non-org V3 condition columns like category/status); avoid re-filtering on stripped rows.
            authorizedRows = rawSliceRows;
          } else {
            const syntheticSafe = rawSliceRows.filter((row) =>
              matchesTemplateSyntheticScope(row, ctx.principal, false),
            );
            const rlsFiltered = ctx.effectivePermissions
              ? filterTemplateRowsByV3Rls(syntheticSafe, {
                  isAdmin,
                  effectivePermissions: ctx.effectivePermissions,
                  principal: ctx.principal,
                })
              : (() => {
                  const allowedAggDepts = Array.isArray(ctx.principal.attr.allowed_agg_dept_ids)
                    ? ctx.principal.attr.allowed_agg_dept_ids
                    : [];
                  const wildcardAllowed = isAdmin || allowedAggDepts.includes('*');
                  return syntheticSafe.filter((row) => {
                    const dept = readStringField(row, ['attribution_dept', 'dept', 'dept_id', 'dept_name']);
                    return wildcardAllowed || (dept !== '' && allowedAggDepts.includes(dept));
                  });
                })();
            authorizedRows =
              readableFieldsLower !== null
                ? rlsFiltered
                    .map((row) => projectTemplateRowToReadableFields(row, readableFieldsLower))
                    .filter((row): row is Record<string, unknown> => row !== null)
                : rlsFiltered;
          }

          const filtered = authorizedRows.filter((row) => {
            if (deptFilter === undefined) return true;
            const dept = readStringField(row, ['org_unit', 'attribution_dept', 'dept', 'dept_id', 'dept_name']);
            return dept === deptFilter;
          });

          return {
            rows: filtered.slice(0, limit),
            totalRows: filtered.length,
            appliedFilters,
            dataVersion: ctx.dataVersion,
          };
        }

        // Zero-Parquet OLTP fallback driven by generic V3 RLS + V3 fieldPermissions projection
        const oltpRows = await store.list(ctx.domainDb);
        const visibleOltp = ctx.effectivePermissions
          ? filterTemplateRecordsByV3Rls(oltpRows, {
              isAdmin,
              effectivePermissions: ctx.effectivePermissions,
              principal: ctx.principal,
            })
          : isAdmin
            ? [...oltpRows]
            : [];

        const summarized = summarizeOltpRows(
          visibleOltp as unknown as readonly Record<string, unknown>[],
        ).filter((row) => {
          if (deptFilter === undefined) return true;
          const dept = readStringField(row, ['attribution_dept', 'dept']);
          return dept === deptFilter;
        });

        const projected = summarized
          .map((row) => projectTemplateRowToReadableFields(row, readableFieldsLower))
          .filter((row): row is Record<string, unknown> => row !== null);

        return {
          rows: projected.slice(0, limit),
          totalRows: projected.length,
          appliedFilters,
          dataVersion: ctx.dataVersion,
          storageMode: resolveTripleStorageMode(ctx.domainDb),
        };
      },
    },
    {
      name: 'list_template_records',
      description: 'List row-level work items visible under the current V3 RLS permission scope (zero-Parquet OLTP + optional lake slice)',
      readOnly: true,
      tier: 'domain',
      dataSourceKey: 'work_items',
      sliceName: 'row_detail',
      targetKind: 'ledger_row',
      cerbosAction: 'view_detail',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          deptId: {
            type: 'string',
            description: 'Optional department or org_unit filter',
          },
          category: {
            type: 'string',
            description: 'Optional category filter (OPS or SUPPORT)',
          },
          status: {
            type: 'string',
            description: 'Optional status filter (OPEN, CLOSED, ARCHIVED)',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description: 'Maximum records to return (clamped to server maxRows)',
          },
        },
      },
      async execute(args, ctx) {
        const deptFilter = normalizeOptionalString(args.deptId);
        const categoryFilter = normalizeOptionalString(args.category);
        const statusFilter = normalizeOptionalString(args.status);
        const limit = clampLimit(args.limit, ctx.maxRows);

        const appliedFilters: Record<string, unknown> = { limit };
        if (deptFilter !== undefined) {
          appliedFilters.deptId = deptFilter;
        }
        if (categoryFilter !== undefined) {
          appliedFilters.category = categoryFilter;
        }
        if (statusFilter !== undefined) {
          appliedFilters.status = statusFilter;
        }

        if (!isPrincipalActive(ctx.principal)) {
          return {
            records: [],
            totalCount: 0,
            appliedFilters,
            dataVersion: ctx.dataVersion,
          };
        }

        const isAdmin = isEffectiveAdmin(ctx);
        const readableFieldsLower = getCustomWorkItemReadableFieldsLower(ctx);
        if (readableFieldsLower !== null && readableFieldsLower.size === 0) {
          return {
            records: [],
            totalCount: 0,
            appliedFilters,
            dataVersion: ctx.dataVersion,
          };
        }
        if (!ctx.effectivePermissions && ctx.principal.attr.allow_detail_drilldown !== true) {
          return {
            records: [],
            totalCount: 0,
            appliedFilters,
            dataVersion: ctx.dataVersion,
          };
        }

        const rawSliceRows = await readAllTemplateSliceRows(ctx, 'row_detail');
        if (rawSliceRows.length > 0) {
          let authorizedRows: readonly Record<string, unknown>[];
          if (ctx.filterRowsForTargetKind) {
            // Route through ctx.filterRowsForTargetKind so V3 RLS evaluates on unpruned raw rows
            // (including non-readable filter columns) before re-projecting to readableFields.
            const targetFiltered = await ctx.filterRowsForTargetKind('ledger_row', rawSliceRows, {
              action: 'view_detail',
            });
            authorizedRows = targetFiltered.filter((row) =>
              matchesTemplateSyntheticScope(row, ctx.principal, readableFieldsLower !== null),
            );
          } else {
            const syntheticSafe = rawSliceRows.filter((row) =>
              matchesTemplateSyntheticScope(row, ctx.principal, readableFieldsLower !== null),
            );
            authorizedRows = ctx.effectivePermissions
              ? filterTemplateRowsByV3Rls(syntheticSafe, {
                  isAdmin,
                  effectivePermissions: ctx.effectivePermissions,
                  principal: ctx.principal,
                })
              : (() => {
                  const allowedDepts = Array.isArray(ctx.principal.attr.allowed_dept_ids)
                    ? ctx.principal.attr.allowed_dept_ids
                    : [];
                  const wildcardAllowed = allowedDepts.includes('*');
                  return syntheticSafe.filter((row) => {
                    const dept = readStringField(row, ['org_unit', 'attribution_dept', 'owner_dept_id', 'dept']);
                    return wildcardAllowed || (dept !== '' && allowedDepts.includes(dept));
                  });
                })();
          }

          const filtered = authorizedRows.filter((row) => {
            const dept = readStringField(row, ['org_unit', 'attribution_dept', 'owner_dept_id', 'dept']);
            const attrDept = readStringField(row, ['attribution_dept']);
            if (deptFilter !== undefined && dept !== deptFilter && attrDept !== deptFilter) {
              return false;
            }
            if (categoryFilter !== undefined && readStringField(row, ['category']) !== categoryFilter) {
              return false;
            }
            if (statusFilter !== undefined && readStringField(row, ['status']) !== statusFilter) {
              return false;
            }
            return true;
          });

          return {
            records: filtered.slice(0, limit),
            totalCount: filtered.length,
            appliedFilters,
            dataVersion: ctx.dataVersion,
          };
        }

        // Zero-Parquet OLTP fallback driven by generic V3 RLS + V3 fieldPermissions projection
        const oltpRows = await store.list(ctx.domainDb);
        const v3Visible = ctx.effectivePermissions
          ? filterTemplateRecordsByV3Rls(oltpRows, {
              isAdmin,
              effectivePermissions: ctx.effectivePermissions,
              principal: ctx.principal,
            })
          : isAdmin
            ? [...oltpRows]
            : [];

        const filtered = v3Visible.filter((row) => {
          if (deptFilter !== undefined && row.org_unit !== deptFilter && row.attribution_dept !== deptFilter) {
            return false;
          }
          if (categoryFilter !== undefined && row.category !== categoryFilter) {
            return false;
          }
          if (statusFilter !== undefined && row.status !== statusFilter) {
            return false;
          }
          return true;
        });

        const projected = filtered
          .map((row) =>
            projectTemplateRowToReadableFields(
              row as unknown as Record<string, unknown>,
              readableFieldsLower,
            ),
          )
          .filter((row): row is Record<string, unknown> => row !== null);

        return {
          records: projected.slice(0, limit),
          totalCount: projected.length,
          appliedFilters,
          dataVersion: ctx.dataVersion,
          storageMode: resolveTripleStorageMode(ctx.domainDb),
        };
      },
    },
    {
      name: 'create_template_record',
      description: 'Create a work item record in the OLTP store (requires mcp:write scope + V3 create permission)',
      readOnly: false,
      tier: 'domain',
      dataSourceKey: 'work_items',
      requiredAction: 'create',
      destructiveHint: false,
      idempotentHint: false,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'org_unit'],
        properties: {
          title: { type: 'string', description: 'Work item title (1-160 chars)' },
          org_unit: { type: 'string', description: 'Organization unit key (e.g. org_north_ops_t1)' },
          category: { type: 'string', enum: ['OPS', 'SUPPORT'], description: 'Work item category' },
          status: { type: 'string', enum: ['OPEN', 'CLOSED', 'ARCHIVED'], description: 'Initial status' },
          metric_value: { type: 'number', minimum: 0, description: 'Numeric metric value' },
          biz_date: { type: 'string', description: 'Business date in YYYY-MM-DD format' },
          assignee_id: { type: 'string', description: 'Optional assignee user ID' },
          owner_name: { type: 'string', description: 'Optional owner display name' },
        },
      },
      async execute(args, ctx) {
        if (!isPrincipalActive(ctx.principal)) {
          throw new Error('Principal account is inactive');
        }
        const isAdmin = isEffectiveAdmin(ctx);
        if (ctx.checkDataSourceAction) {
          const check = ctx.checkDataSourceAction('work_items', 'create');
          if (!check.allowed) {
            throw new Error(`Write action "create" denied on work_items (${check.reason ?? 'forbidden'})`);
          }
        }
        const validated = validateCreateTemplateRecordInput(args);
        if (!validated.ok) {
          throw new Error(validated.message);
        }
        const actorName =
          typeof ctx.principal.attr.custom?.displayName === 'string' &&
          ctx.principal.attr.custom.displayName.trim()
            ? ctx.principal.attr.custom.displayName.trim()
            : ctx.principal.id;
        const candidate = buildCandidateTemplateRecord('PENDING', validated.data, {
          userId: ctx.principal.id,
          displayName: actorName,
        });
        if (
          !canAccessTemplateRecordByV3Rls(candidate, {
            isAdmin,
            effectivePermissions: ctx.effectivePermissions,
            principal: ctx.principal,
          })
        ) {
          throw new Error('Target record org_unit/scope is outside your V3 RLS data scope');
        }
        const created = await store.create(
          validated.data,
          { userId: ctx.principal.id, displayName: actorName },
          ctx.domainDb,
        );
        return {
          created,
          storageMode: resolveTripleStorageMode(ctx.domainDb),
          grantedScopes: ctx.grantedScopes ?? [],
        };
      },
    },
    {
      name: 'update_template_record',
      description: 'Update an existing work item record in the OLTP store (requires mcp:write scope + V3 update permission)',
      readOnly: false,
      tier: 'domain',
      dataSourceKey: 'work_items',
      requiredAction: 'update',
      destructiveHint: false,
      idempotentHint: true,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: 'Work item record ID' },
          title: { type: 'string', description: 'Updated title' },
          org_unit: { type: 'string', description: 'Updated organization unit' },
          category: { type: 'string', enum: ['OPS', 'SUPPORT'] },
          status: { type: 'string', enum: ['OPEN', 'CLOSED', 'ARCHIVED'] },
          metric_value: { type: 'number', minimum: 0 },
          biz_date: { type: 'string' },
          assignee_id: { type: 'string' },
          owner_name: { type: 'string' },
          expected_version: { type: 'integer', minimum: 1, description: 'Optional optimistic locking version' },
        },
      },
      async execute(args, ctx) {
        if (!isPrincipalActive(ctx.principal)) {
          throw new Error('Principal account is inactive');
        }
        const isAdmin = isEffectiveAdmin(ctx);
        if (ctx.checkDataSourceAction) {
          const check = ctx.checkDataSourceAction('work_items', 'update');
          if (!check.allowed) {
            throw new Error(`Write action "update" denied on work_items (${check.reason ?? 'forbidden'})`);
          }
        }
        const id = normalizeOptionalString(args.id);
        if (!id) {
          throw new Error('id is required');
        }
        const existing = await store.getById(id, ctx.domainDb);
        if (!existing) {
          throw new Error(`Record "${id}" not found`);
        }
        if (
          !canAccessTemplateRecordByV3Rls(existing, {
            isAdmin,
            effectivePermissions: ctx.effectivePermissions,
            principal: ctx.principal,
          })
        ) {
          throw new Error(`Record "${id}" is outside your V3 RLS data scope`);
        }
        const { id: _ignored, ...rest } = args;
        const validated = validateUpdateTemplateRecordInput(rest);
        if (!validated.ok) {
          throw new Error(validated.message);
        }
        const candidateNext = applyTemplateRecordPatch(existing, validated.data, ctx.principal.id);
        if (
          !canAccessTemplateRecordByV3Rls(candidateNext, {
            isAdmin,
            effectivePermissions: ctx.effectivePermissions,
            principal: ctx.principal,
          })
        ) {
          throw new Error('Updated record org_unit/scope is outside your V3 RLS data scope');
        }
        const updated = await store.update(id, validated.data, { userId: ctx.principal.id }, ctx.domainDb);
        if (!updated) {
          throw new Error(`Record "${id}" not found`);
        }
        return {
          updated,
          storageMode: resolveTripleStorageMode(ctx.domainDb),
          grantedScopes: ctx.grantedScopes ?? [],
        };
      },
    },
    {
      name: 'delete_template_record',
      description: 'Delete a work item record from the OLTP store (requires mcp:write scope + V3 delete permission)',
      readOnly: false,
      tier: 'domain',
      dataSourceKey: 'work_items',
      requiredAction: 'delete',
      destructiveHint: true,
      idempotentHint: true,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: 'Work item record ID to delete' },
          expected_version: { type: 'integer', minimum: 1, description: 'Optional optimistic locking version' },
        },
      },
      async execute(args, ctx) {
        if (!isPrincipalActive(ctx.principal)) {
          throw new Error('Principal account is inactive');
        }
        const isAdmin = isEffectiveAdmin(ctx);
        if (ctx.checkDataSourceAction) {
          const check = ctx.checkDataSourceAction('work_items', 'delete');
          if (!check.allowed) {
            throw new Error(`Write action "delete" denied on work_items (${check.reason ?? 'forbidden'})`);
          }
        }
        const id = normalizeOptionalString(args.id);
        if (!id) {
          throw new Error('id is required');
        }
        const existing = await store.getById(id, ctx.domainDb);
        if (!existing) {
          throw new Error(`Record "${id}" not found`);
        }
        if (
          !canAccessTemplateRecordByV3Rls(existing, {
            isAdmin,
            effectivePermissions: ctx.effectivePermissions,
            principal: ctx.principal,
          })
        ) {
          throw new Error(`Record "${id}" is outside your V3 RLS data scope`);
        }
        let expectedVersion: number | undefined;
        if (args.expected_version !== undefined) {
          if (
            typeof args.expected_version !== 'number' ||
            !Number.isInteger(args.expected_version) ||
            args.expected_version < 1
          ) {
            throw new Error('expected_version must be a positive integer');
          }
          expectedVersion = args.expected_version;
        }
        const deleted = await store.delete(
          id,
          ctx.domainDb,
          expectedVersion !== undefined ? { expectedVersion } : undefined,
        );
        if (!deleted) {
          throw new Error(`Record "${id}" not found`);
        }
        return {
          deletedId: id,
          storageMode: resolveTripleStorageMode(ctx.domainDb),
          grantedScopes: ctx.grantedScopes ?? [],
        };
      },
    },
  ];
}

export const DEFAULT_TEMPLATE_RECORD_STORE = createTemplateRecordStore();
export const TEMPLATE_MCP_TOOLS: readonly DomainMcpToolDef[] = createTemplateMcpTools(
  DEFAULT_TEMPLATE_RECORD_STORE,
);
