import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createDataEngineRouter,
  createInteractiveDataEngine,
} from '@local-bi/data-core';
import {
  DataEngineProvider,
  useDataEngine,
  useDataMutation,
  useDataQuery,
} from '../src/data/index.ts';
import * as AppShellDataModule from '../../app-shell/src/data.ts';
import { AppQueryProvider, createShellQueryClient } from '../src/query/index.ts';
import { collectText, installMinimalDom } from './dom-harness.ts';

async function flushTicks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

describe('Engine-agnostic Data Hooks (@local-bi/bi-shell/data & @local-bi/app-shell/data)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test('app-shell/data cleanly re-exports DataEngineProvider and hooks', () => {
    assert.equal(AppShellDataModule.DataEngineProvider, DataEngineProvider);
    assert.equal(AppShellDataModule.useDataEngine, useDataEngine);
    assert.equal(AppShellDataModule.useDataQuery, useDataQuery);
    assert.equal(AppShellDataModule.useDataMutation, useDataMutation);
  });

  test('DataEngineProvider + useDataQuery + useDataMutation execute interactive query and reactively refresh on mutate', async () => {
    const dom = installMinimalDom();
    const root: Root = createRoot(dom.rootContainer as unknown as Element);
    const queryClient = createShellQueryClient({ maxRetries: 0 });
    const interactive = createInteractiveDataEngine({
      initialDatasets: {
        tasks: [
          { id: 'T-1', title: 'Approve Budget', status: 'OPEN', version: 1 },
          { id: 'T-2', title: 'Ship Release', status: 'CLOSED', version: 1 },
        ],
      },
    });
    const router = createDataEngineRouter({ engines: [interactive] });

    cleanups.push(async () => {
      await act(async () => {
        root.unmount();
      });
      await router.dispose();
      dom.cleanup();
    });

    let triggerMutate: (() => void) | null = null;

    function TestView() {
      const engine = useDataEngine();
      const query = useDataQuery({
        dataset: 'tasks',
        sort: [{ field: 'id', direction: 'ASC' }],
      });
      const mutation = useDataMutation();
      triggerMutate = () => {
        mutation.mutate({
          dataset: 'tasks',
          op: 'create',
          payload: { id: 'T-3', title: 'Audit Logs', status: 'OPEN' },
        });
      };

      return React.createElement(
        'div',
        null,
        `engine=${engine.id};count=${query.data?.total ?? 0};titles=${(query.data?.rows ?? []).map((r) => String(r.title)).join(',')}`,
      );
    }

    await act(async () => {
      root.render(
        React.createElement(
          AppQueryProvider,
          { queryClient },
          React.createElement(
            DataEngineProvider,
            { engine: router },
            React.createElement(TestView),
          ),
        ),
      );
      await flushTicks();
    });

    assert.match(collectText(dom.rootContainer), /engine=router;count=2;titles=Approve Budget,Ship Release/);

    await act(async () => {
      triggerMutate?.();
      await flushTicks();
    });

    assert.match(
      collectText(dom.rootContainer),
      /engine=router;count=3;titles=Approve Budget,Ship Release,Audit Logs/,
    );
  });
});
