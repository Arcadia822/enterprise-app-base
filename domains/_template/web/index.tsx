import type { CoreAppDomainPlugin, DomainNavIcon, Locale } from '@local-bi/contracts';
import { TEMPLATE_SEARCH_ALIASES } from './analytics/template-schemas.ts';
import {
  TemplateAnalyticsPage,
  TemplateOverviewPage,
  TemplatePermissionsPage,
  TemplateRecordsPage,
} from './TemplateWorkbenchPages.tsx';

function OverviewNavIcon({
  size = 16,
  strokeWidth = 1.75,
  className,
}: {
  size?: number | string;
  strokeWidth?: number | string;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect width="7" height="9" x="3" y="3" rx="1" />
      <rect width="7" height="5" x="14" y="3" rx="1" />
      <rect width="7" height="9" x="14" y="12" rx="1" />
      <rect width="7" height="5" x="3" y="16" rx="1" />
    </svg>
  );
}

function RecordsNavIcon({
  size = 16,
  strokeWidth = 1.75,
  className,
}: {
  size?: number | string;
  strokeWidth?: number | string;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M9 3H5a2 2 0 0 0-2 2v4m6-6h10a2 2 0 0 1 2 2v4M9 3v18m0 0h10a2 2 0 0 0 2-2V9M9 21H5a2 2 0 0 1-2-2V9m0 0h18" />
    </svg>
  );
}

function PermissionsNavIcon({
  size = 16,
  strokeWidth = 1.75,
  className,
}: {
  size?: number | string;
  strokeWidth?: number | string;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function AnalyticsNavIcon({
  size = 16,
  strokeWidth = 1.75,
  className,
}: {
  size?: number | string;
  strokeWidth?: number | string;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M3 3v16a2 2 0 0 0 2 2h16" />
      <path d="M18 17V9" />
      <path d="M13 17V5" />
      <path d="M8 17v-3" />
    </svg>
  );
}

const NAV_ICONS: Record<string, DomainNavIcon> = {
  overview: OverviewNavIcon,
  records: RecordsNavIcon,
  permissions: PermissionsNavIcon,
  analytics: AnalyticsNavIcon,
};

const NAV_LABELS: Record<string, { readonly zh: string; readonly en: string }> = {
  overview: { zh: '示例总览', en: 'Starter Overview' },
  records: { zh: '工单台账', en: 'Work Items' },
  permissions: { zh: '权限管理', en: 'Permissions' },
  analytics: { zh: '查询预览', en: 'Analytics Preview' },
};

const ENUM_LABELS: Record<string, Record<string, { readonly zh: string; readonly en: string }>> = {
  category: {
    OPS: { zh: '运维巡检', en: 'Operations' },
    SUPPORT: { zh: '工单支持', en: 'Support' },
  },
  status: {
    OPEN: { zh: '处理中', en: 'Open' },
    CLOSED: { zh: '已完成', en: 'Closed' },
    ARCHIVED: { zh: '已归档', en: 'Archived' },
  },
};

export const templateWebPlugin: CoreAppDomainPlugin = {
  domainId: 'template-demo',
  storagePrefix: 'template_demo_bi',
  brand: {
    name: 'Starter BI Template',
    shortName: 'TPL',
    defaultLocale: 'zh',
    disclaimer: {
      zh: '模板起步域示例（仅含合成运营指标数据）：复制 domains/_template/ 即可接入新业务数据源。',
      en: 'Starter template domain (synthetic operational metrics only). Copy domains/_template/ to onboard a new dataset.',
    },
  },
  navigation: {
    defaultRoute: 'overview',
    items: Object.entries(NAV_LABELS).map(([id, label], index) => ({
      id,
      menuCode: id,
      label,
      icon: NAV_ICONS[id],
      order: index + 1,
    })),
  },
  search: {
    fieldAliases: TEMPLATE_SEARCH_ALIASES,
  },
  i18n: {
    formatEnumLabel: (group: string, code: string, locale: Locale) =>
      ENUM_LABELS[group]?.[code]?.[locale] ?? code,
  },
  sampleSummary: [
    {
      id: 'active_rows',
      label: { zh: '示例有效工单', en: 'Active Work Items' },
      value: '20',
      tone: 'positive',
    },
    {
      id: 'excluded_rows',
      label: { zh: '归档过滤行数', en: 'Archived Excluded' },
      value: '2',
      tone: 'warning',
    },
    {
      id: 'departments',
      label: { zh: '示例组织单元', en: 'Sample Org Units' },
      value: '10',
      tone: 'neutral',
    },
  ],
  getPageTitle: ({ locale, routeId }) =>
    (NAV_LABELS[routeId] ?? NAV_LABELS.overview)[locale],
  // Mount cleanly onto @local-bi/app-shell declarative slots (ZERO renderApp bypass).
  shell: {
    supportsMcpWrite: true,
    routes: [
      {
        id: 'overview',
        path: '/overview',
        render: ({ runtime, navigate }) => (
          <TemplateOverviewPage runtime={runtime} navigate={navigate} />
        ),
      },
      {
        id: 'records',
        path: '/records',
        layout: 'table',
        fullBleed: true,
        render: ({ runtime, search, navigate }) => (
          <TemplateRecordsPage runtime={runtime} search={search} navigate={navigate} />
        ),
      },
      {
        id: 'permissions',
        path: '/permissions',
        fullBleed: true,
        render: ({ runtime }) => <TemplatePermissionsPage runtime={runtime} />,
      },
      {
        id: 'analytics',
        path: '/analytics',
        render: ({ runtime }) => <TemplateAnalyticsPage runtime={runtime} />,
      },
    ],
  },
};
