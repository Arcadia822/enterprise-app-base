import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as biShellLayouts from '../src/layouts.ts';
import * as appShellLayouts from '../../app-shell/src/layouts.ts';
import {
  ChartDrilldownModal,
  DrilldownModal,
  DrilldownSummaryBar,
} from '@local-bi/ui-kit/arc/drilldown-modal';
import {
  DashboardPanel,
  PanelBlock,
  PanelSurface,
} from '@local-bi/ui-kit/arc/panel-surface';

describe('bi-shell & app-shell layouts ChartDrilldownModal / DrilldownSummaryBar re-exports', () => {
  test('exposes ChartDrilldownModal, DrilldownModal, and DrilldownSummaryBar alongside PanelBlock while preserving DashboardPanel === PanelSurface', () => {
    assert.equal(biShellLayouts.ChartDrilldownModal, ChartDrilldownModal);
    assert.equal(biShellLayouts.DrilldownModal, DrilldownModal);
    assert.equal(biShellLayouts.DrilldownSummaryBar, DrilldownSummaryBar);
    assert.equal(biShellLayouts.PanelBlock, PanelBlock);
    assert.equal(biShellLayouts.DashboardPanel, PanelSurface);
    assert.equal(DashboardPanel, PanelSurface);

    assert.equal(appShellLayouts.ChartDrilldownModal, ChartDrilldownModal);
    assert.equal(appShellLayouts.DrilldownModal, DrilldownModal);
    assert.equal(appShellLayouts.DrilldownSummaryBar, DrilldownSummaryBar);
    assert.equal(appShellLayouts.PanelBlock, PanelBlock);
    assert.equal(appShellLayouts.DashboardPanel, PanelSurface);
  });
});
