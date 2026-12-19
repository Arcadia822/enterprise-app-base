import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  FALLBACK_IANA_TIMEZONES,
  buildStandardTimezoneCatalog,
  filterTimezoneCatalog,
  formatStandardTimezoneLabel,
} from '../src/lib/timezone.ts';
import {
  DataTablePageLayout,
  EntityDetailPageLayout,
  InboxListItem,
  InboxPageLayout,
  NavTabs,
} from '../src/arc/page-layouts/index.ts';

describe('CBI-138: @local-bi/ui-kit timezone i18n, Ghost NavTabs, and 3 standard page layouts', () => {
  test('1. All fallback IANA timezones render localized Chinese and English labels with bilingual search', () => {
    const zhLabel = formatStandardTimezoneLabel('Asia/Shanghai', 'zh');
    const enLabel = formatStandardTimezoneLabel('Asia/Shanghai', 'en');
    assert.match(zhLabel, /\(UTC\+08:00\).*上海.*中国标准时间/);
    assert.match(enLabel, /\(UTC\+08:00\).*Shanghai.*China Standard Time/);

    const zhUtc = formatStandardTimezoneLabel('UTC', 'zh');
    const enUtc = formatStandardTimezoneLabel('UTC', 'en');
    assert.match(zhUtc, /协调世界时/);
    assert.match(enUtc, /Coordinated Universal Time/);

    const zhCatalog = buildStandardTimezoneCatalog({
      locale: 'zh',
      zones: FALLBACK_IANA_TIMEZONES,
    });
    assert.equal(zhCatalog.length, FALLBACK_IANA_TIMEZONES.length);
    for (const entry of zhCatalog) {
      assert.ok(
        /[\u4e00-\u9fff]/.test(entry.label),
        `Expected Chinese localized timezone label for ${entry.id}, got "${entry.label}"`,
      );
    }

    const enCatalog = buildStandardTimezoneCatalog({
      locale: 'en',
      zones: FALLBACK_IANA_TIMEZONES,
    });
    for (const entry of enCatalog) {
      assert.equal(
        /[\u4e00-\u9fff]/.test(entry.label),
        false,
        `Expected English localized timezone label for ${entry.id}, got "${entry.label}"`,
      );
    }

    assert.equal(filterTimezoneCatalog(zhCatalog, '上海')[0]?.id, 'Asia/Shanghai');
    assert.equal(filterTimezoneCatalog(zhCatalog, '北京')[0]?.id, 'Asia/Shanghai');
    assert.equal(filterTimezoneCatalog(zhCatalog, '东京')[0]?.id, 'Asia/Tokyo');
    assert.equal(filterTimezoneCatalog(zhCatalog, 'New York')[0]?.id, 'America/New_York');
  });

  test('2. Ghost NavTabs and 3 Standard Page Layouts render cleanly with semantic attributes', () => {
    const navHtml = renderToStaticMarkup(
      React.createElement(NavTabs, {
        value: 'active',
        onValueChange: () => {},
        ariaLabel: '视图切换',
        items: [
          { value: 'all', label: '全部', count: 10, testId: 'nav-all' },
          { value: 'active', label: '进行中', count: 3, testId: 'nav-active' },
        ],
      }),
    );
    assert.match(navHtml, /role="tablist"/);
    assert.match(navHtml, /data-state="active"/);
    assert.match(navHtml, /aria-selected="true"/);

    const inboxHtml = renderToStaticMarkup(
      React.createElement(InboxPageLayout, {
        testId: 'inbox-layout',
        list: React.createElement(InboxListItem, { selected: true }, 'Item A'),
        detail: React.createElement('div', null, 'Detail A'),
      }),
    );
    assert.match(inboxHtml, /data-layout="inbox"/);

    const tableHtml = renderToStaticMarkup(
      React.createElement(DataTablePageLayout, {
        testId: 'table-layout',
        rows: [{ id: '1', name: 'Row 1' }],
        rowKey: 'id',
        columns: [{ key: 'name', label: '名称' }],
      }),
    );
    assert.match(tableHtml, /data-layout="data-table"/);
    assert.match(tableHtml, /data-single-line-cells="true"/);

    const detailHtml = renderToStaticMarkup(
      React.createElement(EntityDetailPageLayout, {
        testId: 'detail-layout',
        breadcrumbAriaLabel: '面包屑导航',
        propertiesAriaLabel: '工单属性',
        breadcrumbs: [{ id: 'root', label: '工单' }, { id: 'wo-1', label: 'WO-001' }],
        title: 'WO-001',
        propertiesHeading: '基础信息',
        properties: [{ key: 'status', label: '状态', value: '待处理' }],
        children: React.createElement('div', null, 'Main body'),
      }),
    );
    assert.match(detailHtml, /data-layout="entity-detail"/);
    assert.match(detailHtml, /entity-detail-properties-rail/);
    assert.doesNotMatch(
      detailHtml,
      /entity-detail-topbar/,
      'EntityDetailPageLayout must not render a duplicate inner topBar (AppShell owns single-line breadcrumb header)',
    );
    assert.match(detailHtml, /aria-label="工单属性"/);

    // P2-1 regression: NavTabs keeps a reachable tabIndex="0" stop even if value does not match an enabled item
    const unmatchedNavHtml = renderToStaticMarkup(
      React.createElement(NavTabs, {
        value: 'missing',
        onValueChange: () => {},
        items: [
          { value: 'disabled-first', label: 'Disabled', disabled: true, testId: 'nav-dis' },
          { value: 'enabled-second', label: 'Enabled', testId: 'nav-en' },
        ],
      }),
    );
    assert.match(unmatchedNavHtml, /data-testid="nav-en"[^>]*tabindex="0"|tabindex="0"[^>]*data-testid="nav-en"/i);
  });
});
