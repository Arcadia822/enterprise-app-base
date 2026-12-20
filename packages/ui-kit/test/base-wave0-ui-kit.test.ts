import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  computeFloatingLayerStyle,
  FLOATING_LAYER_ATTR,
  resolveFloatingPortalContainer,
} from '../src/arc/lib/floating-portal.ts';
import {
  resolveLabels as resolveRoutineLabels,
} from '../src/arc/blocks/agent-routines/agent-routines-data.ts';
import {
  DatePicker,
  DateTimePicker,
  EnumBadge,
  EnumSelect,
  FormFieldRow,
  Input,
  OrgBadge,
  PersonBadge,
  Select,
  SingleColumnForm,
  Textarea,
  formatDateTimeDisplay,
  parseDateTimeParts,
} from '../src/index.ts';
import { EntityDetailPageLayout } from '../src/arc/page-layouts/index.ts';
import { ScreenShell } from '../src/arc/screen-shell/screen-shell.tsx';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');

describe('BASE-WAVE0: @local-bi/ui-kit form controls, single-column layout, field badges & mobile containers', () => {
  test('1. Input, Textarea, Select, EnumSelect render accessible custom controls with zero native <select>', () => {
    const inputHtml = renderToStaticMarkup(
      React.createElement(Input, {
        label: '标题',
        required: true,
        placeholder: '请输入标题',
        description: '简短描述事项',
        error: '标题不能为空',
      }),
    );
    assert.match(inputHtml, /标题/);
    assert.match(inputHtml, /aria-invalid="true"/);
    assert.match(inputHtml, /role="alert"/);
    assert.match(inputHtml, /标题不能为空/);

    const textareaHtml = renderToStaticMarkup(
      React.createElement(Textarea, {
        label: '详细说明',
        required: true,
        maxLength: 200,
        showCount: true,
        defaultValue: '已核查现场设备状态',
        description: '补充背景信息',
      }),
    );
    assert.match(textareaHtml, /<textarea/);
    assert.match(textareaHtml, /详细说明/);
    assert.match(textareaHtml, /9\/200/);

    const selectHtml = renderToStaticMarkup(
      React.createElement(Select, {
        label: '状态',
        name: 'record_status',
        required: true,
        value: 'in_progress',
        placeholder: '请选择状态',
        'data-testid': 'std-select',
        options: [
          { value: 'open', label: '待处理' },
          { value: 'in_progress', label: '处理中' },
        ],
      }),
    );
    assert.doesNotMatch(selectHtml, /<select\b/i, 'Standard Select must never render native <select>');
    assert.match(selectHtml, /role="combobox"/);
    assert.match(selectHtml, /type="hidden"[^>]*name="record_status"[^>]*value="in_progress"/);
    assert.match(selectHtml, /处理中/);
    assert.match(selectHtml, /data-testid="std-select"/);

    const enumSelectHtml = renderToStaticMarkup(
      React.createElement(EnumSelect, {
        label: '优先级',
        value: 'urgent',
        toneMap: {
          urgent: 'danger',
          normal: 'info',
        },
        options: [
          { value: 'urgent', label: '紧急' },
          { value: 'normal', label: '常规' },
        ],
      }),
    );
    assert.doesNotMatch(enumSelectHtml, /<select\b/i, 'EnumSelect must never render native <select>');
    assert.match(enumSelectHtml, /data-tone="danger"/);
    assert.match(enumSelectHtml, /紧急/);
  });

  test('2. DatePicker and DateTimePicker render custom calendar triggers with zero native date inputs', () => {
    const dateHtml = renderToStaticMarkup(
      React.createElement(DatePicker, {
        label: '计划日期',
        required: true,
        value: '2026-12-20',
        locale: 'zh',
        'data-testid': 'std-date-picker',
      }),
    );
    assert.doesNotMatch(
      dateHtml,
      /<input[^>]+type="(?:date|datetime-local)"/i,
      'DatePicker must never render native <input type="date">',
    );
    assert.match(dateHtml, /aria-haspopup="dialog"/);
    assert.match(dateHtml, /2026-12-20/);
    assert.match(dateHtml, /data-testid="std-date-picker"/);

    const dtHtml = renderToStaticMarkup(
      React.createElement(DateTimePicker, {
        label: '截止时间',
        value: '2026-12-21T18:30',
        locale: 'zh',
        'data-testid': 'std-datetime-picker',
      }),
    );
    assert.doesNotMatch(
      dtHtml,
      /<input[^>]+type="(?:date|datetime-local|time)"/i,
      'DateTimePicker must never render native date/time inputs',
    );
    assert.match(dtHtml, /2026-12-21 18:30/);

    assert.deepEqual(parseDateTimeParts('2026-12-21T09:45'), {
      date: '2026-12-21',
      hour: 9,
      minute: 45,
    });
    assert.equal(formatDateTimeDisplay('2026-12-21T09:45', true), '2026-12-21 09:45');
    assert.equal(formatDateTimeDisplay('2026-12-21T09:45', false), '2026-12-21');
    assert.equal(parseDateTimeParts('invalid'), null);
  });

  test('3. SingleColumnForm and FormFieldRow enforce one attribute per row with labels, required markers, errors & footer', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        SingleColumnForm,
        {
          testId: 'create-record-form',
          gap: 'md',
          stickyFooterOnMobile: true,
          footer: React.createElement(
            React.Fragment,
            null,
            React.createElement('button', { type: 'button' }, '取消'),
            React.createElement('button', { type: 'submit' }, '提交'),
          ),
        },
        React.createElement(FormFieldRow, {
          label: '名称',
          htmlFor: 'field-name',
          required: true,
          helperText: '请输入唯一名称',
          testId: 'row-name',
          children: React.createElement(Input, { id: 'field-name', placeholder: '输入名称' }),
        }),
        React.createElement(FormFieldRow, {
          label: '说明',
          htmlFor: 'field-desc',
          error: '说明至少 5 个字',
          testId: 'row-desc',
          children: React.createElement(Textarea, { id: 'field-desc' }),
        }),
      ),
    );

    assert.match(html, /data-layout="single-column-form"/);
    assert.match(html, /data-testid="row-name"/);
    assert.match(html, /data-testid="row-desc"/);
    assert.match(html, /data-invalid="true"/);
    assert.match(html, /请输入唯一名称/);
    assert.match(html, /说明至少 5 个字/);
    assert.match(html, /data-sticky-mobile="true"/);
    assert.match(html, /提交/);
  });

  test('4. Bitable special-field badges (PersonBadge, OrgBadge, EnumBadge) render clean theme-aware pills', () => {
    const personHtml = renderToStaticMarkup(
      React.createElement(PersonBadge, {
        name: 'Alex Chen',
        roleTag: '负责人',
        secondaryLabel: '安全组',
        testId: 'badge-person',
      }),
    );
    assert.match(personHtml, /data-field-badge="person"/);
    assert.match(personHtml, /AC/);
    assert.match(personHtml, /Alex Chen/);
    assert.match(personHtml, /负责人/);
    assert.match(personHtml, /安全组/);

    const maskedPersonHtml = renderToStaticMarkup(
      React.createElement(PersonBadge, {
        name: 'Alex Chen',
        roleTag: '负责人',
        secondaryLabel: '华东安全组',
        masked: true,
      }),
    );
    assert.doesNotMatch(maskedPersonHtml, /Alex Chen/);
    assert.doesNotMatch(maskedPersonHtml, /华东安全组/, 'Masked PersonBadge must not leak secondaryLabel in title tooltip');
    assert.match(maskedPersonHtml, /•/);

    const orgHtml = renderToStaticMarkup(
      React.createElement(OrgBadge, {
        name: '华东运维中心',
        tone: 'info',
        testId: 'badge-org',
      }),
    );
    assert.match(orgHtml, /data-field-badge="org"/);
    assert.match(orgHtml, /data-tone="info"/);
    assert.match(orgHtml, /华东运维中心/);

    const enumHtml = renderToStaticMarkup(
      React.createElement(EnumBadge, {
        label: '高危',
        value: 'critical',
        toneMap: { critical: 'danger', low: 'neutral' },
        dot: true,
        testId: 'badge-enum',
      }),
    );
    assert.match(enumHtml, /data-field-badge="enum"/);
    assert.match(enumHtml, /data-enum-value="critical"/);
    assert.match(enumHtml, /高危/);
  });

  test('5. EntityDetailPageLayout supports mobileSummaryCard and pinned stickyFooterActions outside ScrollArea', () => {
    const html = renderToStaticMarkup(
      React.createElement(EntityDetailPageLayout, {
        title: '事项 #1024',
        mobileSummaryCard: React.createElement(
          'div',
          { 'data-testid': 'summary-card-inner' },
          '状态：处理中 · 截止：今天 18:00',
        ),
        stickyFooterActions: React.createElement(
          'button',
          { type: 'button', 'data-testid': 'sticky-submit-btn' },
          '提交处理',
        ),
        propertiesHeading: '属性',
        properties: [{ key: 'owner', label: '负责人', value: 'Alex Chen' }],
        children: React.createElement('p', null, '正文内容'),
      }),
    );

    assert.match(html, /data-testid="entity-detail-mobile-summary"/);
    assert.match(html, /状态：处理中/);
    assert.match(html, /data-testid="entity-detail-sticky-footer"/);
    assert.match(html, /data-testid="sticky-submit-btn"/);
  });

  test('6. ScreenShell supports mobileBottomNav slot and DialogContent accepts pinned footer', () => {
    const shellHtml = renderToStaticMarkup(
      React.createElement(
        ScreenShell,
        {
          locale: 'zh',
          workspace: { name: '工作台' },
          nav: [{ id: 'home', label: '首页' }],
          activeId: 'home',
          header: {
            title: '首页',
            actions: React.createElement('button', { type: 'button' }, '新建'),
            secondaryActions: React.createElement('button', { type: 'button' }, '导出'),
          },
          mobileBottomNav: React.createElement(
            'button',
            { type: 'button', 'data-testid': 'bottom-tab-home' },
            '首页',
          ),
        },
        React.createElement('div', null, '主体'),
      ),
    );

    assert.match(shellHtml, /data-testid="shell-mobile-bottom-nav"/);
    assert.match(shellHtml, /data-testid="bottom-tab-home"/);

    // Verify DialogContent exposes pinned footer outside scrollable .body in source & CSS
    const dialogTsx = fs.readFileSync(path.join(UI_KIT_ROOT, 'src/arc/dialog/dialog.tsx'), 'utf8');
    const dialogCss = fs.readFileSync(
      path.join(UI_KIT_ROOT, 'src/arc/dialog/dialog.module.css'),
      'utf8',
    );
    assert.match(dialogTsx, /data-testid="dialog-pinned-footer"/);
    assert.match(dialogCss, /\.footer\s*\{[^}]*flex:\s*none/);
    assert.match(dialogCss, /\.body\s*\{[^}]*overflow-y:\s*auto/);
  });

  test('7. Floating portal positioning clamps cleanly on 390px mobile, respects Dialog/Popover layers, and keeps zero-residue no-AI routine labels', () => {
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevDocument = (globalThis as Record<string, unknown>).document;
    try {
      const mockWindow = {
        innerWidth: 390,
        innerHeight: 844,
        getComputedStyle: (el: { __transform?: string }) => ({
          transform: el.__transform ?? 'none',
          filter: 'none',
          perspective: 'none',
          backdropFilter: 'none',
          contain: 'none',
        }),
      };
      const fakeBody = { tagName: 'BODY', parentElement: null };
      const fakeDialog = {
        tagName: 'DIV',
        parentElement: fakeBody,
        __transform: 'none',
        getBoundingClientRect: () => ({ left: 20, top: 80, right: 370, bottom: 720, width: 350, height: 640 }),
      };
      const fakePopperWrapper = {
        tagName: 'DIV',
        parentElement: fakeBody,
        __transform: 'translate(100px, 120px)',
        getBoundingClientRect: () => ({ left: 100, top: 120, right: 360, bottom: 420, width: 260, height: 300 }),
      };
      const fakePopoverDialog = {
        tagName: 'DIV',
        parentElement: fakePopperWrapper,
        __transform: 'none',
        getBoundingClientRect: () => ({ left: 100, top: 120, right: 360, bottom: 420, width: 260, height: 300 }),
      };
      (globalThis as Record<string, unknown>).window = mockWindow;
      (globalThis as Record<string, unknown>).document = { body: fakeBody, documentElement: {} };

      const triggerInDialog = {
        closest: () => fakeDialog,
        getBoundingClientRect: () => ({ left: 200, top: 180, right: 360, bottom: 224, width: 160, height: 44 }),
      } as unknown as HTMLElement;
      assert.equal(
        resolveFloatingPortalContainer(triggerInDialog),
        fakeDialog as unknown as HTMLElement,
        'Triggers inside Dialog/Popover must portal into enclosing [role="dialog"]',
      );

      const triggerOutside = {
        closest: () => null,
        getBoundingClientRect: () => ({ left: 200, top: 180, right: 360, bottom: 224, width: 160, height: 44 }),
      } as unknown as HTMLElement;
      assert.equal(
        resolveFloatingPortalContainer(triggerOutside),
        fakeBody as unknown as HTMLElement,
      );

      // Mobile 390px clamping for all 3 alignments with 330px calendar panel (0px right overflow)
      for (const align of ['start', 'center', 'end'] as const) {
        const style = computeFloatingLayerStyle({
          trigger: triggerOutside,
          portalContainer: fakeBody as unknown as HTMLElement,
          align,
          preferredWidth: 330,
          preferredHeight: 410,
          minWidth: 240,
          gap: 6,
        });
        assert.ok(style, `Expected floating style for align=${align}`);
        const leftNum = Number.parseFloat(String(style!.left));
        assert.ok(leftNum >= 8, `Expected left >= 8 for align=${align}, got ${leftNum}`);
        assert.ok(
          leftNum + 330 <= 390 - 8,
          `Expected left + 330 <= 382 for align=${align}, got ${leftNum + 330}`,
        );
        assert.equal(style!.right, 'auto');
        assert.equal(style!.pointerEvents, 'auto');
      }

      // Transformed Popover wrapper compensates left/top relative to wrapper origin
      const triggerInPopover = {
        closest: () => fakePopoverDialog,
        getBoundingClientRect: () => ({ left: 140, top: 200, right: 320, bottom: 240, width: 180, height: 40 }),
      } as unknown as HTMLElement;
      const popoverStyle = computeFloatingLayerStyle({
        trigger: triggerInPopover,
        portalContainer: fakePopoverDialog as unknown as HTMLElement,
        align: 'start',
        preferredWidth: 180,
        preferredHeight: 240,
        minWidth: 160,
        gap: 4,
        matchTriggerWidth: true,
      });
      assert.equal(popoverStyle?.left, '40px', 'left should subtract wrapper left (140 - 100)');
      assert.equal(popoverStyle?.top, '124px', 'top should subtract wrapper top (244 - 120)');
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
    }

    // Verify CSS fixes: no conflicting data-align rules, pointer-events: auto, and 44px mobile footer buttons
    const datePickerCss = fs.readFileSync(
      path.join(UI_KIT_ROOT, 'src/arc/date-picker/date-picker.module.css'),
      'utf8',
    );
    const selectCss = fs.readFileSync(
      path.join(UI_KIT_ROOT, 'src/arc/select/select.module.css'),
      'utf8',
    );
    const screenShellTsx = fs.readFileSync(
      path.join(UI_KIT_ROOT, 'src/arc/screen-shell/screen-shell.tsx'),
      'utf8',
    );
    assert.doesNotMatch(datePickerCss, /\.popover\[data-align=/);
    assert.match(datePickerCss, /pointer-events:\s*auto/);
    assert.match(datePickerCss, /\.calFooter button\s*\{[^}]*min-height:\s*44px/);
    assert.match(selectCss, /pointer-events:\s*auto/);
    assert.ok(screenShellTsx.includes(FLOATING_LAYER_ATTR));

    // Verify zero-residue no-AI default labels in AgentRoutines
    const enNoAi = resolveRoutineLabels('en', undefined, { aiEnabled: false });
    assert.doesNotMatch(enNoAi.subtitleEmpty, /agent|ai/i);
    assert.doesNotMatch(enNoAi.emptyText, /agent|ai/i);
    const zhNoAi = resolveRoutineLabels('zh', undefined, { aiEnabled: false });
    assert.doesNotMatch(zhNoAi.defaultSteps('workspace').join(' '), /AI|LLM/i);
  });
});
