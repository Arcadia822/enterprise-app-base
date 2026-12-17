import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { BiShellRuntimeContext, Locale } from '@local-bi/contracts';
import { AppPermissionsPage } from '@local-bi/app-shell/permissions';
import { formatDisplayAmount, maskDisplayValue } from '@local-bi/app-shell/shell';
import {
  DisplayMenu,
  FilterBar,
  type ActiveFilterCondition,
  type DisplayColumnItem,
  type FilterFieldDef,
  type TableDensity,
} from '@local-bi/app-shell/workbench';
import { Badge } from '@local-bi/ui-kit/arc/badge/badge.tsx';
import { Button } from '@local-bi/ui-kit/arc/button/button.tsx';
import { ScrollArea } from '@local-bi/ui-kit/arc/scroll-area';
import {
  TEMPLATE_ORG_HIERARCHY_NODES,
  TEMPLATE_SAMPLE_DEPARTMENTS,
} from '../contracts/index.ts';
import {
  buildTemplateDetailQuery,
  buildTemplateSummaryQuery,
} from './analytics/template-schemas.ts';
import styles from './TemplateWorkbench.module.css';

export interface TemplateClientRecord {
  readonly id: string;
  readonly source_id: string;
  readonly title: string;
  readonly org_unit: string;
  readonly attribution_dept: string;
  readonly category: 'OPS' | 'SUPPORT';
  readonly status: 'OPEN' | 'CLOSED' | 'ARCHIVED';
  readonly assignee_id: string;
  readonly owner_name: string;
  readonly metric_value: number;
  readonly biz_date: string;
}

const INITIAL_FALLBACK_RECORDS: readonly TemplateClientRecord[] = [
  {
    id: 'TPL-001',
    source_id: 'TPL-001',
    title: 'North Cluster Readiness Review',
    org_unit: 'org_north_ops_t1_pod_a',
    attribution_dept: 'DEPT_NORTH',
    category: 'OPS',
    status: 'OPEN',
    assignee_id: 'usr_synth_analyst',
    owner_name: 'Synth Analyst',
    metric_value: 120.5,
    biz_date: '2026-12-01',
  },
  {
    id: 'TPL-002',
    source_id: 'TPL-002',
    title: 'South Service Desk Onboarding',
    org_unit: 'org_south_support_desk_pod_a',
    attribution_dept: 'DEPT_SOUTH',
    category: 'SUPPORT',
    status: 'CLOSED',
    assignee_id: 'usr_synth_viewer',
    owner_name: 'Synth Viewer',
    metric_value: 245.0,
    biz_date: '2026-12-02',
  },
  {
    id: 'TPL-003',
    source_id: 'TPL-003',
    title: 'North Platform Capacity Audit',
    org_unit: 'org_north_ops_t2',
    attribution_dept: 'DEPT_NORTH',
    category: 'OPS',
    status: 'CLOSED',
    assignee_id: 'usr_synth_admin',
    owner_name: 'Synth Admin',
    metric_value: 180.75,
    biz_date: '2026-12-03',
  },
  {
    id: 'TPL-004',
    source_id: 'TPL-004',
    title: 'South Tier-1 Escalation Triage',
    org_unit: 'org_south_support',
    attribution_dept: 'DEPT_SOUTH',
    category: 'SUPPORT',
    status: 'OPEN',
    assignee_id: 'usr_synth_viewer',
    owner_name: 'Synth Viewer',
    metric_value: 310.25,
    biz_date: '2026-12-04',
  },
];

const WORKBENCH_COPY: Record<
  Locale,
  {
    readonly overviewIntro: string;
    readonly openRecordsCta: string;
    readonly openPermissionsCta: string;
    readonly createTitle: string;
    readonly fieldTitle: string;
    readonly fieldOrgUnit: string;
    readonly fieldCategory: string;
    readonly fieldStatus: string;
    readonly fieldMetric: string;
    readonly createBtn: string;
    readonly creatingBtn: string;
    readonly refreshBtn: string;
    readonly toggleStatusBtn: string;
    readonly deleteBtn: string;
    readonly emptyRecords: string;
    readonly searchPlaceholder: string;
    readonly colId: string;
    readonly colTitle: string;
    readonly colOrg: string;
    readonly colCategory: string;
    readonly colStatus: string;
    readonly colOwner: string;
    readonly colDate: string;
    readonly colMetric: string;
    readonly colActions: string;
    readonly queryPreviewTitle: string;
    readonly summarySqlLabel: string;
    readonly detailSqlLabel: string;
    readonly paramsLabel: string;
    readonly deptLabel: string;
    readonly allDepts: string;
    readonly searchDslPlaceholder: string;
  }
