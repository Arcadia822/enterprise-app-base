import type { CoreAppDomainPlugin, Locale } from '@local-bi/contracts';
import { TEMPLATE_SEARCH_ALIASES } from './analytics/template-schemas.ts';
import {
  TemplateAnalyticsPage,
  TemplateOverviewPage,
  TemplatePermissionsPage,
  TemplateRecordsPage,
} from './TemplateWorkbenchPages.tsx';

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
