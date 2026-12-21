import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { BiShellRuntimeContext, Locale } from '@local-bi/contracts';
import {
  DataTablePageLayout,
  EntityDetailPageLayout,
  ImageCompare,
  InboxListItem,
  InboxPageLayout,
  LightboxGallery,
  type DataTableColumn,
  type EntityPropertyItem,
  type LightboxImage,
  type SavedViewCustomItem,
} from '@local-bi/app-shell/layouts';
import { AppPermissionsPage } from '@local-bi/app-shell/permissions';
import { formatDisplayAmount, maskDisplayValue } from '@local-bi/app-shell/shell';
import type { ActiveFilterCondition, FilterFieldDef } from '@local-bi/app-shell/workbench';
import { Badge } from '@local-bi/ui-kit/arc/badge/badge.tsx';
import { Button } from '@local-bi/ui-kit/arc/button/button.tsx';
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

type TemplateRecordRow = { readonly [K in keyof TemplateClientRecord]: TemplateClientRecord[K] };

interface SavedTemplateView {
  readonly id: string;
  readonly name: string;
  readonly search: string;
  readonly conditions: ActiveFilterCondition[];
  readonly groupBy: string;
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

export function escapeXml(value: string): string {
  const wellFormed = value.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD',
  );
  return wellFormed
    // Strip XML 1.0 illegal control characters and non-characters
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getStatusBadgeTone(
  status: TemplateClientRecord['status'],
): 'warning' | 'success' | 'neutral' {
  if (status === 'OPEN') return 'warning';
  if (status === 'CLOSED') return 'success';
  return 'neutral';
}

function makeSampleSvgDataUri(
  title: string,
  subtitle: string,
  accent: string,
  bgStart: string,
  bgEnd: string,
): string {
  const safeTitle = escapeXml(title);
  const safeSubtitle = escapeXml(subtitle);
  const safeAccent = escapeXml(accent);
  const safeBgStart = escapeXml(bgStart);
  const safeBgEnd = escapeXml(bgEnd);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${safeBgStart}"/><stop offset="100%" stop-color="${safeBgEnd}"/></linearGradient></defs><rect width="1200" height="800" fill="url(#g)"/><rect x="72" y="72" width="1056" height="656" rx="28" fill="none" stroke="${safeAccent}" stroke-opacity="0.35" stroke-width="4"/><circle cx="960" cy="240" r="96" fill="${safeAccent}" fill-opacity="0.18"/><rect x="132" y="180" width="420" height="24" rx="12" fill="${safeAccent}" fill-opacity="0.55"/><rect x="132" y="232" width="300" height="16" rx="8" fill="${safeAccent}" fill-opacity="0.3"/><text x="132" y="520" font-family="system-ui, sans-serif" font-size="52" font-weight="600" fill="#f8fafc">${safeTitle}</text><text x="132" y="582" font-family="system-ui, sans-serif" font-size="28" fill="#cbd5e1">${safeSubtitle}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function buildRecordSampleImages(
  record: TemplateClientRecord,
  locale: Locale,
  privacyMasked = false,
): readonly LightboxImage[] {
  const isZh = locale === 'zh';
  const safeOwner = maskDisplayValue(record.owner_name, privacyMasked, 'name');
  return [
    {
      id: `${record.id}-before`,
      src: makeSampleSvgDataUri(
        `${record.id} · ${isZh ? '变更前快照' : 'Before Snapshot'}`,
        `${record.title} · ${record.biz_date}`,
        '#f59e0b',
        '#1e293b',
        '#0f172a',
      ),
      width: 1200,
      height: 800,
      alt: `${record.title} before`,
      title: isZh ? '变更前快照' : 'Before Snapshot',
      caption: `${record.id} · ${record.biz_date}`,
    },
    {
      id: `${record.id}-after`,
      src: makeSampleSvgDataUri(
        `${record.id} · ${isZh ? '变更后快照' : 'After Snapshot'}`,
        `${record.title} · ${record.org_unit}`,
        '#10b981',
        '#0f2922',
        '#064e3b',
      ),
      width: 1200,
      height: 800,
      alt: `${record.title} after`,
      title: isZh ? '变更后快照' : 'After Snapshot',
      caption: `${record.id} · ${record.org_unit}`,
    },
    {
      id: `${record.id}-detail`,
      src: makeSampleSvgDataUri(
        `${record.id} · ${isZh ? '详情附件' : 'Detail Attachment'}`,
        `${safeOwner} · ${record.status}`,
        '#38bdf8',
        '#172554',
        '#0f172a',
      ),
      width: 1200,
      height: 800,
      alt: `${record.title} detail`,
      title: isZh ? '详情附件' : 'Detail Attachment',
      caption: `${record.id} · ${record.status}`,
    },
  ];
}

const WORKBENCH_COPY: Record<
  Locale,
  {
    readonly overviewIntro: string;
    readonly openRecordsCta: string;
    readonly openInboxCta: string;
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
    readonly viewAll: string;
    readonly viewOpen: string;
    readonly viewClosed: string;
    readonly layoutTable: string;
    readonly layoutInbox: string;
    readonly groupNone: string;
    readonly summaryMetricTotal: string;
    readonly detailBack: string;
    readonly detailBreadcrumbList: string;
    readonly detailProperties: string;
    readonly detailGalleryHeading: string;
    readonly detailCompareHeading: string;
    readonly detailBefore: string;
    readonly detailAfter: string;
  }
> = {
  zh: {
    overviewIntro:
      '基于标准底座构建的起步示例：内置统一导航、数据表视图筛选与展示设置、单行面包屑详情页、双栏分屏及画廊预览。',
    openRecordsCta: '进入工单台账',
    openInboxCta: '打开分屏处理',
    openPermissionsCta: '权限管理',
    createTitle: '快速新建记录',
    fieldTitle: '标题',
    fieldOrgUnit: '归属组织',
    fieldCategory: '类型',
    fieldStatus: '状态',
    fieldMetric: '指标值',
    createBtn: '新增记录',
    creatingBtn: '提交中...',
    refreshBtn: '刷新',
    toggleStatusBtn: '切换状态',
    deleteBtn: '删除',
    emptyRecords: '当前筛选条件下暂无可见记录。',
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
    queryPreviewTitle: '查询编译预览',
    summarySqlLabel: '汇总查询',
    detailSqlLabel: '明细查询',
    paramsLabel: '参数',
    deptLabel: '部门筛选',
    allDepts: '全部部门',
    searchDslPlaceholder: '例如：dept:DEPT_NORTH status:OPEN',
    viewAll: '全部记录',
    viewOpen: '处理中',
    viewClosed: '已完成',
    layoutTable: '表格',
    layoutInbox: '分屏',
    groupNone: '不分组',
    summaryMetricTotal: '指标合计',
    detailBack: '返回台账列表',
    detailBreadcrumbList: '工单台账',
    detailProperties: '基础属性',
    detailGalleryHeading: '附件画廊',
    detailCompareHeading: '变更前后对比',
    detailBefore: '变更前',
    detailAfter: '变更后',
  },
  en: {
    overviewIntro:
      'Starter workspace built on the standard base with unified navigation, view tabs, advanced filters, display settings, single-line detail breadcrumbs, inbox split view, and photo lightbox.',
    openRecordsCta: 'Open Work Items',
    openInboxCta: 'Open Split Inbox',
    openPermissionsCta: 'Permissions',
    createTitle: 'Quick Create Record',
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
    emptyRecords: 'No records visible under the active filters.',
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
    queryPreviewTitle: 'Compiled Query Preview',
    summarySqlLabel: 'Summary Query',
    detailSqlLabel: 'Detail Query',
    paramsLabel: 'Params',
    deptLabel: 'Department',
    allDepts: 'All Departments',
    searchDslPlaceholder: 'e.g. dept:DEPT_NORTH status:OPEN',
    viewAll: 'All Records',
    viewOpen: 'Open',
    viewClosed: 'Closed',
    layoutTable: 'Table',
    layoutInbox: 'Inbox',
    groupNone: 'No grouping',
    summaryMetricTotal: 'Metric Total',
    detailBack: 'Back to work items',
    detailBreadcrumbList: 'Work Items',
    detailProperties: 'Properties',
    detailGalleryHeading: 'Attachments Gallery',
    detailCompareHeading: 'Before / After Compare',
    detailBefore: 'Before',
    detailAfter: 'After',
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
      <div className={styles.kpiGrid}>
        {(plugin.sampleSummary ?? []).map((item) => (
          <div key={item.id} className={styles.kpiTile} data-bi-panel="true" data-tone={item.tone ?? 'neutral'}>
            <div className={styles.kpiLabel}>{item.label[locale]}</div>
            <div className={styles.kpiValue}>{item.value}</div>
          </div>
        ))}
      </div>

      <section className={styles.card} data-bi-panel="true">
        <p className={styles.mutedText}>{copy.overviewIntro}</p>
        <div className={styles.actionRow} style={{ marginTop: '12px' }}>
          <Button type="button" variant="primary" size="sm" onClick={() => navigate('/records')}>
            {copy.openRecordsCta}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => navigate('/records?view=inbox')}
          >
            {copy.openInboxCta}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => navigate('/permissions')}>
            {copy.openPermissionsCta}
          </Button>
        </div>
      </section>
    </div>
  );
}