> = {
  zh: {
    overviewIntro:
      '此模板基于 @local-bi/app-shell 声明式外壳构建，开箱支持统一登录、/device MCP 写授权、V3 权限工作台、FilterBar/DisplayMenu、受控可写 HTTP CRUD 路由与零 Parquet 通用 V3 RLS。',
    openRecordsCta: '进入可写台账 CRUD',
    openPermissionsCta: '打开 V3 权限管理',
    createTitle: '新建工单记录（受控可写 HTTP 路由 + V3 动作鉴权 + 审计日志）',
    fieldTitle: '标题',
    fieldOrgUnit: '归属组织单元',
    fieldCategory: '工单类型',
    fieldStatus: '状态',
    fieldMetric: '指标值',
    createBtn: '新增记录',
    creatingBtn: '提交中...',
    refreshBtn: '刷新列表',
    toggleStatusBtn: '切换状态',
    deleteBtn: '删除',
    emptyRecords: '当前筛选或 V3 RLS 权限范围内暂无可见记录。',
    searchPlaceholder: '搜索单据号、标题、组织或负责人...',
    colId: '单据号',
    colTitle: '标题',
    colOrg: '组织单元',
    colCategory: '类型',
    colStatus: '状态',
    colOwner: '负责人',
    colDate: '业务日期',
    colMetric: '指标值',
    colActions: '操作',
    queryPreviewTitle: 'DuckDB-WASM 查询编译预览',
    summarySqlLabel: '汇总立方体 SQL (summary_cube)',
    detailSqlLabel: '明细下钻 SQL (row_detail)',
    paramsLabel: '绑定参数',
    deptLabel: '部门筛选',
    allDepts: '全部部门',
    searchDslPlaceholder: '搜索 DSL，例如：dept:DEPT_NORTH status:OPEN',
  },
  en: {
    overviewIntro:
      'Built declaratively on @local-bi/app-shell with out-of-the-box Login, /device MCP write authorization, V3 Permissions workbench, FilterBar/DisplayMenu, controlled writable HTTP CRUD routes, and zero-Parquet generic V3 RLS.',
    openRecordsCta: 'Open Writable Records CRUD',
    openPermissionsCta: 'Open V3 Permissions',
    createTitle: 'Create Work Item (Controlled Writable HTTP Route + V3 Action Authz + Audit)',
    fieldTitle: 'Title',
    fieldOrgUnit: 'Organization Unit',
    fieldCategory: 'Category',
    fieldStatus: 'Status',
    fieldMetric: 'Metric Value',
    createBtn: 'Create Record',
    creatingBtn: 'Submitting...',
    refreshBtn: 'Refresh',
    toggleStatusBtn: 'Toggle Status',
    deleteBtn: 'Delete',
    emptyRecords: 'No records visible under the active filters or V3 RLS scope.',
    searchPlaceholder: 'Search ID, title, org unit, or owner...',
    colId: 'ID',
    colTitle: 'Title',
    colOrg: 'Org Unit',
    colCategory: 'Category',
    colStatus: 'Status',
    colOwner: 'Owner',
    colDate: 'Biz Date',
    colMetric: 'Metric Value',
    colActions: 'Actions',
    queryPreviewTitle: 'DuckDB-WASM Compiled Query Preview',
    summarySqlLabel: 'Summary Cube SQL (summary_cube)',
    detailSqlLabel: 'Row Detail SQL (row_detail)',
    paramsLabel: 'Bound Params',
    deptLabel: 'Department',
    allDepts: 'All Departments',
    searchDslPlaceholder: 'Search DSL, e.g. dept:DEPT_NORTH status:OPEN',
  },
};

