import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { ApiDomainExtension } from '@local-bi/contracts';
import {
  createMockIdentityProvider,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';
import { createPlatformServerRuntime } from '../src/server/runtime.ts';

const TEST_SECRET = 'org-sync-pg-snapshot-test-secret-32b';
const TEST_DOMAIN: ApiDomainExtension = { domainId: 'org-sync-pg-snapshot-test' };

describe('Problem 2: PostgreSQL org sync persistence and local lake snapshot guard', () => {
  test('CONTROL_PLANE_DRIVER=postgres persists org sync via orgBridge and skips default local snapshot writes', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'org-sync-pg-'));
    try {
      const controlPlane = new InMemoryControlPlaneStore();
      const provider = createMockIdentityProvider();
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        CONTROL_PLANE_DRIVER: 'postgres',
        CONTROL_PLANE_PG_URL: 'postgresql://app_control_rw:pass@127.0.0.1:5432/bi_control',
      });

      const runtime = createPlatformServerRuntime({
        domainExtension: TEST_DOMAIN,
        lakeRoot,
        auth: { config: authConfig, provider },
        controlPlane: { store: controlPlane },
        orgSync: { autoReconcile: false },
      });

      assert.equal(
        runtime.orgSnapshotPath,
        undefined,
        'PG-backed mode must not resolve a default local lake snapshot path',
      );
      assert.ok(runtime.orgBridge, 'Default org store must be the control-plane bridge');

      const report = await runtime.orgSyncService.reconcileFull();
      assert.equal(report.ok, true);
      assert.equal(report.applied, true);
      await runtime.orgBridge?.flush();

      const depts = await controlPlane.listDepartments();
      const users = await controlPlane.listUsers();
      assert.ok(depts.length > 0, 'Org departments must persist through orgBridge into control-plane store');
      assert.ok(users.length > 0, 'Org users must persist through orgBridge into control-plane store');

      assert.equal(
        existsSync(join(lakeRoot, '_platform', 'org-directory.json')),
        false,
        'PG mode must not write org-directory.json under read-only/non-writable lakeRoot',
      );
      assert.equal(
        existsSync(join(lakeRoot, '_platform')),
        false,
        'PG mode must not create _platform directory for snapshots',
      );
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('non-postgres control plane keeps default lake snapshot persistence intact', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'org-sync-non-pg-'));
    try {
      const provider = createMockIdentityProvider();
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
      });

      const runtime = createPlatformServerRuntime({
        domainExtension: TEST_DOMAIN,
        lakeRoot,
        auth: { config: authConfig, provider },
        controlPlane: { statePath: null },
        orgSync: { autoReconcile: false },
      });

      const expectedPath = join(lakeRoot, '_platform', 'org-directory.json');
      assert.equal(runtime.orgSnapshotPath, expectedPath);

      const report = await runtime.orgSyncService.reconcileFull();
      assert.equal(report.applied, true);
      assert.equal(existsSync(expectedPath), true, 'Non-PG local mode must still write snapshot file');
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('explicit snapshotPath override remains honored even with postgres control plane', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'org-sync-pg-explicit-'));
    try {
      const explicitPath = join(lakeRoot, 'custom', 'org-snapshot.json');
      const controlPlane = new InMemoryControlPlaneStore();
      const provider = createMockIdentityProvider();
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        CONTROL_PLANE_DRIVER: 'postgres',
        CONTROL_PLANE_PG_URL: 'postgresql://app_control_rw:pass@127.0.0.1:5432/bi_control',
      });

      const runtime = createPlatformServerRuntime({
        domainExtension: TEST_DOMAIN,
        lakeRoot,
        auth: { config: authConfig, provider },
        controlPlane: { store: controlPlane },
        orgSync: { autoReconcile: false, snapshotPath: explicitPath },
      });

      assert.equal(runtime.orgSnapshotPath, explicitPath);
      const report = await runtime.orgSyncService.reconcileFull();
      assert.equal(report.applied, true);
      assert.equal(existsSync(explicitPath), true, 'Explicitly configured snapshotPath must still be written');
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