export interface TemplateRecordsPageProps {
  readonly runtime: BiShellRuntimeContext;
  readonly search?: string;
  readonly navigate?: (routeOrPath: string) => void;
}

export function TemplateRecordsPage({
  runtime,
  search = '',
  navigate,
}: TemplateRecordsPageProps) {
  const { plugin, locale } = runtime;
  const copy = WORKBENCH_COPY[locale];
  const privacyMasked = Boolean(runtime.privacyMask);
  const fetchClient =
    runtime.fetchProtected ?? runtime.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const requestBaseUrl = runtime.fetchProtected ? undefined : runtime.apiBaseUrl;

  const urlParams = useMemo(() => new URLSearchParams(search), [search]);
  const queryRecordId = urlParams.get('id')?.trim() || null;
  const queryLayout = urlParams.get('view') === 'inbox' ? 'inbox' : 'table';

  const [records, setRecords] = useState<readonly TemplateClientRecord[]>(INITIAL_FALLBACK_RECORDS);
  const [loading, setLoading] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [searchValue, setSearchValue] = useState<string>('');
  const [conditions, setConditions] = useState<ActiveFilterCondition[]>([]);
  const [activeViewId, setActiveViewId] = useState<string>('all');
  const [customViews, setCustomViews] = useState<readonly SavedTemplateView[]>([]);
  const [groupBy, setGroupBy] = useState<string>('none');
  const [activeLayout, setActiveLayout] = useState<'table' | 'inbox'>(queryLayout);
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(queryRecordId);
  const [inboxActiveId, setInboxActiveId] = useState<string>(INITIAL_FALLBACK_RECORDS[0]!.id);

  const [draftTitle, setDraftTitle] = useState<string>('');
  const [draftOrgUnit, setDraftOrgUnit] = useState<string>('org_north_ops_t1_pod_a');
  const [draftCategory, setDraftCategory] = useState<'OPS' | 'SUPPORT'>('OPS');
  const [draftStatus, setDraftStatus] = useState<'OPEN' | 'CLOSED' | 'ARCHIVED'>('OPEN');
  const [draftMetric, setDraftMetric] = useState<string>('100');

  useEffect(() => {
    setSelectedRecordId(queryRecordId);
  }, [queryRecordId]);

  useEffect(() => {
    setActiveLayout(queryLayout);
  }, [queryLayout]);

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

  const openDetail = useCallback(
    (recordId: string) => {
      setSelectedRecordId(recordId);
      navigate?.(`/records?id=${encodeURIComponent(recordId)}`);
    },
    [navigate],
  );

  const closeDetail = useCallback(() => {
    setSelectedRecordId(null);
    navigate?.('/records');
  }, [navigate]);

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

  const handleToggleStatus = useCallback(
    async (row: TemplateClientRecord) => {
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
    },
    [fetchClient, loadRecords, requestBaseUrl],
  );

  const handleDelete = useCallback(
    async (row: TemplateClientRecord) => {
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
    },
    [fetchClient, loadRecords, requestBaseUrl],
  );

  const selectedRecord = useMemo(
    () => (selectedRecordId ? records.find((r) => r.id === selectedRecordId) ?? null : null),
    [records, selectedRecordId],
  );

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
          {
            value: 'SUPPORT',
            label: plugin.i18n?.formatEnumLabel('category', 'SUPPORT', locale) ?? 'SUPPORT',
          },
        ],
      },
      {
        id: 'status',
        label: copy.fieldStatus,
        options: [
          { value: 'OPEN', label: plugin.i18n?.formatEnumLabel('status', 'OPEN', locale) ?? 'OPEN' },
          {
            value: 'CLOSED',
            label: plugin.i18n?.formatEnumLabel('status', 'CLOSED', locale) ?? 'CLOSED',
          },
          {
            value: 'ARCHIVED',
            label: plugin.i18n?.formatEnumLabel('status', 'ARCHIVED', locale) ?? 'ARCHIVED',
          },
        ],
      },
    ],
    [copy.fieldCategory, copy.fieldOrgUnit, copy.fieldStatus, locale, plugin.i18n],
  );

  const tableRows = useMemo<TemplateRecordRow[]>(() => {
    if (activeViewId === 'open') {
      return records.filter((r) => r.status === 'OPEN');
    }
    if (activeViewId === 'closed') {
      return records.filter((r) => r.status === 'CLOSED');
    }
    return [...records];
  }, [activeViewId, records]);

  const columns = useMemo<DataTableColumn<TemplateRecordRow>[]>(
    () => [
      {
        key: 'id',
        label: copy.colId,
        width: 120,
        pinned: true,
        render: (val) => <span className={styles.monoCell}>{String(val ?? '')}</span>,
      },
      {
        key: 'title',
        label: copy.colTitle,
        width: 240,
      },
      {
        key: 'org_unit',
        label: copy.colOrg,
        width: 200,
      },
      {
        key: 'category',
        label: copy.colCategory,
        width: 112,
        render: (_val, row) => (
          <Badge size="sm" tone="neutral">
            {plugin.i18n?.formatEnumLabel('category', row.category, locale) ?? row.category}
          </Badge>
        ),
      },
      {
        key: 'status',
        label: copy.colStatus,
        width: 108,
        render: (_val, row) => (
          <Badge size="sm" tone={getStatusBadgeTone(row.status)}>
            {plugin.i18n?.formatEnumLabel('status', row.status, locale) ?? row.status}
          </Badge>
        ),
      },
      {
        key: 'owner_name',
        label: copy.colOwner,
        width: 132,
        render: (_val, row) => maskDisplayValue(row.owner_name, privacyMasked, 'name'),
      },
      {
        key: 'biz_date',
        label: copy.colDate,
        width: 120,
        render: (val) => <span className={styles.monoCell}>{String(val ?? '')}</span>,
      },
      {
        key: 'metric_value',
        label: copy.colMetric,
        width: 120,
        numeric: true,
        render: (_val, row) => (
          <span className={styles.monoCell}>
            {formatDisplayAmount(row.metric_value, privacyMasked)}
          </span>
        ),
      },
      {
        key: 'source_id',
        label: copy.colActions,
        width: 168,
        sortable: false,
        render: (_val, row) => (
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
        ),
      },
    ],
    [copy, handleDelete, handleToggleStatus, locale, plugin.i18n, privacyMasked],
  );

  const handleSelectBuiltInView = (viewId: string) => {
    setActiveViewId(viewId);
    setConditions([]);
    setSearchValue('');
    setGroupBy('none');
  };

  const handleSelectCustomView = (viewId: string) => {
    const found = customViews.find((v) => v.id === viewId);
    if (!found) return;
    setActiveViewId(viewId);
    setSearchValue(found.search);
    setConditions([...found.conditions]);
    setGroupBy(found.groupBy);
  };

  const isViewDirty =
    searchValue.trim().length > 0 || conditions.length > 0 || groupBy !== 'none';

  // Record detail mode -> single-line AppShell breadcrumb header + LightboxGallery + ImageCompare
  if (selectedRecord) {
    const images = buildRecordSampleImages(selectedRecord, locale, privacyMasked);
    const statusTone = getStatusBadgeTone(selectedRecord.status);
    const properties: readonly EntityPropertyItem[] = [
      { key: 'id', label: copy.colId, value: <span className={styles.monoCell}>{selectedRecord.id}</span> },
      {
        key: 'status',
        label: copy.colStatus,
        value: (
          <Badge size="sm" tone={statusTone}>
            {plugin.i18n?.formatEnumLabel('status', selectedRecord.status, locale) ??
              selectedRecord.status}
          </Badge>
        ),
      },
      {
        key: 'category',
        label: copy.colCategory,
        value:
          plugin.i18n?.formatEnumLabel('category', selectedRecord.category, locale) ??
          selectedRecord.category,
      },
      { key: 'org', label: copy.colOrg, value: selectedRecord.org_unit },
      {
        key: 'owner',
        label: copy.colOwner,
        value: maskDisplayValue(selectedRecord.owner_name, privacyMasked, 'name'),
      },
      { key: 'date', label: copy.colDate, value: selectedRecord.biz_date },
      {
        key: 'metric',
        label: copy.colMetric,
        value: formatDisplayAmount(selectedRecord.metric_value, privacyMasked),
      },
    ];

    return (
      <EntityDetailPageLayout
        testId="template-record-detail-page"
        onBack={closeDetail}
        backLabel={copy.detailBack}
        breadcrumbAriaLabel={locale === 'zh' ? '面包屑导航' : 'Breadcrumb'}
        breadcrumbs={[
          {
            id: 'records',
            label: copy.detailBreadcrumbList,
            onSelect: closeDetail,
            testId: 'template-detail-crumb-list',
          },
          {
            id: selectedRecord.id,
            label: selectedRecord.id,
            testId: 'template-detail-crumb-current',
          },
        ]}
        actions={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void handleToggleStatus(selectedRecord)}
            data-testid="template-detail-toggle-status"
          >
            {copy.toggleStatusBtn}
          </Button>
        }
        title={selectedRecord.title}
        badges={
          <Badge size="sm" tone={statusTone}>
            {plugin.i18n?.formatEnumLabel('status', selectedRecord.status, locale) ??
              selectedRecord.status}
          </Badge>
        }
        propertiesHeading={copy.detailProperties}
        properties={properties}
      >
        <section className={styles.detailSection}>
          <h3 className={styles.cardTitle}>{copy.detailGalleryHeading}</h3>
          <LightboxGallery
            images={images}
            locale={locale}
            minColumnWidth={180}
            gap={10}
            testId="template-detail-lightbox"
          />
        </section>

        <section className={styles.detailSection}>
          <h3 className={styles.cardTitle}>{copy.detailCompareHeading}</h3>
          <ImageCompare
            before={<img src={images[0]!.src} alt={images[0]!.alt} />}
            after={<img src={images[1]!.src} alt={images[1]!.alt} />}
            labels={[copy.detailBefore, copy.detailAfter]}
            label={copy.detailCompareHeading}
            testId="template-detail-compare"
          />
        </section>
      </EntityDetailPageLayout>
    );
  }

  // Split Inbox mode -> demonstrates AppShell header divider automatically enabled for Inbox layout
  if (activeLayout === 'inbox') {
    const activeItem = records.find((r) => r.id === inboxActiveId) ?? records[0] ?? null;
    return (
      <InboxPageLayout
        testId="template-records-inbox"
        actions={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              setActiveLayout('table');
              navigate?.('/records');
            }}
            data-testid="template-switch-to-table"
          >
            {copy.layoutTable}
          </Button>
        }
        list={records.map((item) => (
          <InboxListItem
            key={item.id}
            selected={activeItem?.id === item.id}
            onClick={() => setInboxActiveId(item.id)}
          >
            <div className={styles.inboxItemRow}>
              <span className={styles.monoCell}>{item.id}</span>
              <span className={styles.inboxItemTitle}>{item.title}</span>
            </div>
          </InboxListItem>
        ))}
        detail={
          activeItem ? (
            <div className={styles.pageStack}>
              <div className={styles.toolbarRow}>
                <h2 className={styles.cardTitle} style={{ margin: 0 }}>
                  {activeItem.title}
                </h2>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => openDetail(activeItem.id)}
                >
                  {locale === 'zh' ? '查看完整详情' : 'Open full detail'}
                </Button>
              </div>
              <p className={styles.mutedText}>
                {activeItem.id} · {activeItem.org_unit} · {activeItem.biz_date}
              </p>
            </div>
          ) : null
        }
      />
    );
  }

  const customViewItems: SavedViewCustomItem[] = customViews.map((v) => ({
    id: v.id,
    label: v.name,
  }));

  const createStrip = (
    <form
      className={styles.inlineCreateBar}
      onSubmit={(e) => void handleCreate(e)}
      data-testid="template-create-form"
    >
      <input
        type="text"
        className={styles.input}
        value={draftTitle}
        onChange={(e) => setDraftTitle(e.target.value)}
        placeholder={locale === 'zh' ? '新增记录标题...' : 'New item title...'}
        aria-label={copy.fieldTitle}
        required
      />
      <select
        className={styles.select}
        value={draftOrgUnit}
        aria-label={copy.fieldOrgUnit}
        onChange={(e) => setDraftOrgUnit(e.target.value)}
      >
        {TEMPLATE_ORG_HIERARCHY_NODES.map((node) => (
          <option key={node.key} value={node.key}>
            {node.label[locale]}
          </option>
        ))}
      </select>
      <select
        className={styles.select}
        value={draftCategory}
        aria-label={copy.fieldCategory}
        onChange={(e) => setDraftCategory(e.target.value as 'OPS' | 'SUPPORT')}
      >
        <option value="OPS">
          {plugin.i18n?.formatEnumLabel('category', 'OPS', locale) ?? 'OPS'}
        </option>
        <option value="SUPPORT">
          {plugin.i18n?.formatEnumLabel('category', 'SUPPORT', locale) ?? 'SUPPORT'}
        </option>
      </select>
      <select
        className={styles.select}
        value={draftStatus}
        aria-label={copy.fieldStatus}
        onChange={(e) => setDraftStatus(e.target.value as 'OPEN' | 'CLOSED' | 'ARCHIVED')}
      >
        <option value="OPEN">
          {plugin.i18n?.formatEnumLabel('status', 'OPEN', locale) ?? 'OPEN'}
        </option>
        <option value="CLOSED">
          {plugin.i18n?.formatEnumLabel('status', 'CLOSED', locale) ?? 'CLOSED'}
        </option>
        <option value="ARCHIVED">
          {plugin.i18n?.formatEnumLabel('status', 'ARCHIVED', locale) ?? 'ARCHIVED'}
        </option>
      </select>
      <input
        type="number"
        min="0"
        step="0.01"
        className={styles.inputNarrow}
        value={draftMetric}
        aria-label={copy.fieldMetric}
        onChange={(e) => setDraftMetric(e.target.value)}
      />
      <Button type="submit" variant="primary" size="sm" disabled={submitting}>
        {submitting ? copy.creatingBtn : copy.createBtn}
      </Button>
    </form>
  );

  return (
    <DataTablePageLayout<TemplateRecordRow>
      testId="template-records-page"
      tableTestId="template-records-table"
      locale={locale}
      privacyMask={privacyMasked}
      savedViews={{
        ariaLabel: locale === 'zh' ? '视图标签' : 'Saved views',
        builtInViews: [
          { id: 'all', label: copy.viewAll },
          { id: 'open', label: copy.viewOpen },
          { id: 'closed', label: copy.viewClosed },
        ],
        customViews: customViewItems,
        activeViewId,
        onSelectBuiltIn: handleSelectBuiltInView,
        onSelectCustom: handleSelectCustomView,
        onDeleteCustom: (id) => {
          setCustomViews((prev) => prev.filter((v) => v.id !== id));
          if (activeViewId === id) setActiveViewId('all');
        },
        onReorderCustom: (orderedIds) => {
          setCustomViews((prev) => {
            const byId = new Map(prev.map((v) => [v.id, v]));
            return orderedIds.map((id) => byId.get(id)).filter((v): v is SavedTemplateView => Boolean(v));
          });
        },
        testIdPrefix: 'template-view',
      }}
      search={{
        value: searchValue,
        onChange: setSearchValue,
        placeholder: copy.searchPlaceholder,
      }}
      filterFields={filterFields}
      conditions={conditions}
      onConditionsChange={setConditions}
      saveView={{
        isDirty: isViewDirty,
        onReset: () => handleSelectBuiltInView('all'),
        onSave: (name) => {
          const id = `custom-${Date.now()}`;
          setCustomViews((prev) => [
            ...prev,
            { id, name, search: searchValue, conditions: [...conditions], groupBy },
          ]);
          setActiveViewId(id);
        },
        builtInNames: [copy.viewAll, copy.viewOpen, copy.viewClosed],
        existingCustomNames: customViews.map((v) => v.name),
      }}
      displayMenu={{
        layouts: [
          { value: 'table', label: copy.layoutTable },
          { value: 'inbox', label: copy.layoutInbox },
        ],
        layout: activeLayout,
        onLayoutChange: (next) => {
          if (next === 'inbox') {
            setActiveLayout('inbox');
            navigate?.('/records?view=inbox');
          } else {
            setActiveLayout('table');
            navigate?.('/records');
          }
        },
        groupOptions: [
          { value: 'none', label: copy.groupNone },
          { value: 'status', label: copy.colStatus },
          { value: 'category', label: copy.colCategory },
          { value: 'org_unit', label: copy.colOrg },
        ],
        showSummaryBarControl: true,
      }}
      groupBy={groupBy}
      onGroupByChange={setGroupBy}
      formatGroupLabel={(groupKey, _rows, field) => {
        if (field === 'status' || field === 'category') {
          return plugin.i18n?.formatEnumLabel(field, groupKey, locale) ?? groupKey;
        }
        return groupKey;
      }}
      actions={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={loading}
          onClick={() => void loadRecords()}
        >
          {copy.refreshBtn}
        </Button>
      }
      banners={
        <>
          {errorMessage ? (
            <div className={styles.errorBanner} role="alert">
              {errorMessage}
            </div>
          ) : null}
          {createStrip}
        </>
      }
      rows={tableRows}
      columns={columns}
      rowKey="id"
      defaultSort={{ key: 'biz_date', direction: 'desc' }}
      defaultShowSummaryBar
      rowCountLabel={(visibleRows) =>
        locale === 'zh' ? `${visibleRows.length} 条记录` : `${visibleRows.length} records`
      }
      summaryItems={(visibleRows) => {
        const filteredTotal = visibleRows.reduce((sum, item) => sum + item.metric_value, 0);
        return [
          {
            id: 'metric_total',
            label: copy.summaryMetricTotal,
            value: formatDisplayAmount(filteredTotal, privacyMasked),
          },
        ];
      }}
      emptyMessage={copy.emptyRecords}
      onRowClick={(row) => openDetail(row.id)}
      getRowTestId={(row) => `template-record-row-${row.id}`}
    />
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
    <div data-testid="template-permissions-page" className={styles.fullBleedHost}>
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
      <section className={styles.card} data-bi-panel="true">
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

      <section className={styles.card} data-bi-panel="true">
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