function resolveDomainApiUrl(path: string, apiBaseUrl?: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  if (!apiBaseUrl) return normalized;
  const trimmed = apiBaseUrl.trim().replace(/\/+$/, '');
  return trimmed === '/' ? normalized : `${trimmed}${normalized}`;
}

export interface TemplateOverviewPageProps {
  readonly runtime: BiShellRuntimeContext;
  readonly navigate: (routeOrPath: string) => void;
}

export function TemplateOverviewPage({ runtime, navigate }: TemplateOverviewPageProps) {
  const { plugin, locale } = runtime;
  const copy = WORKBENCH_COPY[locale];

  return (
    <div className={styles.pageStack} data-testid="template-overview-page">
      {plugin.brand.disclaimer ? (
        <section className={styles.card}>
          <p className={styles.mutedText}>{plugin.brand.disclaimer[locale]}</p>
        </section>
      ) : null}

      <div className={styles.kpiGrid}>
        {(plugin.sampleSummary ?? []).map((item) => (
          <div key={item.id} className={styles.kpiTile} data-tone={item.tone ?? 'neutral'}>
            <div className={styles.kpiLabel}>{item.label[locale]}</div>
            <div className={styles.kpiValue}>{item.value}</div>
          </div>
        ))}
      </div>

      <section className={styles.card}>
        <p className={styles.mutedText}>{copy.overviewIntro}</p>
        <div className={styles.actionRow} style={{ marginTop: '12px' }}>
          <Button type="button" variant="primary" size="sm" onClick={() => navigate('records')}>
            {copy.openRecordsCta}
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => navigate('permissions')}>
            {copy.openPermissionsCta}
          </Button>
        </div>
      </section>
    </div>
  );
}

export interface TemplateRecordsPageProps {
  readonly runtime: BiShellRuntimeContext;
}

