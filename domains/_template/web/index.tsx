import type { CoreAppDomainPlugin, DomainNavIcon, Locale } from '@local-bi/contracts';
import { defineNamespace } from '@local-bi/i18n';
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

export const templateI18nNamespace = defineNamespace({
  name: 'template',
  zh: {
    nav: {
      overview: '示例总览',
      records: '工单台账',
      permissions: '权限管理',
      analytics: '查询预览',
    },
    enums: {
      category: {
        OPS: '运维巡检',
        SUPPORT: '工单支持',
      },
      status: {
        OPEN: '处理中',
        CLOSED: '已完成',
        ARCHIVED: '已归档',
      },
    },
    summary: {
      active_rows: '示例有效工单',
      excluded_rows: '归档过滤行数',
      departments: '示例组织单元',
    },
  },
  en: {
    nav: {
      overview: 'Starter Overview',
      records: 'Work Items',
      permissions: 'Permissions',
      analytics: 'Analytics Preview',
    },
    enums: {
      category: {
        OPS: 'Operations',
        SUPPORT: 'Support',
      },
      status: {
        OPEN: 'Open',
        CLOSED: 'Closed',
        ARCHIVED: 'Archived',
      },
    },
    summary: {
      active_rows: 'Active Work Items',
      excluded_rows: 'Archived Excluded',
      departments: 'Sample Org Units',
    },
  },
});

const TEMPLATE_NAV_IDS = ['overview', 'records', 'permissions', 'analytics'] as const;
type TemplateNavId = (typeof TEMPLATE_NAV_IDS)[number];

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
    items: TEMPLATE_NAV_IDS.map((id, index) => ({
      id,
      menuCode: id,
      label: {
        zh: templateI18nNamespace.zh.nav[id],
        en: templateI18nNamespace.en.nav[id],
      },
      icon: NAV_ICONS[id],
      order: index + 1,
    })),
  },
  search: {
    fieldAliases: TEMPLATE_SEARCH_ALIASES,
  },
  i18n: {
    formatEnumLabel: (group: string, code: string, locale: Locale) => {
      const enumGroup = (
        templateI18nNamespace[locale].enums as Readonly<
          Record<string, Readonly<Record<string, string>>>
        >
      )[group];
      return enumGroup?.[code] ?? code;
    },
  },
  sampleSummary: [
    {
      id: 'active_rows',
      label: {
        zh: templateI18nNamespace.zh.summary.active_rows,
        en: templateI18nNamespace.en.summary.active_rows,
      },
      value: '20',
      tone: 'positive',
    },
    {
      id: 'excluded_rows',
      label: {
        zh: templateI18nNamespace.zh.summary.excluded_rows,
        en: templateI18nNamespace.en.summary.excluded_rows,
      },
      value: '2',
      tone: 'warning',
    },
    {
      id: 'departments',
      label: {
        zh: templateI18nNamespace.zh.summary.departments,
        en: templateI18nNamespace.en.summary.departments,
      },
      value: '10',
      tone: 'neutral',
    },
  ],
  getPageTitle: ({ locale, routeId }) => {
    const nav = templateI18nNamespace[locale].nav;
    return routeId in nav ? nav[routeId as TemplateNavId] : nav.overview;
  },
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
