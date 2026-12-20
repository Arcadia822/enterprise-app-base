import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  ColumnWhitelist,
  OrgChangeEvent,
  OrgDepartmentNode,
  OrgDirectorySnapshot,
  OrgReconciliationReport,
  OrgUserNode,
  PlatformRole,
} from '@local-bi/contracts';
import {
  createFeishuIdentityProvider,
  createMockIdentityProvider,
  createPlatformServer,
  InMemoryOrgDirectoryStore,
  InMemorySessionStore,
  OrgSyncService,
  resolveAuthConfigFromEnv,
  runOrgSyncCli,
  validateOrgDirectorySnapshot,
  type PlatformServerOptions,
} from '../src/index.ts';

const TEST_SECRET = 'org-sync-test-signing-secret-with-at-least-32-bytes-001';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept_id', duckdbType: 'VARCHAR' },
  },
};

const SAMPLE_EXTENSION: ApiDomainExtension = {
  domainId: 'sample-domain',
  slices: [
    {
      name: 'summary_cube',
      lakeArtifact: 'ads/summary_cube.json',
      wave: 1,
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_agg_cube',
      targetKind: 'ledger_row',
      orderBy: ['biz_month'],
    },
  ],
  columnWhitelists: SAMPLE_WHITELIST,
  drilldownConfig: {
    lakeGlob: 'dwd/biz_month=*/part-*.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [],
};

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffleWithPrng<T>(items: readonly T[], rand: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

function extractCookiePair(setCookieHeaders: readonly string[], name: string): string {
  for (const header of setCookieHeaders) {
    const firstPart = header.split(';')[0] ?? '';
    const eq = firstPart.indexOf('=');
    if (eq > 0 && firstPart.slice(0, eq) === name) {
      return firstPart;
    }
  }
  throw new Error(`Expected Set-Cookie for ${name}, got: ${JSON.stringify(setCookieHeaders)}`);
}

async function withServer(
  options: {
    readonly auth?: PlatformServerOptions['auth'];
    readonly orgSync?: PlatformServerOptions['orgSync'];
  },
  fn: (baseUrl: string, lakeRoot: string) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'platform-org-sync-test-'));
  const server = createPlatformServer({
    domainExtension: SAMPLE_EXTENSION,
    lakeRoot,
    auth: options.auth,
    orgSync: options.orgSync,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
    throw new Error('Expected TCP port');
  }
  try {
    await fn(`http://127.0.0.1:${addr.port}`, lakeRoot);
  } finally {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

async function loginMockPersona(baseUrl: string, personaId: string): Promise<{
  readonly sidCookie: string;
  readonly accessToken: string;
  readonly permHash: string;
}> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200, `Expected mock login 200 for ${personaId}`);
  const sidCookie = extractCookiePair(res.headers.getSetCookie(), 'bi_sid');
  const body = (await res.json()) as { accessToken: string; permHash: string };
  return { sidCookie, accessToken: body.accessToken, permHash: body.permHash };
}

function independentPermHashOracle(params: {
  readonly userId: string;
  readonly departmentId: string;
  readonly ancestorDeptIds: readonly string[];
  readonly roles: readonly PlatformRole[];
  readonly permVersion: number;
}): string {
  const canonical = JSON.stringify({
    userId: params.userId,
    departmentId: params.departmentId,
    ancestorDeptIds: [...params.ancestorDeptIds],
    roles: [...params.roles],
    permVersion: params.permVersion,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

describe('@local-bi/platform-core Org Directory Sync & Lifecycle', () => {
  test('I-ORG-1 property test: eventId idempotency over 240 seeded events with interleaved duplicate replays', async () => {
    const rand = createPrng(20261210);
    const fixedNowMs = 1_765_400_000_000;
    const store = new InMemoryOrgDirectoryStore();
    const sessionStore = new InMemorySessionStore();
    const provider = createMockIdentityProvider();
    const service = new OrgSyncService({
      provider,
      store,
      sessionStore,
      nowMs: () => fixedNowMs,
    });

    await service.applyEvent({
      eventId: 'evt_seed_root',
      eventType: 'department.created',
      eventTs: 1_000,
      providerId: 'mock',
      isSynthetic: true,
      department: {
        deptId: 'dept_root',
        externalId: 'ext_root',
        parentDeptId: null,
        name: 'Root Org',
        isDeleted: false,
      },
    });

    const userSessionIds: string[] = [];
    for (let u = 0; u < 4; u += 1) {
      const userId = `mock:u_${u}`;
      await service.applyEvent({
        eventId: `evt_seed_user_${u}`,
        eventType: 'user.created',
        eventTs: 1_000 + u,
        providerId: 'mock',
        isSynthetic: true,
        user: {
          userId,
          externalSubjectId: `u_${u}`,
          displayName: `User ${u}`,
          primaryDeptId: 'dept_root',
          deptIds: ['dept_root'],
          status: 'active',
          roles: ['platform_user'],
        },
      });
      const sess = sessionStore.createSession({
        providerId: 'mock',
        user: {
          userId,
          displayName: `User ${u}`,
          departmentId: 'dept_root',
          ancestorDeptIds: ['dept_root'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          isSynthetic: true,
        },
        ttlMs: 3_600_000,
        nowMs: fixedNowMs,
      });
      userSessionIds.push(sess.sessionId);
    }

    const processedEvents: OrgChangeEvent[] = [];
    const deptIds = ['dept_a', 'dept_b', 'dept_c', 'dept_d', 'dept_e'];
    const totalFreshEvents = 240;
    let duplicateReplayCount = 0;

    const captureSessionState = (): string =>
      JSON.stringify(
        userSessionIds.map((sid) => {
          const s = sessionStore.getSession(sid);
          return s
            ? {
                sessionId: s.sessionId,
                status: s.status,
                permVersion: s.permVersion,
                permHash: s.permHash,
                user: s.user,
              }
            : null;
        }),
      );

    for (let i = 0; i < totalFreshEvents; i += 1) {
      const isDept = i % 3 === 0;
      const eventTs = 2_000 + Math.floor(rand() * 500) * 10;
      const eventId = `evt_prop_${String(i).padStart(4, '0')}`;
      let event: OrgChangeEvent;

      if (isDept) {
        const deptId = deptIds[Math.floor(rand() * deptIds.length)]!;
        const parentPool = ['dept_root', ...deptIds.filter((d) => d !== deptId)];
        const parentDeptId = parentPool[Math.floor(rand() * parentPool.length)]!;
        const opRoll = rand();
        const eventType =
          opRoll < 0.35
            ? 'department.created'
            : opRoll < 0.85
              ? 'department.updated'
              : 'department.deleted';
        event = {
          eventId,
          eventType,
          eventTs,
          providerId: 'mock',
          isSynthetic: true,
          department: {
            deptId,
            externalId: `ext_${deptId}`,
            parentDeptId,
            name: `Dept ${deptId} v${i}`,
            isDeleted: eventType === 'department.deleted',
          },
        };
      } else {
        const uIdx = Math.floor(rand() * 8);
        const userId = `mock:u_${uIdx}`;
        const primaryDeptId =
          rand() < 0.3 ? 'dept_root' : deptIds[Math.floor(rand() * deptIds.length)]!;
        const opRoll = rand();
        const eventType =
          opRoll < 0.25 ? 'user.created' : opRoll < 0.8 ? 'user.updated' : 'user.deleted';
        const status: 'active' | 'inactive' =
          eventType === 'user.deleted' || rand() < 0.15 ? 'inactive' : 'active';
        event = {
          eventId,
          eventType,
          eventTs,
          providerId: 'mock',
          isSynthetic: true,
          user: {
            userId,
            externalSubjectId: `u_${uIdx}`,
            displayName: `User ${uIdx} r${i}`,
            primaryDeptId,
            deptIds: [primaryDeptId],
            status,
            roles: uIdx === 7 ? ['platform_admin'] : ['platform_user'],
          },
        };
      }

      await service.applyEvent(event);
      processedEvents.push(event);

      if (processedEvents.length > 0 && rand() < 0.55) {
        const prior = processedEvents[Math.floor(rand() * processedEvents.length)]!;
        const beforeSnapJson = JSON.stringify(store.exportSnapshot('mock', fixedNowMs));
        const beforeSessionsJson = captureSessionState();

        const replayEvent: OrgChangeEvent =
          rand() < 0.5
            ? prior
            : prior.department
              ? {
                  ...prior,
                  eventTs: prior.eventTs + 99_999,
                  department: { ...prior.department, name: 'MUTATED_REPLAY_IGNORED' },
                }
              : {
                  ...prior,
                  eventTs: prior.eventTs + 99_999,
                  user: { ...prior.user!, displayName: 'MUTATED_REPLAY_IGNORED' },
                };

        const dupReceipt = await service.applyEvent(replayEvent);
        assert.equal(dupReceipt.applied, false);
        assert.equal(dupReceipt.reason, 'duplicate_event');
        assert.equal(dupReceipt.revokedSessions, 0);
        assert.equal(dupReceipt.syncedSessions, 0);

        const afterSnapJson = JSON.stringify(store.exportSnapshot('mock', fixedNowMs));
        const afterSessionsJson = captureSessionState();
        assert.equal(afterSnapJson, beforeSnapJson);
        assert.equal(afterSessionsJson, beforeSessionsJson);
        duplicateReplayCount += 1;
      }
    }

    assert.ok(duplicateReplayCount >= 80, `Expected >= 80 interleaved duplicates, got ${duplicateReplayCount}`);

    const finalBefore = JSON.stringify(store.exportSnapshot('mock', fixedNowMs));
    const finalSessionsBefore = captureSessionState();
    for (const prior of processedEvents.slice(0, 40)) {
      const receipt = await service.applyEvent(prior);
      assert.equal(receipt.applied, false);
      assert.equal(receipt.reason, 'duplicate_event');
    }
    assert.equal(JSON.stringify(store.exportSnapshot('mock', fixedNowMs)), finalBefore);
    assert.equal(captureSessionState(), finalSessionsBefore);
  });

  test('I-ORG-2 property test: monotonic out-of-order convergence across 135 seeded permutation trials', async () => {
    const rand = createPrng(20261211);
    const totalTrials = 135;

    interface UserOracleState {
      readonly status: 'active' | 'inactive';
      readonly displayName: string;
      readonly primaryDeptId: string;
      readonly deptIds: readonly string[];
      readonly roles: readonly PlatformRole[];
      readonly lastEventTs: number;
      readonly lastEventId: string;
    }

    interface DeptOracleState {
      readonly parentDeptId: string | null;
      readonly name: string;
      readonly isDeleted: boolean;
      readonly lastEventTs: number;
      readonly lastEventId: string;
    }

    function computeUserOracle(
      events: readonly OrgChangeEvent[],
      verifierReturnsActive: boolean,
    ): UserOracleState {
      let maxTs = -Infinity;
      for (const ev of events) {
        if (ev.eventTs > maxTs) {
          maxTs = ev.eventTs;
        }
      }
      const atMax = events.filter((ev) => ev.eventTs === maxTs);
      const inactiveAtMax = atMax.filter(
        (ev) => ev.eventType === 'user.deleted' || ev.user!.status === 'inactive',
      );
      const activeAtMax = atMax.filter(
        (ev) => ev.eventType !== 'user.deleted' && ev.user!.status === 'active',
      );

      let winner: OrgChangeEvent;
      if (inactiveAtMax.length > 0 && (!verifierReturnsActive || activeAtMax.length === 0)) {
        winner = inactiveAtMax.reduce((best, cand) =>
          cand.eventId > best.eventId ? cand : best,
        );
      } else {
        winner = activeAtMax.reduce((best, cand) =>
          cand.eventId > best.eventId ? cand : best,
        );
      }

      const u = winner.user!;
      const winnerStatus: 'active' | 'inactive' =
        winner.eventType === 'user.deleted' || u.status === 'inactive' ? 'inactive' : 'active';
      return {
        status: winnerStatus,
        displayName: u.displayName,
        primaryDeptId: u.primaryDeptId,
        deptIds: [u.primaryDeptId],
        roles: u.roles ? [...u.roles] : ['platform_user'],
        lastEventTs: winner.eventTs,
        lastEventId: winner.eventId,
      };
    }

    function computeDeptOracle(events: readonly OrgChangeEvent[]): DeptOracleState {
      const winner = events.reduce((best, cand) => {
        if (cand.eventTs !== best.eventTs) {
          return cand.eventTs > best.eventTs ? cand : best;
        }
        return cand.eventId > best.eventId ? cand : best;
      });
      const d = winner.department!;
      return {
        parentDeptId: d.parentDeptId,
        name: d.name,
        isDeleted: winner.eventType === 'department.deleted' || Boolean(d.isDeleted),
        lastEventTs: winner.eventTs,
        lastEventId: winner.eventId,
      };
    }

    for (let trial = 0; trial < totalTrials; trial += 1) {
      const mode = trial % 3;
      if (mode === 0) {
        const baseTs = 10_000 + trial * 100;
        const tieTs = baseTs + (rand() < 0.5 ? 20 : 40);
        const parents = ['dept_root', 'dept_branch_a', 'dept_branch_b'];
        const events: OrgChangeEvent[] = [
          {
            eventId: `d_${trial}_a`,
            eventType: 'department.created',
            eventTs: baseTs + 10,
            providerId: 'mock',
            isSynthetic: true,
            department: {
              deptId: 'dept_target',
              externalId: 'ext_target',
              parentDeptId: parents[Math.floor(rand() * parents.length)]!,
              name: `Dept Alpha ${trial}`,
              isDeleted: false,
            },
          },
          {
            eventId: `d_${trial}_b`,
            eventType: 'department.updated',
            eventTs: tieTs,
            providerId: 'mock',
            isSynthetic: true,
            department: {
              deptId: 'dept_target',
              externalId: 'ext_target',
              parentDeptId: parents[Math.floor(rand() * parents.length)]!,
              name: `Dept Beta ${trial}`,
              isDeleted: false,
            },
          },
          {
            eventId: `d_${trial}_c`,
            eventType: 'department.updated',
            eventTs: tieTs,
            providerId: 'mock',
            isSynthetic: true,
            department: {
              deptId: 'dept_target',
              externalId: 'ext_target',
              parentDeptId: parents[Math.floor(rand() * parents.length)]!,
              name: `Dept Gamma ${trial}`,
              isDeleted: false,
            },
          },
          {
            eventId: `d_${trial}_d`,
            eventType: 'department.updated',
            eventTs: baseTs + 30,
            providerId: 'mock',
            isSynthetic: true,
            department: {
              deptId: 'dept_target',
              externalId: 'ext_target',
              parentDeptId: parents[Math.floor(rand() * parents.length)]!,
              name: `Dept Delta ${trial}`,
              isDeleted: false,
            },
          },
        ];

        const expected = computeDeptOracle(events);
        const permutations = [
          [...events],
          [...events].reverse(),
          shuffleWithPrng(events, rand),
        ];

        for (const perm of permutations) {
          const store = new InMemoryOrgDirectoryStore();
          const service = new OrgSyncService({
            provider: createMockIdentityProvider(),
            store,
          });
          await service.applyEvents([
            {
              eventId: 'seed_root',
              eventType: 'department.created',
              eventTs: 1,
              providerId: 'mock',
              isSynthetic: true,
              department: { deptId: 'dept_root', externalId: '0', parentDeptId: null, name: 'Root' },
            },
            {
              eventId: 'seed_ba',
              eventType: 'department.created',
              eventTs: 1,
              providerId: 'mock',
              isSynthetic: true,
              department: { deptId: 'dept_branch_a', externalId: 'ba', parentDeptId: 'dept_root', name: 'BA' },
            },
            {
              eventId: 'seed_bb',
              eventType: 'department.created',
              eventTs: 1,
              providerId: 'mock',
              isSynthetic: true,
              department: { deptId: 'dept_branch_b', externalId: 'bb', parentDeptId: 'dept_root', name: 'BB' },
            },
          ]);

          for (const ev of perm) {
            const before = store.getDepartment('dept_target');
            const receipt = await service.applyEvent(ev);
            if (
              before &&
              (ev.eventTs < before.lastEventTs ||
                (ev.eventTs === before.lastEventTs && ev.eventId <= before.lastEventId))
            ) {
              assert.equal(receipt.applied, false);
              assert.equal(receipt.reason, 'stale_event');
              assert.deepEqual(store.getDepartment('dept_target'), before);
            } else {
              assert.equal(receipt.applied, true);
            }
          }

          const actual = store.getDepartment('dept_target');
          assert.ok(actual !== null);
          assert.equal(actual.parentDeptId, expected.parentDeptId);
          assert.equal(actual.name, expected.name);
          assert.equal(actual.isDeleted, expected.isDeleted);
          assert.equal(actual.lastEventTs, expected.lastEventTs);
          assert.equal(actual.lastEventId, expected.lastEventId);
          assert.deepEqual(
            actual.ancestorDeptIds,
            expected.parentDeptId === null || expected.parentDeptId === 'dept_root'
              ? expected.parentDeptId === null
                ? ['dept_target']
                : ['dept_root', 'dept_target']
              : ['dept_root', expected.parentDeptId, 'dept_target'],
          );
        }
      } else {
        const verifierReturnsActive = mode === 2;
        const baseTs = 20_000 + trial * 100;
        const maxTs = baseTs + 50;
        const olderTs = baseTs + 10;
        const midTs = baseTs + 30;
        const depts = ['dept_root', 'dept_branch_a', 'dept_branch_b'];
        const tieIncludesDelete = rand() < 0.75;

        const events: OrgChangeEvent[] = [
          {
            eventId: `u_${trial}_1`,
            eventType: 'user.created',
            eventTs: olderTs,
            providerId: 'mock',
            isSynthetic: true,
            user: {
              userId: 'mock:subj_t',
              externalSubjectId: 'subj_t',
              displayName: `Name Old ${trial}`,
              primaryDeptId: depts[Math.floor(rand() * depts.length)]!,
              deptIds: ['dept_root'],
              status: 'active',
              roles: ['platform_user'],
            },
          },
          {
            eventId: `u_${trial}_2`,
            eventType: 'user.updated',
            eventTs: midTs,
            providerId: 'mock',
            isSynthetic: true,
            user: {
              userId: 'mock:subj_t',
              externalSubjectId: 'subj_t',
              displayName: `Name Mid ${trial}`,
              primaryDeptId: depts[Math.floor(rand() * depts.length)]!,
              deptIds: ['dept_root'],
              status: rand() < 0.4 ? 'inactive' : 'active',
              roles: ['platform_user'],
            },
          },
          {
            eventId: `u_${trial}_3`,
            eventType: 'user.updated',
            eventTs: maxTs,
            providerId: 'mock',
            isSynthetic: true,
            user: {
              userId: 'mock:subj_t',
              externalSubjectId: 'subj_t',
              displayName: `Name Tie A ${trial}`,
              primaryDeptId: 'dept_branch_a',
              deptIds: ['dept_branch_a'],
              status: 'active',
              roles: ['platform_user'],
            },
          },
          tieIncludesDelete
            ? {
                eventId: `u_${trial}_0_del`,
                eventType: 'user.deleted',
                eventTs: maxTs,
                providerId: 'mock',
                isSynthetic: true,
                user: {
                  userId: 'mock:subj_t',
                  externalSubjectId: 'subj_t',
                  displayName: `Name Tie Del ${trial}`,
                  primaryDeptId: 'dept_branch_b',
                  deptIds: ['dept_branch_b'],
                  status: 'inactive',
                  roles: ['platform_user'],
                },
              }
            : {
                eventId: `u_${trial}_4`,
                eventType: 'user.updated',
                eventTs: maxTs,
                providerId: 'mock',
                isSynthetic: true,
                user: {
                  userId: 'mock:subj_t',
                  externalSubjectId: 'subj_t',
                  displayName: `Name Tie B ${trial}`,
                  primaryDeptId: 'dept_branch_b',
                  deptIds: ['dept_branch_b'],
                  status: 'active',
                  roles: ['platform_admin'],
                },
              },
        ];

        if (tieIncludesDelete && trial % 2 === 0) {
          events.push({
            eventId: `u_${trial}_5_inactive`,
            eventType: 'user.updated',
            eventTs: maxTs,
            providerId: 'mock',
            isSynthetic: true,
            user: {
              userId: 'mock:subj_t',
              externalSubjectId: 'subj_t',
              displayName: `Name Tie Inactive High ${trial}`,
              primaryDeptId: 'dept_root',
              deptIds: ['dept_root'],
              status: 'inactive',
              roles: ['platform_user'],
            },
          });
        }

        const expected = computeUserOracle(events, verifierReturnsActive);
        const permutations = [
          [...events],
          [...events].reverse(),
          shuffleWithPrng(events, rand),
        ];

        for (let pIdx = 0; pIdx < permutations.length; pIdx += 1) {
          const perm = permutations[pIdx]!;
          const store = new InMemoryOrgDirectoryStore();
          const baseMock = createMockIdentityProvider();
          const provider = {
            ...baseMock,
            verifyUserActive:
              mode === 1 && trial % 6 === 0
                ? undefined
                : mode === 1 && trial % 6 === 3
                  ? async () => {
                      throw new Error('transient upstream failure');
                    }
                  : async () => verifierReturnsActive,
          };
          const service = new OrgSyncService({ provider, store });

          await service.applyEvents([
            {
              eventId: 'seed_root',
              eventType: 'department.created',
              eventTs: 1,
              providerId: 'mock',
              isSynthetic: true,
              department: { deptId: 'dept_root', externalId: '0', parentDeptId: null, name: 'Root' },
            },
            {
              eventId: 'seed_ba',
              eventType: 'department.created',
              eventTs: 1,
              providerId: 'mock',
              isSynthetic: true,
              department: { deptId: 'dept_branch_a', externalId: 'ba', parentDeptId: 'dept_root', name: 'BA' },
            },
            {
              eventId: 'seed_bb',
              eventType: 'department.created',
              eventTs: 1,
              providerId: 'mock',
              isSynthetic: true,
              department: { deptId: 'dept_branch_b', externalId: 'bb', parentDeptId: 'dept_root', name: 'BB' },
            },
          ]);

          for (const ev of perm) {
            const before = store.getUser('mock:subj_t');
            const receipt = await service.applyEvent(ev);
            if (before && ev.eventTs < before.lastEventTs) {
              assert.equal(receipt.applied, false);
              assert.equal(receipt.reason, 'stale_event');
              assert.deepEqual(store.getUser('mock:subj_t'), before);
            }
          }

          const actual = store.getUser('mock:subj_t');
          assert.ok(actual !== null);
          assert.equal(actual.status, expected.status);
          assert.equal(actual.displayName, expected.displayName);
          assert.equal(actual.primaryDeptId, expected.primaryDeptId);
          assert.deepEqual(actual.deptIds, expected.deptIds);
          assert.deepEqual(actual.roles, expected.roles);
          assert.equal(actual.lastEventTs, expected.lastEventTs);
          assert.equal(actual.lastEventId, expected.lastEventId);
        }
      }
    }
  });

  test('I-ORG-3 property test: acyclic materialized ancestorDeptIds integrity across 220 seeded tree operations', async () => {
    const rand = createPrng(20261212);
    const store = new InMemoryOrgDirectoryStore();
    const service = new OrgSyncService({
      provider: createMockIdentityProvider(),
      store,
    });

    interface OracleDept {
      deptId: string;
      parentDeptId: string | null;
      isDeleted: boolean;
    }

    const oracleDepts = new Map<string, OracleDept>();

    function oracleWouldCycle(deptId: string, nextParentId: string | null): boolean {
      if (nextParentId === null) {
        return false;
      }
      const seen = new Set<string>();
      let curr: string | null = nextParentId;
      while (curr !== null) {
        if (curr === deptId || seen.has(curr)) {
          return true;
        }
        seen.add(curr);
        curr = oracleDepts.get(curr)?.parentDeptId ?? null;
      }
      return false;
    }

    function oracleExpectedAncestors(deptId: string): {
      readonly ancestors: readonly string[];
      readonly unresolvedParent: boolean;
    } {
      const node = oracleDepts.get(deptId)!;
      if (node.parentDeptId === null) {
        return { ancestors: [deptId], unresolvedParent: false };
      }
      const directParent = oracleDepts.get(node.parentDeptId);
      const unresolvedParent = !directParent;
      if (node.isDeleted) {
        return { ancestors: [deptId], unresolvedParent };
      }
      const chain: string[] = [deptId];
      const visited = new Set<string>([deptId]);
      let curr: string | null = node.parentDeptId;
      while (curr !== null) {
        assert.ok(!visited.has(curr), `Oracle detected cycle at ${curr}`);
        visited.add(curr);
        const parentNode = oracleDepts.get(curr);
        if (!parentNode || parentNode.isDeleted) {
          break;
        }
        chain.push(curr);
        curr = parentNode.parentDeptId;
      }
      chain.reverse();
      return { ancestors: chain, unresolvedParent };
    }

    await service.applyEvent({
      eventId: 'tree_0',
      eventType: 'department.created',
      eventTs: 1000,
      providerId: 'mock',
      isSynthetic: true,
      department: { deptId: 'dept_root', externalId: '0', parentDeptId: null, name: 'Root' },
    });
    oracleDepts.set('dept_root', { deptId: 'dept_root', parentDeptId: null, isDeleted: false });

    const candidateIds = Array.from({ length: 16 }, (_, idx) => `dept_n${idx}`);
    let nextChildBeforeParentIdx = 0;
    let rejectedCycles = 0;
    let resolvedOutOfOrderCount = 0;

    for (let step = 1; step <= 220; step += 1) {
      const eventTs = 1000 + step * 10;
      const eventId = `tree_${step}`;
      const existingNonDeleted = Array.from(oracleDepts.values()).filter(
        (d) => !d.isDeleted && d.deptId !== 'dept_root',
      );
      const roll = rand();

      let targetId: string;
      let nextParentId: string | null;
      let eventType: 'department.created' | 'department.updated' | 'department.deleted' =
        'department.updated';
      let expectCycle = false;

      if (step <= 6 && nextChildBeforeParentIdx < 3) {
        const pairBase = nextChildBeforeParentIdx * 2;
        const childId = candidateIds[pairBase + 1]!;
        const parentId = candidateIds[pairBase]!;
        if (!oracleDepts.has(childId) && !oracleDepts.has(parentId)) {
          targetId = childId;
          nextParentId = parentId;
          eventType = 'department.created';
        } else {
          targetId = parentId;
          nextParentId = 'dept_root';
          eventType = 'department.created';
          nextChildBeforeParentIdx += 1;
          resolvedOutOfOrderCount += 1;
        }
      } else if (roll < 0.25 && existingNonDeleted.length >= 2) {
        const cycleMode = step % 3;
        if (cycleMode === 0) {
          const picked = existingNonDeleted[Math.floor(rand() * existingNonDeleted.length)]!;
          targetId = picked.deptId;
          nextParentId = picked.deptId;
          expectCycle = true;
        } else {
          const deepNode = existingNonDeleted.find(
            (d) => d.parentDeptId !== null && d.parentDeptId !== 'dept_root' && oracleDepts.has(d.parentDeptId),
          );
          if (deepNode) {
            let ancestorId = deepNode.parentDeptId!;
            if (cycleMode === 2) {
              const grandParent = oracleDepts.get(ancestorId)?.parentDeptId;
              if (grandParent && grandParent !== 'dept_root') {
                ancestorId = grandParent;
              }
            }
            targetId = ancestorId;
            nextParentId = deepNode.deptId;
            expectCycle = true;
          } else {
            const picked = existingNonDeleted[Math.floor(rand() * existingNonDeleted.length)]!;
            targetId = picked.deptId;
            nextParentId = picked.deptId;
            expectCycle = true;
          }
        }
      } else if (roll < 0.35 && existingNonDeleted.length > 4) {
        const picked = existingNonDeleted[Math.floor(rand() * existingNonDeleted.length)]!;
        targetId = picked.deptId;
        nextParentId = picked.parentDeptId;
        eventType = 'department.deleted';
      } else {
        targetId = candidateIds[Math.floor(rand() * candidateIds.length)]!;
        const existed = oracleDepts.has(targetId);
        eventType = existed ? 'department.updated' : 'department.created';
        const validParents = ['dept_root', ...Array.from(oracleDepts.keys())].filter(
          (pid) => pid !== targetId && !oracleWouldCycle(targetId, pid),
        );
        nextParentId = validParents[Math.floor(rand() * validParents.length)] ?? 'dept_root';
      }

      const receipt = await service.applyEvent({
        eventId,
        eventType,
        eventTs,
        providerId: 'mock',
        isSynthetic: true,
        department: {
          deptId: targetId,
          externalId: `ext_${targetId}`,
          parentDeptId: nextParentId,
          name: `Dept ${targetId} s${step}`,
          isDeleted: eventType === 'department.deleted',
        },
      });

      if (expectCycle || oracleWouldCycle(targetId, nextParentId)) {
        assert.equal(receipt.applied, false);
        assert.equal(receipt.reason, 'cycle_rejected');
        rejectedCycles += 1;
      } else {
        assert.equal(receipt.applied, true);
        assert.equal(receipt.reason, 'applied');
        const isDeleted = eventType === 'department.deleted';
        const existing = oracleDepts.get(targetId);
        oracleDepts.set(targetId, {
          deptId: targetId,
          parentDeptId: isDeleted ? (existing?.parentDeptId ?? nextParentId) : nextParentId,
          isDeleted,
        });
      }

      const storedDepts = store.listDepartments();
      const storedById = new Map(storedDepts.map((d) => [d.deptId, d]));
      for (const dept of storedDepts) {
        const seen = new Set<string>();
        let curr: string | null = dept.deptId;
        while (curr !== null) {
          assert.ok(!seen.has(curr), `Cycle detected in store starting at ${dept.deptId}`);
          seen.add(curr);
          curr = storedById.get(curr)?.parentDeptId ?? null;
        }

        const expected = oracleExpectedAncestors(dept.deptId);
        assert.deepEqual(dept.ancestorDeptIds, expected.ancestors);
        assert.equal(dept.unresolvedParent, expected.unresolvedParent);
        if (!dept.isDeleted && !dept.unresolvedParent) {
          assert.equal(dept.ancestorDeptIds[dept.ancestorDeptIds.length - 1], dept.deptId);
        }
      }
    }

    assert.ok(rejectedCycles >= 30, `Expected >= 30 cycle rejections, got ${rejectedCycles}`);
    assert.ok(
      resolvedOutOfOrderCount >= 1,
      `Expected child-before-parent resolution, got ${resolvedOutOfOrderCount}`,
    );
  });

  test('I-ORG-4: offboarding revocation, session permHash sync, dryRun non-mutation, and mass-offboarding circuit breaker', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'org-sync-i4-'));
    try {
      const snapshotPath = join(tmpDir, 'org-directory.json');
      let nowMsVal = 1_765_500_000_000;
      const mockProvider = createMockIdentityProvider();
      const sessionStore = new InMemorySessionStore();
      const config = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
        COOKIE_SECURE: 'false',
      });

      await withServer(
        {
          auth: { config, provider: mockProvider, sessionStore, nowMs: () => nowMsVal },
          orgSync: { snapshotPath, circuitBreaker: { thresholdRatio: 0.1, minBaseline: 10 } },
        },
        async (baseUrl) => {
          const admin = await loginMockPersona(baseUrl, 'synth-admin');
          const analyst = await loginMockPersona(baseUrl, 'synth-analyst');
          const viewer = await loginMockPersona(baseUrl, 'synth-viewer');

          const reconcileRes = await fetch(`${baseUrl}/api/org/sync/reconcile`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.sidCookie },
            body: JSON.stringify({}),
          });
          assert.equal(reconcileRes.status, 200);
          assert.equal(existsSync(snapshotPath), true);

          const hbAnalystBefore = (await (
            await fetch(`${baseUrl}/api/auth/heartbeat`, {
              headers: { cookie: analyst.sidCookie },
            })
          ).json()) as { permHash: string };
          const hbViewerBefore = (await (
            await fetch(`${baseUrl}/api/auth/heartbeat`, {
              headers: { cookie: viewer.sidCookie },
            })
          ).json()) as { permHash: string };

          nowMsVal += 1000;
          const reparentRes = await fetch(`${baseUrl}/api/org/sync/events`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.sidCookie },
            body: JSON.stringify({
              events: [
                {
                  eventId: 'evt_strat_create',
                  eventType: 'department.created',
                  eventTs: nowMsVal,
                  providerId: 'mock',
                  isSynthetic: true,
                  department: {
                    deptId: 'dept_strategy',
                    externalId: 'mock_dept_strategy',
                    parentDeptId: 'dept_root',
                    name: 'Strategy Dept',
                    isDeleted: false,
                  },
                },
                {
                  eventId: 'evt_reparent_analytics',
                  eventType: 'department.updated',
                  eventTs: nowMsVal + 1,
                  providerId: 'mock',
                  isSynthetic: true,
                  department: {
                    deptId: 'dept_analytics',
                    externalId: 'mock_dept_analytics',
                    parentDeptId: 'dept_strategy',
                    name: 'Analytics Department',
                    isDeleted: false,
                  },
                },
              ],
            }),
          });
          assert.equal(reparentRes.status, 200);
          const reparentBody = (await reparentRes.json()) as {
            receipts: Array<{ applied: boolean; syncedSessions: number; affectedUserIds: string[] }>;
          };
          assert.equal(reparentBody.receipts[0]?.applied, true);
          assert.equal(reparentBody.receipts[1]?.applied, true);
          assert.equal(reparentBody.receipts[1]?.syncedSessions, 1);
          assert.deepEqual(reparentBody.receipts[1]?.affectedUserIds, ['usr_synth_analyst']);

          const hbAnalystAfter = (await (
            await fetch(`${baseUrl}/api/auth/heartbeat`, {
              headers: { cookie: analyst.sidCookie },
            })
          ).json()) as { ok: boolean; permHash: string };
          assert.equal(hbAnalystAfter.ok, true);
          assert.notEqual(hbAnalystAfter.permHash, hbAnalystBefore.permHash);
          assert.equal(
            hbAnalystAfter.permHash,
            independentPermHashOracle({
              userId: 'usr_synth_analyst',
              departmentId: 'dept_analytics',
              ancestorDeptIds: ['dept_root', 'dept_strategy', 'dept_analytics'],
              roles: ['platform_user'],
              permVersion: 2,
            }),
          );

          const hbViewerAfter = (await (
            await fetch(`${baseUrl}/api/auth/heartbeat`, {
              headers: { cookie: viewer.sidCookie },
            })
          ).json()) as { permHash: string };
          assert.equal(hbViewerAfter.permHash, hbViewerBefore.permHash);

          const dirBody = (await (
            await fetch(`${baseUrl}/api/org/directory`, {
              headers: { cookie: admin.sidCookie },
            })
          ).json()) as { snapshot: OrgDirectorySnapshot };
          const analystRec = dirBody.snapshot.users.find((u) => u.userId === 'usr_synth_analyst');
          const viewerRec = dirBody.snapshot.users.find((u) => u.userId === 'usr_synth_viewer');
          assert.equal(analystRec?.permVersion, 2);
          assert.deepEqual(analystRec?.ancestorDeptIds, ['dept_root', 'dept_strategy', 'dept_analytics']);
          assert.equal(viewerRec?.permVersion, 1);

          nowMsVal += 1000;
          mockProvider.setSyntheticDepartments([
            ...dirBody.snapshot.departments.map((d) => ({
              deptId: d.deptId,
              parentDeptId: d.parentDeptId,
              name: d.name,
              ancestorDeptIds: d.ancestorDeptIds,
              externalId: d.externalId,
            })),
          ]);
          const stableReconcile = await fetch(`${baseUrl}/api/org/sync/reconcile`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.sidCookie },
            body: JSON.stringify({}),
          });
          assert.equal(stableReconcile.status, 200);
          const hbViewerStable = (await (
            await fetch(`${baseUrl}/api/auth/heartbeat`, {
              headers: { cookie: viewer.sidCookie },
            })
          ).json()) as { permHash: string };
          assert.equal(hbViewerStable.permHash, hbViewerBefore.permHash);

          nowMsVal += 1000;
          const offboardRes = await fetch(`${baseUrl}/api/org/sync/events`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.sidCookie },
            body: JSON.stringify({
              events: [
                {
                  eventId: 'evt_offboard_viewer',
                  eventType: 'user.deleted',
                  eventTs: nowMsVal,
                  providerId: 'mock',
                  isSynthetic: true,
                  user: {
                    userId: 'usr_synth_viewer',
                    externalSubjectId: 'synth-viewer',
                    displayName: 'Taylor Wu',
                    primaryDeptId: 'dept_operations',
                    deptIds: ['dept_operations'],
                    status: 'inactive',
                  },
                },
              ],
            }),
          });
          assert.equal(offboardRes.status, 200);
          const offboardBody = (await offboardRes.json()) as {
            receipts: Array<{ applied: boolean; revokedSessions: number }>;
          };
          assert.equal(offboardBody.receipts[0]?.applied, true);
          assert.equal(offboardBody.receipts[0]?.revokedSessions, 1);

          const viewerHbRevoked = await fetch(`${baseUrl}/api/auth/heartbeat`, {
            headers: { cookie: viewer.sidCookie },
          });
          assert.equal(viewerHbRevoked.status, 403);
          const viewerHbBody = (await viewerHbRevoked.json()) as {
            ok: boolean;
            status: string;
            action: string;
          };
          assert.equal(viewerHbBody.ok, false);
          assert.equal(viewerHbBody.status, 'revoked');
          assert.equal(viewerHbBody.action, 'PURGE_LOCAL_CACHE');

          const viewerManifestRevoked = await fetch(`${baseUrl}/api/datasets/manifest`, {
            headers: { authorization: `Bearer ${viewer.accessToken}` },
          });
          assert.equal(viewerManifestRevoked.status, 403);
          assert.equal(
            ((await viewerManifestRevoked.json()) as { code: string }).code,
            'SESSION_REVOKED',
          );

          const reloginPost = await fetch(`${baseUrl}/api/auth/mock/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ personaId: 'synth-viewer' }),
          });
          assert.equal(reloginPost.status, 403);
          assert.equal(((await reloginPost.json()) as { code: string }).code, 'SESSION_REVOKED');

          const loginRedirect = await fetch(`${baseUrl}/api/auth/mock/login?persona=synth-viewer`, {
            redirect: 'manual',
          });
          assert.equal(loginRedirect.status, 302);
          const txCookie = extractCookiePair(loginRedirect.headers.getSetCookie(), 'bi_oauth_tx');
          const cbBlocked = await fetch(loginRedirect.headers.get('location')!, {
            redirect: 'manual',
            headers: { cookie: txCookie },
          });
          assert.equal(cbBlocked.status, 403);
          assert.equal(((await cbBlocked.json()) as { code: string }).code, 'SESSION_REVOKED');
        },
      );

      const store = new InMemoryOrgDirectoryStore();
      const cbSessionStore = new InMemorySessionStore();
      const cbProvider = createMockIdentityProvider();
      let clockMs = 1_765_600_000_000;
      const cbSnapshotPath = join(tmpDir, 'cb-snapshot.json');

      const depts10: OrgDepartmentNode[] = [
        { deptId: 'dept_root', parentDeptId: null, name: 'Root', ancestorDeptIds: ['dept_root'] },
        {
          deptId: 'dept_eng',
          parentDeptId: 'dept_root',
          name: 'Engineering',
          ancestorDeptIds: ['dept_root', 'dept_eng'],
        },
      ];
      const users10: OrgUserNode[] = Array.from({ length: 10 }, (_, idx) => ({
        userId: `mock:emp_${idx}`,
        displayName: `Employee ${idx}`,
        primaryDeptId: 'dept_eng',
        status: 'active',
        externalProvider: 'mock',
        externalSubjectId: `emp_${idx}`,
        attributes: { deptIds: ['dept_eng'], roles: ['platform_user'], isSynthetic: true },
      }));

      cbProvider.setSyntheticDepartments(depts10);
      cbProvider.setSyntheticUsers(users10);

      const service = new OrgSyncService({
        provider: cbProvider,
        store,
        sessionStore: cbSessionStore,
        circuitBreaker: { thresholdRatio: 0.1, minBaseline: 10 },
        nowMs: () => clockMs,
        snapshotPath: cbSnapshotPath,
      });

      const initialReport = await service.reconcileFull();
      assert.equal(initialReport.ok, true);
      assert.equal(initialReport.applied, true);
      assert.equal(initialReport.usersCreated, 10);

      const userSessions = users10.map((u) => {
        const rec = store.getUser(u.userId)!;
        const sess = cbSessionStore.createSession({
          providerId: 'mock',
          user: {
            userId: rec.userId,
            displayName: rec.displayName,
            departmentId: rec.primaryDeptId,
            ancestorDeptIds: rec.ancestorDeptIds,
            roles: rec.roles,
            activeSecurityEpoch: 1,
            permVersion: rec.permVersion,
            isSynthetic: true,
          },
          ttlMs: 3_600_000,
          nowMs: clockMs,
        });
        return { userId: u.userId, sessionId: sess.sessionId, initialPermHash: sess.permHash };
      });

      clockMs += 1000;
      const noopReport = await service.reconcileFull();
      assert.equal(noopReport.usersUpdated, 0);
      assert.equal(noopReport.sessionsSynced, 0);
      for (const us of userSessions) {
        assert.equal(store.getUser(us.userId)?.permVersion, 1);
        assert.equal(cbSessionStore.getSession(us.sessionId)?.permHash, us.initialPermHash);
      }

      const diskBeforeDry = readFileSync(cbSnapshotPath, 'utf8');
      const storeBeforeDry = JSON.stringify(store.exportSnapshot('mock', clockMs));
      cbProvider.setSyntheticDepartments([
        ...depts10,
        {
          deptId: 'dept_orphan',
          parentDeptId: 'dept_missing_parent',
          name: 'Orphan Dept',
          ancestorDeptIds: ['dept_orphan'],
        },
      ]);
      cbProvider.setSyntheticUsers([
        ...users10,
        {
          userId: 'mock:emp_orphan',
          displayName: 'Orphan User',
          primaryDeptId: 'dept_missing_dept',
          status: 'active',
          externalProvider: 'mock',
          externalSubjectId: 'emp_orphan',
          attributes: { deptIds: ['dept_missing_dept'], roles: ['platform_user'], isSynthetic: true },
        },
      ]);
      const dryReport = await service.reconcileFull({ dryRun: true });
      assert.equal(dryReport.ok, true);
      assert.equal(dryReport.dryRun, true);
      assert.equal(dryReport.applied, false);
      assert.equal(dryReport.departmentsCreated, 1);
      assert.equal(dryReport.usersCreated, 1);
      assert.deepEqual(dryReport.orphanedDeptIds, ['dept_orphan']);
      assert.deepEqual(dryReport.orphanedUserIds, ['mock:emp_orphan']);
      assert.equal(JSON.stringify(store.exportSnapshot('mock', clockMs)), storeBeforeDry);
      assert.equal(readFileSync(cbSnapshotPath, 'utf8'), diskBeforeDry);

      clockMs += 1000;
      cbProvider.setSyntheticDepartments(depts10);
      cbProvider.setSyntheticUsers([
        {
          ...users10[1]!,
          status: 'inactive',
        },
        ...users10.slice(2),
      ]);

      const diskBeforeTrip = readFileSync(cbSnapshotPath, 'utf8');
      const storeBeforeTrip = JSON.stringify(store.exportSnapshot('mock', clockMs));
      const trippedReport = await service.reconcileFull();
      assert.equal(trippedReport.ok, false);
      assert.equal(trippedReport.applied, false);
      assert.equal(trippedReport.circuitBreaker.tripped, true);
      assert.equal(trippedReport.circuitBreaker.overridden, false);
      assert.equal(trippedReport.circuitBreaker.baselineActiveCount, 10);
      assert.equal(trippedReport.circuitBreaker.pendingDeactivationCount, 2);
      assert.equal(trippedReport.circuitBreaker.observedRatio, 0.2);
      assert.equal(trippedReport.sessionsRevoked, 0);
      assert.equal(JSON.stringify(store.exportSnapshot('mock', clockMs)), storeBeforeTrip);
      assert.equal(readFileSync(cbSnapshotPath, 'utf8'), diskBeforeTrip);
      for (const us of userSessions) {
        assert.equal(cbSessionStore.getSession(us.sessionId)?.status, 'active');
      }

      clockMs += 1000;
      const overrideReport = await service.reconcileFull({ forceCircuitOverride: true });
      assert.equal(overrideReport.ok, true);
      assert.equal(overrideReport.applied, true);
      assert.equal(overrideReport.circuitBreaker.tripped, false);
      assert.equal(overrideReport.circuitBreaker.overridden, true);
      assert.equal(overrideReport.usersDeactivated, 2);
      assert.equal(overrideReport.sessionsRevoked, 2);
      assert.equal(store.getUser('mock:emp_0')?.status, 'inactive');
      assert.equal(store.getUser('mock:emp_0')?.permVersion, 2);
      assert.equal(store.getUser('mock:emp_1')?.status, 'inactive');
      assert.equal(store.getUser('mock:emp_1')?.permVersion, 2);
      assert.equal(cbSessionStore.getSession(userSessions[0]!.sessionId)?.status, 'revoked');
      assert.equal(cbSessionStore.getSession(userSessions[1]!.sessionId)?.status, 'revoked');
      for (const us of userSessions.slice(2)) {
        assert.equal(store.getUser(us.userId)?.permVersion, 1);
        assert.equal(cbSessionStore.getSession(us.sessionId)?.status, 'active');
        assert.equal(cbSessionStore.getSession(us.sessionId)?.permHash, us.initialPermHash);
      }

      clockMs += 1000;
      const updateInactiveReceipt = await service.applyEvent({
        eventId: 'evt_update_inactive_emp2',
        eventType: 'user.updated',
        eventTs: clockMs,
        providerId: 'mock',
        isSynthetic: true,
        user: {
          userId: 'mock:emp_2',
          externalSubjectId: 'emp_2',
          displayName: 'Employee 2',
          primaryDeptId: 'dept_eng',
          deptIds: ['dept_eng'],
          status: 'inactive',
        },
      });
      assert.equal(updateInactiveReceipt.applied, true);
      assert.equal(updateInactiveReceipt.revokedSessions, 1);
      assert.equal(store.getUser('mock:emp_2')?.permVersion, 2);
      assert.equal(cbSessionStore.getSession(userSessions[2]!.sessionId)?.status, 'revoked');
      assert.notEqual(readFileSync(cbSnapshotPath, 'utf8'), diskBeforeTrip);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('I-ORG-5: Feishu Contact v3 protocol, singleflight token cache, event normalization, verifyUserActive, and zero secret leakage', async () => {
    const appSecret = 'feishu_app_secret_do_not_leak_999';
    const tokenV1 = 't_secret_tenant_token_v1_888';
    const tokenV2 = 't_secret_tenant_token_v2_999';
    let currentClockMs = 1_765_700_000_000;
    let tokenPostCount = 0;
    let releaseTokenFetch!: () => void;
    let gateTokenFetch = true;
    const tokenGate = new Promise<void>((resolve) => {
      releaseTokenFetch = resolve;
    });
    const recordedUrls: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const parsed = new URL(urlStr);
      recordedUrls.push(`${parsed.pathname}${parsed.search}`);

      if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        tokenPostCount += 1;
        if (gateTokenFetch) {
          await tokenGate;
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { app_secret?: string };
        assert.equal(body.app_secret, appSecret);
        return new Response(
          JSON.stringify({
            code: 0,
            tenant_access_token: tokenPostCount === 1 ? tokenV1 : tokenV2,
            expire: 1000,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (parsed.pathname === '/open-apis/contact/v3/departments') {
        const pt = parsed.searchParams.get('page_token');
        if (!pt) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: true,
                page_token: 'dp_2',
                items: [
                  {
                    open_department_id: 'od_eng',
                    parent_department_id: '0',
                    name: 'Engineering',
                    status: { is_deleted: false },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  open_department_id: 'od_data',
                  parent_department_id: 'od_eng',
                  name: 'Data Team',
                  status: { is_deleted: false },
                },
                {
                  open_department_id: 'od_cyc_a',
                  parent_department_id: 'od_cyc_b',
                  name: 'Cycle A',
                },
                {
                  open_department_id: 'od_cyc_b',
                  parent_department_id: 'od_cyc_a',
                  name: 'Cycle B',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }

      if (parsed.pathname === '/open-apis/contact/v3/users') {
        const pt = parsed.searchParams.get('page_token');
        if (!pt) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: true,
                page_token: 'up_2',
                items: [
                  {
                    union_id: 'on_alice',
                    open_id: 'ou_alice',
                    name: 'Alice Admin',
                    department_ids: ['od_eng', 'od_data'],
                    status: { is_activated: true, is_resigned: false },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  union_id: 'on_bob',
                  name: 'Bob Resigned',
                  department_ids: ['od_data'],
                  status: { is_resigned: true },
                },
                {
                  union_id: 'on_carol',
                  name: 'Carol Frozen',
                  department_ids: ['od_data'],
                  status: { is_frozen: true },
                },
                {
                  union_id: 'on_dave',
                  name: 'Dave Deleted',
                  department_ids: ['od_data'],
                  status: { is_deleted: true },
                },
                {
                  union_id: 'on_erin',
                  name: 'Erin Unactivated',
                  department_ids: [],
                  status: { is_activated: false },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }

      if (parsed.pathname === '/open-apis/contact/v3/users/on_active') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { user: { union_id: 'on_active', status: { is_activated: true } } },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/users/on_missing_404') {
        return new Response(JSON.stringify({ code: 0 }), { status: 404 });
      }
      if (parsed.pathname === '/open-apis/contact/v3/users/on_notfound_code') {
        return new Response(JSON.stringify({ code: 41001, msg: 'not found' }), { status: 200 });
      }
      if (parsed.pathname === '/open-apis/contact/v3/users/on_inactive') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { user: { union_id: 'on_inactive', status: { is_resigned: true } } },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/users/on_server_500') {
        return new Response(JSON.stringify({ code: 99999 }), { status: 500 });
      }

      throw new Error(`Unexpected URL: ${urlStr}`);
    };

    const feishuProvider = createFeishuIdentityProvider({
      appId: 'cli_feishu_test',
      appSecret,
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      adminSubjectIds: ['on_alice'],
      deptSyncStrategy: 'fetch_child',
      userSyncStrategy: 'users',
      fetchImpl: fakeFetch,
      tokenRenewalSkewMs: 120_000,
      nowMs: () => currentClockMs,
    });

    const syncPromise = Promise.all([
      feishuProvider.syncDepartments!(),
      feishuProvider.syncUsers!(),
    ]);
    releaseTokenFetch();
    gateTokenFetch = false;
    const [depts, users] = await syncPromise;

    assert.equal(tokenPostCount, 1);

    const deptById = new Map(depts.map((d) => [d.deptId, d]));
    assert.ok(deptById.has('dept_root'));
    assert.equal(deptById.get('dept_root')?.parentDeptId, null);
    assert.deepEqual(deptById.get('feishu_dept:od_data')?.ancestorDeptIds, [
      'dept_root',
      'feishu_dept:od_eng',
      'feishu_dept:od_data',
    ]);
    assert.ok(deptById.get('feishu_dept:od_cyc_a')!.ancestorDeptIds.length <= 2);

    const userById = new Map(users.map((u) => [u.externalSubjectId, u]));
    assert.equal(userById.get('on_alice')?.status, 'active');
    assert.deepEqual(userById.get('on_alice')?.attributes?.roles, ['platform_admin']);
    assert.equal(userById.get('on_bob')?.status, 'inactive');
    assert.equal(userById.get('on_carol')?.status, 'inactive');
    assert.equal(userById.get('on_dave')?.status, 'inactive');
    assert.equal(userById.get('on_erin')?.status, 'inactive');
    assert.equal(userById.get('on_erin')?.primaryDeptId, 'dept_root');

    currentClockMs += 500_000;
    assert.equal(await feishuProvider.verifyUserActive!('on_active'), true);
    assert.equal(tokenPostCount, 1);

    currentClockMs += 400_000;
    assert.equal(await feishuProvider.verifyUserActive!('on_active'), true);
    assert.equal(tokenPostCount, 2);

    assert.equal(await feishuProvider.verifyUserActive!('on_missing_404'), false);
    assert.equal(await feishuProvider.verifyUserActive!('on_notfound_code'), false);
    assert.equal(await feishuProvider.verifyUserActive!('on_inactive'), false);
    await assert.rejects(() => feishuProvider.verifyUserActive!('on_server_500'), /HTTP 500/);

    const tieStore = new InMemoryOrgDirectoryStore();
    const tieService = new OrgSyncService({ provider: feishuProvider, store: tieStore });
    await tieService.applyEvents([
      {
        eventId: 'evt_tie_active',
        eventType: 'user.updated',
        eventTs: 50_000,
        providerId: 'feishu',
        isSynthetic: false,
        user: {
          userId: 'feishu:on_server_500',
          externalSubjectId: 'on_server_500',
          displayName: 'Flaky User',
          primaryDeptId: 'dept_root',
          deptIds: ['dept_root'],
          status: 'active',
        },
      },
      {
        eventId: 'evt_tie_delete',
        eventType: 'user.deleted',
        eventTs: 50_000,
        providerId: 'feishu',
        isSynthetic: false,
        user: {
          userId: 'feishu:on_server_500',
          externalSubjectId: 'on_server_500',
          displayName: 'Flaky User',
          primaryDeptId: 'dept_root',
          deptIds: ['dept_root'],
          status: 'inactive',
        },
      },
    ]);
    assert.equal(tieStore.getUser('feishu:on_server_500')?.status, 'inactive');

    const bfsFetch: typeof fetch = async (input) => {
      const parsed = new URL(typeof input === 'string' ? input : input.toString());
      if (parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: tokenV1, expire: 7200 }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/departments/0/children') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [{ open_department_id: 'od_parent', parent_department_id: '0', name: 'Parent' }],
            },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/departments/od_parent/children') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  open_department_id: 'od_child',
                  parent_department_id: 'od_parent',
                  name: 'Child',
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/departments/od_child/children') {
        return new Response(
          JSON.stringify({ code: 0, data: { has_more: false, items: [] } }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/open-apis/contact/v3/users/find_by_department') {
        const dId = parsed.searchParams.get('department_id');
        if (dId === 'od_parent') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  { union_id: 'on_shared', name: 'Shared User', department_ids: ['od_parent', 'od_child'] },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (dId === 'od_child') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                items: [
                  { union_id: 'on_shared', name: 'Shared User', department_ids: ['od_parent', 'od_child'] },
                  { union_id: 'on_child_only', name: 'Child User', department_ids: ['od_child'] },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ code: 0, data: { has_more: false, items: [] } }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected BFS URL: ${parsed.pathname}`);
    };

    const bfsProvider = createFeishuIdentityProvider({
      appId: 'cli_bfs',
      appSecret,
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      fetchImpl: bfsFetch,
    });
    const bfsDepts = await bfsProvider.syncDepartments!();
    const bfsUsers = await bfsProvider.syncUsers!();
    assert.deepEqual(
      bfsDepts.map((d) => d.deptId).sort(),
      ['dept_root', 'feishu_dept:od_child', 'feishu_dept:od_parent'],
    );
    assert.deepEqual(
      bfsUsers.map((u) => u.externalSubjectId).sort(),
      ['on_child_only', 'on_shared'],
    );

    const rawV3Events = [
      {
        header: { event_id: 'ev_dc', event_type: 'contact.department.created_v3', create_time: '1765000001' },
        event: { object: { open_department_id: 'od_1', parent_department_id: '0', name: 'Dept 1' } },
      },
      {
        header: { event_id: 'ev_du', event_type: 'contact.department.updated_v3', create_time: '1765000002000' },
        event: { object: { open_department_id: 'od_1', parent_department_id: 'od_eng', name: 'Dept 1 Updated' } },
      },
      {
        header: { event_id: 'ev_dd', event_type: 'contact.department.deleted_v3', create_time: 1765000003 },
        event: {
          object: { open_department_id: 'od_1' },
          old_object: { open_department_id: 'od_1', parent_department_id: 'od_eng', name: 'Dept 1 Updated' },
        },
      },
      {
        header: { event_id: 'ev_uc', event_type: 'contact.user.created_v3', create_time: '1765000004' },
        event: {
          object: {
            union_id: 'on_alice',
            name: 'Alice Admin',
            department_ids: ['od_eng'],
            status: { is_activated: true },
          },
        },
      },
      {
        header: { event_id: 'ev_uu', event_type: 'contact.user.updated_v3', create_time: 1765000005500 },
        event: {
          object: {
            union_id: 'on_alice',
            name: 'Alice Renamed',
            department_ids: ['od_data'],
            status: { is_frozen: true },
          },
        },
      },
      {
        header: { event_id: 'ev_ud', event_type: 'contact.user.deleted_v3', create_time: '1765000006' },
        event: {
          object: { union_id: 'on_alice' },
          old_object: { union_id: 'on_alice', name: 'Alice Renamed', department_ids: ['od_data'] },
        },
      },
    ];

    const normalized = rawV3Events.map((raw) => feishuProvider.normalizeOrgEvent!(raw));
    assert.deepEqual(
      normalized.map((e) => [e.eventType, e.eventTs]),
      [
        ['department.created', 1_765_000_001_000],
        ['department.updated', 1_765_000_002_000],
        ['department.deleted', 1_765_000_003_000],
        ['user.created', 1_765_000_004_000],
        ['user.updated', 1_765_000_005_500],
        ['user.deleted', 1_765_000_006_000],
      ],
    );
    assert.equal(normalized[3]?.user?.roles?.[0], 'platform_admin');
    assert.equal(normalized[4]?.user?.status, 'inactive');
    assert.equal(normalized[5]?.user?.status, 'inactive');

    assert.throws(() => feishuProvider.normalizeOrgEvent!(null), /expected object/);
    assert.throws(
      () =>
        feishuProvider.normalizeOrgEvent!({
          header: { event_id: 'x', event_type: 'unknown.v3', create_time: '1765000000' },
          event: { object: {} },
        }),
      /Unsupported Feishu org event type/,
    );
    assert.throws(
      () =>
        feishuProvider.normalizeOrgEvent!({
          header: { event_id: 'x', event_type: 'contact.user.created_v3', create_time: 'bad' },
          event: { object: { union_id: 'on_1' } },
        }),
      /create_time/,
    );

    const tmpDir = mkdtempSync(join(tmpdir(), 'feishu-leak-check-'));
    try {
      const snapPath = join(tmpDir, 'feishu-snap.json');
      const leakStore = new InMemoryOrgDirectoryStore();
      const leakService = new OrgSyncService({
        provider: feishuProvider,
        store: leakStore,
        snapshotPath: snapPath,
      });
      const receipts = await leakService.applyRawEvents(rawV3Events);
      const serializedOutputs = JSON.stringify({
        depts,
        users,
        normalized,
        receipts,
        snapshot: JSON.parse(readFileSync(snapPath, 'utf8')),
      });
      assert.ok(!serializedOutputs.includes(appSecret));
      assert.ok(!serializedOutputs.includes(tokenV1));
      assert.ok(!serializedOutputs.includes(tokenV2));

      const failingProvider = createFeishuIdentityProvider({
        appId: 'cli_err',
        appSecret,
        redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
        fetchImpl: async () => new Response(JSON.stringify({ code: 10003, msg: 'bad' }), { status: 401 }),
      });
      let caughtMsg = '';
      try {
        await failingProvider.syncDepartments!();
      } catch (err) {
        caughtMsg = err instanceof Error ? err.message : String(err);
      }
      assert.ok(caughtMsg.length > 0);
      assert.ok(!caughtMsg.includes(appSecret));
      assert.ok(!caughtMsg.includes(tokenV1));
      assert.ok(!caughtMsg.includes(tokenV2));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    assert.ok(recordedUrls.some((u) => u.includes('/open-apis/contact/v3/departments')));
    assert.ok(recordedUrls.some((u) => u.includes('/open-apis/contact/v3/users')));
  });

  test('Mock synthetic provider isolation, paginated pullOrgEvents cursor drain, and atomic snapshot persistence', async () => {
    const mockA = createMockIdentityProvider({ eventPageSize: 2 });
    const mockB = createMockIdentityProvider();

    mockA.setSyntheticDepartments([
      { deptId: 'dept_root', parentDeptId: null, name: 'Root A', ancestorDeptIds: ['dept_root'] },
      { deptId: 'dept_custom', parentDeptId: 'dept_root', name: 'Custom A', ancestorDeptIds: ['dept_root', 'dept_custom'] },
    ]);
    mockA.setSyntheticUsers([
      {
        userId: 'mock:custom_1',
        displayName: 'Custom User',
        primaryDeptId: 'dept_custom',
        status: 'active',
        externalProvider: 'mock',
        externalSubjectId: 'custom_1',
      },
    ]);
    mockA.enqueueSyntheticEvents(
      {
        eventId: 'pull_1',
        eventType: 'department.created',
        eventTs: 1001,
        providerId: 'mock',
        isSynthetic: true,
        department: { deptId: 'dept_root', externalId: '0', parentDeptId: null, name: 'Root A' },
      },
      {
        eventId: 'pull_2',
        eventType: 'department.created',
        eventTs: 1002,
        providerId: 'mock',
        isSynthetic: true,
        department: { deptId: 'dept_p2', externalId: 'p2', parentDeptId: 'dept_root', name: 'P2' },
      },
      {
        eventId: 'pull_3',
        eventType: 'user.created',
        eventTs: 1003,
        providerId: 'mock',
        isSynthetic: true,
        user: {
          userId: 'mock:p_u1',
          externalSubjectId: 'p_u1',
          displayName: 'Pull User 1',
          primaryDeptId: 'dept_p2',
          deptIds: ['dept_p2'],
          status: 'active',
        },
      },
      {
        eventId: 'pull_4',
        eventType: 'user.updated',
        eventTs: 1004,
        providerId: 'mock',
        isSynthetic: true,
        user: {
          userId: 'mock:p_u1',
          externalSubjectId: 'p_u1',
          displayName: 'Pull User 1 Updated',
          primaryDeptId: 'dept_p2',
          deptIds: ['dept_p2'],
          status: 'active',
        },
      },
      {
        eventId: 'pull_5',
        eventType: 'user.created',
        eventTs: 1005,
        providerId: 'mock',
        isSynthetic: true,
        user: {
          userId: 'mock:p_u2',
          externalSubjectId: 'p_u2',
          displayName: 'Pull User 2',
          primaryDeptId: 'dept_root',
          deptIds: ['dept_root'],
          status: 'active',
        },
      },
    );

    const bDepts = await mockB.syncDepartments!();
    const bBatch = await mockB.pullOrgEvents!();
    assert.equal(bDepts.length, 4);
    assert.equal(bBatch.events.length, 0);
    assert.equal(bBatch.hasMore, false);

    const tmpDir = mkdtempSync(join(tmpdir(), 'org-snap-store-'));
    try {
      const snapPath = join(tmpDir, 'nested', 'org-directory.json');
      const store = new InMemoryOrgDirectoryStore();
      const fixedClock = 1_765_800_000_000;
      const service = new OrgSyncService({
        provider: mockA,
        store,
        nowMs: () => fixedClock,
        snapshotPath: snapPath,
      });

      const pullResult = await service.pullIncrementalEvents();
      assert.equal(pullResult.receipts.length, 5);
      assert.equal(pullResult.receipts.every((r) => r.applied), true);
      assert.equal(pullResult.cursor?.cursor, '5');
      assert.equal(pullResult.cursor?.watermarkTs, 1005);

      const dirFiles = readdirSync(join(tmpDir, 'nested'));
      assert.deepEqual(dirFiles, ['org-directory.json']);

      const freshStore = new InMemoryOrgDirectoryStore();
      const loaded = freshStore.loadSnapshot(snapPath);
      assert.ok(loaded !== null);
      assert.equal(loaded.schemaVersion, 1);
      freshStore.importSnapshot(loaded);
      assert.deepEqual(
        freshStore.exportSnapshot('mock', fixedClock),
        store.exportSnapshot('mock', fixedClock),
      );
      assert.equal(freshStore.hasProcessedEvent('pull_5'), true);
      assert.equal(freshStore.getUser('mock:p_u1')?.displayName, 'Pull User 1 Updated');

      assert.equal(freshStore.loadSnapshot(join(tmpDir, 'does-not-exist.json')), null);

      const corruptPath = join(tmpDir, 'corrupt.json');
      writeFileSync(corruptPath, '{not-json', 'utf8');
      assert.throws(() => freshStore.loadSnapshot(corruptPath));

      const badVersionPath = join(tmpDir, 'bad-ver.json');
      writeFileSync(badVersionPath, JSON.stringify({ ...loaded, schemaVersion: 2 }), 'utf8');
      assert.throws(() => freshStore.loadSnapshot(badVersionPath), /schemaVersion/);

      assert.throws(() => validateOrgDirectorySnapshot([]), /expected a JSON object/);
      assert.throws(
        () => validateOrgDirectorySnapshot({ ...loaded, departments: [{ bad: true }] }),
        /departments\[0\]/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('HTTP /api/org/* routes (401/403/CSRF/409/200) and org-sync CLI dry-run, apply, and fail-closed feishu config', async () => {
    const config = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1:5173',
      COOKIE_SECURE: 'false',
    });
    const mockProvider = createMockIdentityProvider();
    let serverNowMs = 1_765_900_000_000;

    await withServer(
      {
        auth: { config, provider: mockProvider, nowMs: () => serverNowMs },
        orgSync: { circuitBreaker: { thresholdRatio: 0.1, minBaseline: 4 } },
      },
      async (baseUrl, lakeRoot) => {
        const unauthRoutes: Array<{ method: 'GET' | 'POST'; path: string }> = [
          { method: 'GET', path: '/api/org/directory' },
          { method: 'POST', path: '/api/org/sync/reconcile' },
          { method: 'POST', path: '/api/org/sync/events' },
        ];
        for (const r of unauthRoutes) {
          const res = await fetch(`${baseUrl}${r.path}`, {
            method: r.method,
            headers: r.method === 'POST' ? { 'content-type': 'application/json' } : undefined,
            body: r.method === 'POST' ? '{}' : undefined,
          });
          assert.equal(res.status, 401);
          assert.equal(((await res.json()) as { code: string }).code, 'AUTH_REQUIRED');
        }

        const analyst = await loginMockPersona(baseUrl, 'synth-analyst');
        const admin = await loginMockPersona(baseUrl, 'synth-admin');

        for (const r of unauthRoutes) {
          const res = await fetch(`${baseUrl}${r.path}`, {
            method: r.method,
            headers: {
              cookie: analyst.sidCookie,
              ...(r.method === 'POST' ? { 'content-type': 'application/json', origin: baseUrl } : {}),
            },
            body: r.method === 'POST' ? JSON.stringify({ events: [] }) : undefined,
          });
          assert.equal(res.status, 403);
          assert.equal(((await res.json()) as { code: string }).code, 'FORBIDDEN');
        }

        for (const path of ['/api/org/sync/reconcile', '/api/org/sync/events']) {
          const crossOrigin = await fetch(`${baseUrl}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: admin.sidCookie,
              origin: 'https://evil.example',
            },
            body: '{}',
          });
          assert.equal(crossOrigin.status, 403);
          assert.equal(((await crossOrigin.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');
        }

        const snapPath = join(lakeRoot, '_platform', 'org-directory.json');
        const dryRes = await fetch(`${baseUrl}/api/org/sync/reconcile`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.sidCookie },
          body: JSON.stringify({ dryRun: true }),
        });
        assert.equal(dryRes.status, 200);
        const dryBody = (await dryRes.json()) as { ok: boolean; report: OrgReconciliationReport };
        assert.equal(dryBody.ok, true);
        assert.equal(dryBody.report.dryRun, true);
        assert.equal(dryBody.report.applied, false);
        assert.equal(existsSync(snapPath), false);

        mockProvider.setSyntheticUsers([
          ...(await mockProvider.syncUsers!()),
          {
            userId: 'usr_extra_4',
            displayName: 'Extra User 4',
            primaryDeptId: 'dept_platform',
            status: 'active',
            externalProvider: 'mock',
            externalSubjectId: 'extra-4',
          },
        ]);
        const applyRes = await fetch(`${baseUrl}/api/org/sync/reconcile`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.sidCookie },
          body: JSON.stringify({}),
        });
        assert.equal(applyRes.status, 200);
        const applyBody = (await applyRes.json()) as { ok: boolean; report: OrgReconciliationReport };
        assert.equal(applyBody.ok, true);
        assert.equal(applyBody.report.applied, true);
        assert.equal(existsSync(snapPath), true);

        const dirRes = await fetch(`${baseUrl}/api/org/directory`, {
          headers: { cookie: admin.sidCookie },
        });
        assert.equal(dirRes.status, 200);
        const dirBody = (await dirRes.json()) as { ok: boolean; snapshot: OrgDirectorySnapshot };
        assert.equal(dirBody.snapshot.schemaVersion, 1);
        assert.equal(dirBody.snapshot.users.length, 4);

        mockProvider.setSyntheticUsers([]);
        const cbRes = await fetch(`${baseUrl}/api/org/sync/reconcile`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.sidCookie },
          body: JSON.stringify({}),
        });
        assert.equal(cbRes.status, 409);
        const cbBody = (await cbRes.json()) as {
          ok: boolean;
          code: string;
          report: OrgReconciliationReport;
        };
        assert.equal(cbBody.ok, false);
        assert.equal(cbBody.code, 'ORG_SYNC_CIRCUIT_OPEN');
        assert.equal(cbBody.report.circuitBreaker.tripped, true);

        serverNowMs += 5_000;
        const rawEventRes = await fetch(`${baseUrl}/api/org/sync/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.sidCookie },
          body: JSON.stringify({
            rawProviderEvents: true,
            events: [
              {
                eventId: 'raw_mock_evt_1',
                eventType: 'user.updated',
                eventTs: serverNowMs,
                user: {
                  userId: 'usr_synth_analyst',
                  externalSubjectId: 'synth-analyst',
                  displayName: 'Alex Chen Raw',
                  primaryDeptId: 'dept_platform',
                  deptIds: ['dept_platform'],
                  status: 'active',
                },
              },
            ],
          }),
        });
        assert.equal(rawEventRes.status, 200);
        const rawEventBody = (await rawEventRes.json()) as {
          ok: boolean;
          receipts: Array<{ applied: boolean; syncedSessions: number }>;
          departmentCount: number;
          activeUserCount: number;
          inactiveUserCount: number;
        };
        assert.equal(rawEventBody.ok, true);
        assert.equal(rawEventBody.receipts[0]?.applied, true);
        assert.equal(rawEventBody.receipts[0]?.syncedSessions, 1);
        assert.equal(rawEventBody.departmentCount, 4);
        assert.equal(rawEventBody.activeUserCount, 4);
        assert.equal(rawEventBody.inactiveUserCount, 0);

        const hbUpdated = (await (
          await fetch(`${baseUrl}/api/auth/heartbeat`, {
            headers: { cookie: analyst.sidCookie },
          })
        ).json()) as { permHash: string };
        assert.notEqual(hbUpdated.permHash, analyst.permHash);

        const badRawRes = await fetch(`${baseUrl}/api/org/sync/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.sidCookie },
          body: JSON.stringify({ rawProviderEvents: true, events: [{ bogus: true }] }),
        });
        assert.equal(badRawRes.status, 400);
        assert.equal(((await badRawRes.json()) as { code: string }).code, 'INVALID_ORG_SYNC_EVENT');
      },
    );

    const cliTmp = mkdtempSync(join(tmpdir(), 'org-sync-cli-'));
    try {
      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];

      const helpCode = await runOrgSyncCli(['--help'], {
        env: {},
        stdout: (l) => stdoutLines.push(l),
        stderr: (l) => stderrLines.push(l),
      });
      assert.equal(helpCode, 0);
      assert.ok(stdoutLines.join('\n').includes('"reconcile"'));

      const badArgsCode = await runOrgSyncCli([], {
        env: {},
        stdout: () => {},
        stderr: (l) => stderrLines.push(l),
      });
      assert.equal(badArgsCode, 2);

      const dryOutPath = join(cliTmp, 'dry', 'org-directory.json');
      const dryStdout: string[] = [];
      const dryCode = await runOrgSyncCli(
        ['reconcile', '--provider', 'mock', '--out', dryOutPath, '--dry-run'],
        {
          env: {},
          stdout: (l) => dryStdout.push(l),
          stderr: (l) => stderrLines.push(l),
        },
      );
      assert.equal(dryCode, 0);
      const dryReport = JSON.parse(dryStdout.join('\n')) as OrgReconciliationReport;
      assert.equal(dryReport.ok, true);
      assert.equal(dryReport.dryRun, true);
      assert.equal(dryReport.applied, false);
      assert.equal(existsSync(join(cliTmp, 'dry')), false);

      const applyOutPath = join(cliTmp, 'apply', 'org-directory.json');
      const applyStdout: string[] = [];
      const applyCode = await runOrgSyncCli(
        ['reconcile', '--provider', 'mock', '--out', applyOutPath],
        {
          env: {},
          stdout: (l) => applyStdout.push(l),
          stderr: (l) => stderrLines.push(l),
        },
      );
      assert.equal(applyCode, 0);
      const applyReport = JSON.parse(applyStdout.join('\n')) as OrgReconciliationReport;
      assert.equal(applyReport.ok, true);
      assert.equal(applyReport.applied, true);
      assert.equal(existsSync(applyOutPath), true);
      const writtenSnap = validateOrgDirectorySnapshot(
        JSON.parse(readFileSync(applyOutPath, 'utf8')),
      );
      assert.equal(writtenSnap.schemaVersion, 1);
      assert.equal(writtenSnap.departments.length, 4);
      assert.equal(writtenSnap.users.length, 3);

      const feishuFailStderr: string[] = [];
      const feishuFailCode = await runOrgSyncCli(
        ['reconcile', '--provider', 'feishu', '--out', join(cliTmp, 'feishu.json')],
        {
          env: {},
          stdout: () => {},
          stderr: (l) => feishuFailStderr.push(l),
        },
      );
      assert.equal(feishuFailCode, 1);
      assert.ok(feishuFailStderr.join('\n').includes('FEISHU_APP_ID'));

      const feishuOfflineOut = join(cliTmp, 'feishu-offline', 'org-directory.json');
      const feishuOfflineStdout: string[] = [];
      const feishuOfflineCode = await runOrgSyncCli(
        ['reconcile', '--provider', 'feishu', '--out', feishuOfflineOut, '--dry-run'],
        {
          env: {
            NODE_ENV: 'production',
            FEISHU_APP_ID: 'cli_offline_batch',
            FEISHU_APP_SECRET: 'offline-batch-secret-no-session-secret',
          },
          providerOverride: createMockIdentityProvider(),
          stdout: (l) => feishuOfflineStdout.push(l),
          stderr: () => {},
        },
      );
      assert.equal(feishuOfflineCode, 0);
      assert.equal(existsSync(join(cliTmp, 'feishu-offline')), false);
    } finally {
      rmSync(cliTmp, { recursive: true, force: true });
    }
  });

  test('CR regressions: Feishu userIdType/is_exited/401-clear, deleted-dept cycle rejection, and non-object JSON 400', async () => {
    const capturedUrls: string[] = [];
    let tokenFetches = 0;
    let verifyAttempts = 0;

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      capturedUrls.push(url);
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        tokenFetches += 1;
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: `tat_v${tokenFetches}`, expire: 7200 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/open-apis/contact/v3/users?')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  union_id: 'on_u_exited',
                  open_id: 'ou_u_exited',
                  name: 'Exited User',
                  department_ids: ['0'],
                  status: { is_exited: true },
                },
                {
                  union_id: 'on_u_active',
                  open_id: 'ou_u_active',
                  name: 'Active OpenId User',
                  department_ids: ['0'],
                  status: { is_activated: true },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/open-apis/contact/v3/users/')) {
        verifyAttempts += 1;
        if (verifyAttempts === 1) {
          return new Response('Unauthorized', { status: 401, headers: { 'content-type': 'text/plain' } });
        }
        return new Response(
          JSON.stringify({ code: 0, data: { user: { open_id: 'ou_u_active', status: { is_activated: true } } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const openIdProvider = createFeishuIdentityProvider({
      appId: 'cli_open_id_app',
      appSecret: 'secret_open_id_app',
      redirectUri: 'http://localhost:3000/api/auth/feishu/callback',
      userIdType: 'open_id',
      deptSyncStrategy: 'fetch_child',
      userSyncStrategy: 'users',
      fetchImpl: fakeFetch,
    });

    const syncedUsers = await openIdProvider.syncUsers!();
    const exited = syncedUsers.find((u) => u.externalSubjectId === 'ou_u_exited');
    const active = syncedUsers.find((u) => u.externalSubjectId === 'ou_u_active');
    assert.ok(exited, 'open_id userIdType must select open_id as externalSubjectId');
    assert.equal(exited.status, 'inactive', 'is_exited: true must map to inactive');
    assert.ok(active);
    assert.equal(active.status, 'active');

    await assert.rejects(() => openIdProvider.verifyUserActive!('ou_u_active'), /401/);
    const verified = await openIdProvider.verifyUserActive!('ou_u_active');
    assert.equal(verified, true);
    assert.equal(tokenFetches, 2);
    assert.ok(capturedUrls.some((u) => u.includes('/users/ou_u_active?user_id_type=open_id')));

    const store = new InMemoryOrgDirectoryStore();
    const svc = new OrgSyncService({ provider: createMockIdentityProvider(), store });
    await svc.applyEvents([
      {
        eventId: 'cr_d1',
        eventType: 'department.created',
        eventTs: 100,
        providerId: 'mock',
        isSynthetic: true,
        department: { deptId: 'dept_a', externalId: 'a', parentDeptId: null, name: 'A' },
      },
      {
        eventId: 'cr_d2',
        eventType: 'department.created',
        eventTs: 100,
        providerId: 'mock',
        isSynthetic: true,
        department: { deptId: 'dept_b', externalId: 'b', parentDeptId: 'dept_a', name: 'B' },
      },
    ]);
    const cyclicDelReceipt = await svc.applyEvent({
      eventId: 'cr_d3_cyclic_del',
      eventType: 'department.updated',
      eventTs: 200,
      providerId: 'mock',
      isSynthetic: true,
      department: { deptId: 'dept_a', externalId: 'a', parentDeptId: 'dept_b', name: 'A', isDeleted: true },
    });
    assert.equal(cyclicDelReceipt.applied, false);
    assert.equal(cyclicDelReceipt.reason, 'cycle_rejected');
    assert.equal(store.getDepartment('dept_a')?.parentDeptId, null);

    await withServer({}, async (baseUrl) => {
      const adminLogin = await fetch(`${baseUrl}/api/auth/mock/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ personaId: 'synth-admin' }),
      });
      assert.equal(adminLogin.status, 200);
      const adminCookie = extractCookiePair(adminLogin.headers.getSetCookie(), 'bi_sid');

      for (const path of ['/api/org/sync/reconcile', '/api/org/sync/events']) {
        for (const rawBody of ['null', '[]', '"text"']) {
          const res = await fetch(`${baseUrl}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: adminCookie,
              origin: baseUrl,
            },
            body: rawBody,
          });
          assert.equal(res.status, 400, `${path} with body ${rawBody} must return 400`);
          const payload = (await res.json()) as { code: string };
          assert.equal(payload.code, 'INVALID_ORG_SYNC_EVENT');
        }
      }
    });
  });
});