export function TemplateRecordsPage({ runtime }: TemplateRecordsPageProps) {
  const { plugin, locale } = runtime;
  const copy = WORKBENCH_COPY[locale];
  const privacyMasked = Boolean(runtime.privacyMask);
  const fetchClient = runtime.fetchProtected ?? runtime.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const requestBaseUrl = runtime.fetchProtected ? undefined : runtime.apiBaseUrl;

  const [records, setRecords] = useState<readonly TemplateClientRecord[]>(INITIAL_FALLBACK_RECORDS);
  const [loading, setLoading] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [searchValue, setSearchValue] = useState<string>('');
  const [conditions, setConditions] = useState<ActiveFilterCondition[]>([]);
  const [density, setDensity] = useState<TableDensity>('standard');
  const [showGridlines, setShowGridlines] = useState<boolean>(false);
  const [sortBy, setSortBy] = useState<string>('biz_date');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');
  const [visibleColumns, setVisibleColumns] = useState<Record<string, boolean>>({
    id: true,
    title: true,
    org_unit: true,
    category: true,
    status: true,
    owner_name: true,
    biz_date: true,
    metric_value: true,
  });

  const [draftTitle, setDraftTitle] = useState<string>('');
  const [draftOrgUnit, setDraftOrgUnit] = useState<string>('org_north_ops_t1_pod_a');
  const [draftCategory, setDraftCategory] = useState<'OPS' | 'SUPPORT'>('OPS');
  const [draftStatus, setDraftStatus] = useState<'OPEN' | 'CLOSED' | 'ARCHIVED'>('OPEN');
  const [draftMetric, setDraftMetric] = useState<string>('100');

  const loadRecords = useCallback(async () => {
    if (!fetchClient || typeof window === 'undefined') {
      return;
    }
    setLoading(true);
    setErrorMessage(null);
    try {
      const res = await fetchClient(resolveDomainApiUrl('/api/domain/records', requestBaseUrl), {
        credentials: 'include',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { readonly message?: string };
        if (res.status === 401 || res.status === 403) {
          setRecords([]);
        }
        setErrorMessage(body.message ?? `HTTP ${res.status}`);
        return;
      }
      const payload = (await res.json()) as { readonly records?: readonly TemplateClientRecord[] };
      if (Array.isArray(payload.records)) {
        setRecords(payload.records);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [fetchClient, requestBaseUrl]);

  useEffect(() => {
    void loadRecords();
  }, [loadRecords]);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!fetchClient || !draftTitle.trim()) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await fetchClient(resolveDomainApiUrl('/api/domain/records', requestBaseUrl), {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: draftTitle.trim(),
          org_unit: draftOrgUnit,
          category: draftCategory,
          status: draftStatus,
          metric_value: Number(draftMetric) || 0,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { readonly message?: string };
        if (res.status === 401) {
          setRecords([]);
        }
        setErrorMessage(body.message ?? `HTTP ${res.status}`);
        return;
      }
      setDraftTitle('');
      await loadRecords();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleStatus = async (row: TemplateClientRecord) => {
    if (!fetchClient) return;
    const nextStatus = row.status === 'OPEN' ? 'CLOSED' : 'OPEN';
    setErrorMessage(null);
    try {
      const res = await fetchClient(
        resolveDomainApiUrl(`/api/domain/records/${encodeURIComponent(row.id)}`, requestBaseUrl),
        {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: nextStatus }),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { readonly message?: string };
        if (res.status === 401) {
          setRecords([]);
        }
        setErrorMessage(body.message ?? `HTTP ${res.status}`);
        return;
      }
      await loadRecords();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (row: TemplateClientRecord) => {
    if (!fetchClient) return;
    setErrorMessage(null);
    try {
      const res = await fetchClient(
        resolveDomainApiUrl(`/api/domain/records/${encodeURIComponent(row.id)}`, requestBaseUrl),
        {
          method: 'DELETE',
          credentials: 'include',
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { readonly message?: string };
        if (res.status === 401) {
          setRecords([]);
        }
        setErrorMessage(body.message ?? `HTTP ${res.status}`);
        return;
      }
      await loadRecords();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const filterFields = useMemo<FilterFieldDef[]>(
    () => [
      {
        id: 'org_unit',
        label: copy.fieldOrgUnit,
        options: TEMPLATE_ORG_HIERARCHY_NODES.map((node) => ({
          value: node.key,
          label: node.label[locale],
        })),
      },
      {
        id: 'category',
        label: copy.fieldCategory,
        options: [
          { value: 'OPS', label: plugin.i18n?.formatEnumLabel('category', 'OPS', locale) ?? 'OPS' },
          { value: 'SUPPORT', label: plugin.i18n?.formatEnumLabel('category', 'SUPPORT', locale) ?? 'SUPPORT' },
        ],
      },
      {
        id: 'status',
        label: copy.fieldStatus,
        options: [
          { value: 'OPEN', label: plugin.i18n?.formatEnumLabel('status', 'OPEN', locale) ?? 'OPEN' },
          { value: 'CLOSED', label: plugin.i18n?.formatEnumLabel('status', 'CLOSED', locale) ?? 'CLOSED' },
          { value: 'ARCHIVED', label: plugin.i18n?.formatEnumLabel('status', 'ARCHIVED', locale) ?? 'ARCHIVED' },
        ],
      },
    ],
    [copy.fieldCategory, copy.fieldOrgUnit, copy.fieldStatus, locale, plugin.i18n],
  );

  const displayColumns = useMemo<DisplayColumnItem[]>(
    () => [
      { id: 'id', label: copy.colId, primary: true, pinned: true },
      { id: 'title', label: copy.colTitle },
      { id: 'org_unit', label: copy.colOrg },
      { id: 'category', label: copy.colCategory },
      { id: 'status', label: copy.colStatus },
      { id: 'owner_name', label: copy.colOwner },
      { id: 'biz_date', label: copy.colDate },
      { id: 'metric_value', label: copy.colMetric },
    ],
    [copy],
  );

  const filteredRecords = useMemo(() => {
    const query = searchValue.trim().toLowerCase();
    const list = records.filter((row) => {
      if (query) {
        const hay = `${row.id} ${row.title} ${row.org_unit} ${row.category} ${row.status} ${row.owner_name}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      for (const cond of conditions) {
        if (cond.values.length === 0) continue;
        const val = String((row as unknown as Record<string, unknown>)[cond.field] ?? '');
        const matched = cond.values.includes(val);
        const isNegated = cond.operator === 'not' || cond.operator === 'not_in' || cond.operator === 'neq';
        if (isNegated ? matched : !matched) {
          return false;
        }
      }
      return true;
    });

    return [...list].sort((a, b) => {
      const dir = sortDirection === 'asc' ? 1 : -1;
      if (sortBy === 'metric_value') {
        return (a.metric_value - b.metric_value) * dir;
      }
      const aVal = String((a as unknown as Record<string, unknown>)[sortBy] ?? '');
      const bVal = String((b as unknown as Record<string, unknown>)[sortBy] ?? '');
      return aVal.localeCompare(bVal) * dir;
    });
  }, [conditions, records, searchValue, sortBy, sortDirection]);

  return (
    <div className={styles.pageStack} data-testid="template-records-page">
      <section className={styles.card}>
        <h3 className={styles.cardTitle}>{copy.createTitle}</h3>
        <form className={styles.formGrid} onSubmit={(e) => void handleCreate(e)} data-testid="template-create-form">
          <label className={styles.fieldGroup}>
            <span>{copy.fieldTitle}</span>
            <input
              type="text"
              className={styles.input}
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              placeholder={locale === 'zh' ? '输入工单标题' : 'Enter work item title'}
              required
            />
          </label>

          <label className={styles.fieldGroup}>
            <span>{copy.fieldOrgUnit}</span>
            <select
              className={styles.select}
              value={draftOrgUnit}
              onChange={(e) => setDraftOrgUnit(e.target.value)}
            >
              {TEMPLATE_ORG_HIERARCHY_NODES.map((node) => (
                <option key={node.key} value={node.key}>
                  {node.label[locale]}
                </option>
              ))}
            </select>
          </label>

          <label className={styles.fieldGroup}>
            <span>{copy.fieldCategory}</span>
            <select
              className={styles.select}
              value={draftCategory}
              onChange={(e) => setDraftCategory(e.target.value as 'OPS' | 'SUPPORT')}
            >
              <option value="OPS">{plugin.i18n?.formatEnumLabel('category', 'OPS', locale) ?? 'OPS'}</option>
              <option value="SUPPORT">{plugin.i18n?.formatEnumLabel('category', 'SUPPORT', locale) ?? 'SUPPORT'}</option>
            </select>
          </label>

          <label className={styles.fieldGroup}>
            <span>{copy.fieldStatus}</span>
            <select
              className={styles.select}
              value={draftStatus}
              onChange={(e) => setDraftStatus(e.target.value as 'OPEN' | 'CLOSED' | 'ARCHIVED')}
            >
              <option value="OPEN">{plugin.i18n?.formatEnumLabel('status', 'OPEN', locale) ?? 'OPEN'}</option>
              <option value="CLOSED">{plugin.i18n?.formatEnumLabel('status', 'CLOSED', locale) ?? 'CLOSED'}</option>
              <option value="ARCHIVED">{plugin.i18n?.formatEnumLabel('status', 'ARCHIVED', locale) ?? 'ARCHIVED'}</option>
            </select>
          </label>

          <label className={styles.fieldGroup}>
            <span>{copy.fieldMetric}</span>
            <input
              type="number"
              min="0"
              step="0.01"
              className={styles.input}
              value={draftMetric}
              onChange={(e) => setDraftMetric(e.target.value)}
            />
          </label>

          <div className={styles.actionRow}>
            <Button type="submit" variant="primary" size="sm" disabled={submitting}>
              {submitting ? copy.creatingBtn : copy.createBtn}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading}
              onClick={() => void loadRecords()}
            >
              {copy.refreshBtn}
            </Button>
          </div>
        </form>
      </section>

      {errorMessage ? (
        <div className={styles.errorBanner} role="alert">
          {errorMessage}
        </div>
      ) : null}

      <section className={styles.card}>
        <FilterBar
          locale={locale}
          privacyMask={privacyMasked}
          search={{
            value: searchValue,
            onChange: setSearchValue,
            placeholder: copy.searchPlaceholder,
          }}
          fields={filterFields}
          conditions={conditions}
          onConditionsChange={setConditions}
          right={
            <DisplayMenu
              locale={locale}
              density={density}
              onDensityChange={setDensity}
              showGridlines={showGridlines}
              onShowGridlinesChange={setShowGridlines}
              sortOptions={[
                { value: 'biz_date', label: copy.colDate },
                { value: 'metric_value', label: copy.colMetric },
                { value: 'title', label: copy.colTitle },
              ]}
              sortBy={sortBy}
              sortDirection={sortDirection}
              onSortByChange={setSortBy}
              onSortDirectionChange={setSortDirection}
              columns={displayColumns}
              visibleColumns={visibleColumns}
              onColumnVisibilityChange={(colId, visible) =>
                setVisibleColumns((prev) => ({ ...prev, [colId]: visible }))
              }
            />
          }
        />

        {filteredRecords.length === 0 ? (
          <p className={styles.mutedText} style={{ marginTop: '12px' }}>
            {copy.emptyRecords}
          </p>
        ) : (
          <ScrollArea axis="horizontal">
            <table
              className={styles.table}
              data-density={density}
              data-gridlines={showGridlines ? 'true' : undefined}
            >
              <thead>
                <tr>
                  {visibleColumns.id !== false ? <th>{copy.colId}</th> : null}
                  {visibleColumns.title !== false ? <th>{copy.colTitle}</th> : null}
                  {visibleColumns.org_unit !== false ? <th>{copy.colOrg}</th> : null}
                  {visibleColumns.category !== false ? <th>{copy.colCategory}</th> : null}
                  {visibleColumns.status !== false ? <th>{copy.colStatus}</th> : null}
                  {visibleColumns.owner_name !== false ? <th>{copy.colOwner}</th> : null}
                  {visibleColumns.biz_date !== false ? <th>{copy.colDate}</th> : null}
                  {visibleColumns.metric_value !== false ? (
                    <th className={styles.numericCell}>{copy.colMetric}</th>
                  ) : null}
                  <th>{copy.colActions}</th>
                </tr>
              </thead>
              <tbody>
                {filteredRecords.map((row) => (
                  <tr key={row.id}>
                    {visibleColumns.id !== false ? <td>{row.id}</td> : null}
                    {visibleColumns.title !== false ? <td>{row.title}</td> : null}
                    {visibleColumns.org_unit !== false ? <td>{row.org_unit}</td> : null}
                    {visibleColumns.category !== false ? (
                      <td>
                        <Badge size="sm" tone="neutral">
                          {plugin.i18n?.formatEnumLabel('category', row.category, locale) ?? row.category}
                        </Badge>
                      </td>
                    ) : null}
                    {visibleColumns.status !== false ? (
                      <td>
                        <Badge
                          size="sm"
                          tone={row.status === 'OPEN' ? 'warning' : row.status === 'CLOSED' ? 'success' : 'neutral'}
                        >
                          {plugin.i18n?.formatEnumLabel('status', row.status, locale) ?? row.status}
                        </Badge>
                      </td>
                    ) : null}
                    {visibleColumns.owner_name !== false ? (
                      <td>{maskDisplayValue(row.owner_name, privacyMasked, 'name')}</td>
                    ) : null}
                    {visibleColumns.biz_date !== false ? <td>{row.biz_date}</td> : null}
                    {visibleColumns.metric_value !== false ? (
                      <td className={styles.numericCell}>
                        {formatDisplayAmount(row.metric_value, privacyMasked)}
                      </td>
                    ) : null}
                    <td>
                      <div className={styles.actionRow}>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => void handleToggleStatus(row)}
                        >
                          {copy.toggleStatusBtn}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => void handleDelete(row)}
                        >
                          {copy.deleteBtn}
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        )}
      </section>
    </div>
  );
}

export interface TemplatePermissionsPageProps {
  readonly runtime: BiShellRuntimeContext;
}

export function TemplatePermissionsPage({ runtime }: TemplatePermissionsPageProps) {
  const fetchClient = runtime.fetchProtected ?? runtime.fetchImpl;
  const requestBaseUrl = runtime.fetchProtected ? undefined : runtime.apiBaseUrl;
  const roleAdmin = Boolean(runtime.user?.roles.includes('platform_admin'));
  const [effectiveAdmin, setEffectiveAdmin] = useState<boolean>(roleAdmin);

  useEffect(() => {
    setEffectiveAdmin(roleAdmin);
    if (roleAdmin || !fetchClient || typeof window === 'undefined') return;
    let cancelled = false;
    void fetchClient(resolveDomainApiUrl('/api/permissions/effective', requestBaseUrl), {
      credentials: 'include',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { readonly isAdmin?: boolean } | null) => {
        if (!cancelled && data?.isAdmin === true) {
          setEffectiveAdmin(true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [fetchClient, requestBaseUrl, roleAdmin, runtime.user?.userId]);

  return (
    <div data-testid="template-permissions-page">
      <AppPermissionsPage
        domainId={runtime.plugin.domainId}
        locale={runtime.locale}
        privacyMask={runtime.privacyMask}
        apiBaseUrl={requestBaseUrl}
        fetchProtected={fetchClient}
        authUser={runtime.user}
        authSession={runtime.session}
        isGuest={runtime.isGuest}
        isAdmin={effectiveAdmin}
        showBuiltInTabs
      />
    </div>
  );
}

export interface TemplateAnalyticsPageProps {
  readonly runtime: BiShellRuntimeContext;
}

export function TemplateAnalyticsPage({ runtime }: TemplateAnalyticsPageProps) {
  const copy = WORKBENCH_COPY[runtime.locale];
  const [selectedDept, setSelectedDept] = useState<string>('all');
  const [searchRaw, setSearchRaw] = useState<string>('');

  const compiledQueries = useMemo(() => {
    try {
      const summary = buildTemplateSummaryQuery({
        dept: selectedDept === 'all' ? undefined : selectedDept,
      });
      const detail = buildTemplateDetailQuery({
        searchRaw,
        dept: selectedDept === 'all' ? undefined : selectedDept,
        limit: 50,
      });
      return { summary, detail, error: null as string | null };
    } catch (err) {
      return {
        summary: buildTemplateSummaryQuery(),
        detail: buildTemplateDetailQuery({ limit: 50 }),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [searchRaw, selectedDept]);

  return (
    <div className={styles.pageStack} data-testid="template-analytics-page">
      <section className={styles.card}>
        <div className={styles.toolbarRow}>
          <label className={styles.fieldGroup}>
            <span>{copy.deptLabel}</span>
            <select
              className={styles.select}
              value={selectedDept}
              onChange={(e) => setSelectedDept(e.target.value)}
            >
              <option value="all">{copy.allDepts}</option>
              {TEMPLATE_SAMPLE_DEPARTMENTS.map((dept) => (
                <option key={dept} value={dept}>
                  {dept}
                </option>
              ))}
            </select>
          </label>

          <label className={styles.fieldGroup} style={{ flex: '1 1 260px' }}>
            <span>{copy.queryPreviewTitle}</span>
            <input
              type="search"
              className={styles.input}
              value={searchRaw}
              onChange={(e) => setSearchRaw(e.target.value)}
              placeholder={copy.searchDslPlaceholder}
            />
          </label>
        </div>
      </section>

      <section className={styles.card}>
        <h3 className={styles.cardTitle}>{copy.queryPreviewTitle}</h3>
        {compiledQueries.error ? (
          <div className={styles.errorBanner}>{compiledQueries.error}</div>
        ) : null}
        <div>
          <strong>{copy.summarySqlLabel}</strong>
          <pre className={styles.codeBlock}>{compiledQueries.summary.sql}</pre>
          <span className={styles.mutedText}>
            {copy.paramsLabel}: {JSON.stringify(compiledQueries.summary.params)}
          </span>
        </div>
        <div style={{ marginTop: '12px' }}>
          <strong>{copy.detailSqlLabel}</strong>
          <pre className={styles.codeBlock}>{compiledQueries.detail.sql}</pre>
          <span className={styles.mutedText}>
            {copy.paramsLabel}: {JSON.stringify(compiledQueries.detail.params)}
          </span>
        </div>
      </section>
    </div>
  );
}
