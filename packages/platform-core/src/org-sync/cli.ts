import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { IdentityOrgProvider } from '@local-bi/contracts';
import {
  normalizeFeishuOAuthScopes,
  resolveAuthConfigFromEnv,
  resolvePlatformAdminEmailsFromEnv,
  resolvePlatformAdminSubjectIdsFromEnv,
} from '../auth/config.ts';
import { createFeishuIdentityProvider } from '../auth/feishu-provider.ts';
import { createMockIdentityProvider } from '../auth/mock-provider.ts';
import { ControlPlaneOrgDirectoryBridge } from '../control-plane/adapters.ts';
import {
  createControlPlaneStoreFromConfig,
  type ControlPlaneStoreHandle,
  type CreateControlPlaneStoreOptions,
} from '../control-plane/pg-pool.ts';
import type { ControlPlaneStore } from '../control-plane/store.ts';
import { InMemoryOrgDirectoryStore, type OrgDirectoryStore } from './directory-store.ts';
import { OrgSyncService } from './reconciler.ts';

export interface OrgSyncCliIo {
  readonly env?: Record<string, string | undefined>;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly providerOverride?: IdentityOrgProvider;
  readonly controlPlaneStoreOverride?: ControlPlaneStore;
  readonly pgPoolFactory?: CreateControlPlaneStoreOptions['poolFactory'];
}

interface ParsedReconcileArgs {
  readonly kind: 'reconcile';
  readonly providerFlag: 'mock' | 'feishu';
  readonly outPath: string;
  readonly controlPlaneStatePath?: string;
  readonly dryRun: boolean;
  readonly forceCircuitOverride: boolean;
  readonly maxDeactivationRatio?: number;
  readonly minBaseline?: number;
}

type ParsedCliCommand =
  | { readonly kind: 'help' }
  | { readonly kind: 'error'; readonly message: string }
  | ParsedReconcileArgs;

const USAGE_SPEC = {
  usage:
    'bun packages/platform-core/src/org-sync/cli.ts reconcile --provider mock|feishu --out <path> [--control-plane-state <path>] [--dry-run] [--force-circuit-override] [--max-deactivation-ratio <num>] [--min-baseline <int>]',
  subcommands: ['reconcile'],
  options: {
    '--provider': 'mock | feishu (defaults to AUTH_PROVIDER or mock)',
    '--out': 'Path to org directory snapshot JSON (or ORG_SYNC_SNAPSHOT_PATH)',
    '--control-plane-state':
      'Path to unified control-plane-state.json (or CONTROL_PLANE_STATE_PATH; ignored when CONTROL_PLANE_DRIVER=postgres)',
    '--dry-run': 'Compute reconciliation report without modifying disk or store',
    '--force-circuit-override': 'Apply reconciliation even if mass-offboarding threshold is exceeded',
    '--max-deactivation-ratio': 'Number in [0, 1] overriding ORG_SYNC_CB_MAX_RATIO',
    '--min-baseline': 'Non-negative integer overriding ORG_SYNC_CB_MIN_BASELINE',
    '--help, -h': 'Print usage JSON and exit 0',
  },
} as const;

function parseCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): ParsedCliCommand {
  if (argv.includes('--help') || argv.includes('-h')) {
    return { kind: 'help' };
  }

  if (argv.length === 0) {
    return { kind: 'error', message: 'Missing subcommand. Expected "reconcile".' };
  }

  const subcommand = argv[0];
  if (subcommand !== 'reconcile') {
    return {
      kind: 'error',
      message: `Unsupported subcommand "${subcommand}". Expected "reconcile".`,
    };
  }

  let rawProvider = env.AUTH_PROVIDER?.trim() || 'mock';
  let outPath = env.ORG_SYNC_SNAPSHOT_PATH?.trim() || '';
  let controlPlaneStatePath = env.CONTROL_PLANE_STATE_PATH?.trim() || undefined;
  let dryRun = false;
  let forceCircuitOverride = false;
  let maxDeactivationRatio: number | undefined;
  let minBaseline: number | undefined;

  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    const eqIndex = token.indexOf('=');
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;

    const readValue = (): string | null => {
      if (inlineValue !== undefined) {
        return inlineValue;
      }
      if (i + 1 >= rest.length) {
        return null;
      }
      i += 1;
      return rest[i]!;
    };

    switch (flag) {
      case '--provider': {
        const val = readValue();
        if (val === null || val.trim() === '') {
          return { kind: 'error', message: 'Missing value for --provider' };
        }
        rawProvider = val.trim().toLowerCase();
        break;
      }
      case '--out': {
        const val = readValue();
        if (val === null || val.trim() === '') {
          return { kind: 'error', message: 'Missing value for --out' };
        }
        outPath = val.trim();
        break;
      }
      case '--control-plane-state': {
        const val = readValue();
        if (val === null || val.trim() === '') {
          return { kind: 'error', message: 'Missing value for --control-plane-state' };
        }
        controlPlaneStatePath = val.trim();
        break;
      }
      case '--dry-run': {
        if (inlineValue !== undefined) {
          return { kind: 'error', message: '--dry-run does not take a value' };
        }
        dryRun = true;
        break;
      }
      case '--force-circuit-override': {
        if (inlineValue !== undefined) {
          return { kind: 'error', message: '--force-circuit-override does not take a value' };
        }
        forceCircuitOverride = true;
        break;
      }
      case '--max-deactivation-ratio': {
        const val = readValue();
        if (val === null || val.trim() === '') {
          return { kind: 'error', message: 'Missing value for --max-deactivation-ratio' };
        }
        const parsed = Number(val.trim());
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          return {
            kind: 'error',
            message: `Invalid --max-deactivation-ratio "${val}": expected a number between 0 and 1`,
          };
        }
        maxDeactivationRatio = parsed;
        break;
      }
      case '--min-baseline': {
        const val = readValue();
        if (val === null || val.trim() === '') {
          return { kind: 'error', message: 'Missing value for --min-baseline' };
        }
        const parsed = Number(val.trim());
        if (!Number.isInteger(parsed) || parsed < 0) {
          return {
            kind: 'error',
            message: `Invalid --min-baseline "${val}": expected a non-negative integer`,
          };
        }
        minBaseline = parsed;
        break;
      }
      default:
        return { kind: 'error', message: `Unknown argument "${token}"` };
    }
  }

  if (rawProvider !== 'mock' && rawProvider !== 'feishu') {
    return {
      kind: 'error',
      message: `Invalid --provider "${rawProvider}": expected "mock" or "feishu"`,
    };
  }

  if (!outPath) {
    return {
      kind: 'error',
      message: 'Missing required --out <path> (or ORG_SYNC_SNAPSHOT_PATH)',
    };
  }

  return {
    kind: 'reconcile',
    providerFlag: rawProvider,
    outPath,
    ...(controlPlaneStatePath !== undefined ? { controlPlaneStatePath } : {}),
    dryRun,
    forceCircuitOverride,
    maxDeactivationRatio,
    minBaseline,
  };
}

export async function runOrgSyncCli(
  argv: readonly string[] = process.argv.slice(2),
  io: OrgSyncCliIo = {},
): Promise<number> {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));

  const parsed = parseCliArgs(argv, env);
  if (parsed.kind === 'help') {
    stdout(JSON.stringify(USAGE_SPEC, null, 2));
    return 0;
  }

  if (parsed.kind === 'error') {
    stderr(JSON.stringify({ ok: false, error: parsed.message, usage: USAGE_SPEC.usage }, null, 2));
    return 2;
  }

  try {
    const rawEnvRatio = env.ORG_SYNC_CB_MAX_RATIO?.trim();
    const envRatio =
      rawEnvRatio && rawEnvRatio.length > 0 ? Number(rawEnvRatio) : 0.1;
    if (!Number.isFinite(envRatio) || envRatio < 0 || envRatio > 1) {
      throw new Error('Invalid ORG_SYNC_CB_MAX_RATIO: expected a number between 0 and 1');
    }

    const rawEnvMinBaseline = env.ORG_SYNC_CB_MIN_BASELINE?.trim();
    const envMinBaseline =
      rawEnvMinBaseline && rawEnvMinBaseline.length > 0 ? Number(rawEnvMinBaseline) : 10;
    if (!Number.isInteger(envMinBaseline) || envMinBaseline <= 0) {
      throw new Error('Invalid ORG_SYNC_CB_MIN_BASELINE: expected a positive integer');
    }

    const provider: IdentityOrgProvider =
      io.providerOverride ??
      (parsed.providerFlag === 'feishu'
        ? (() => {
            const appId = env.FEISHU_APP_ID?.trim() ?? '';
            const appSecret = env.FEISHU_APP_SECRET?.trim() ?? '';
            if (!appId) {
              throw new Error('Provider "feishu" requires non-empty FEISHU_APP_ID');
            }
            if (!appSecret) {
              throw new Error('Provider "feishu" requires non-empty FEISHU_APP_SECRET');
            }
            const rawUserIdType =
              (env.FEISHU_USER_ID_TYPE ?? 'union_id').trim().toLowerCase() || 'union_id';
            if (rawUserIdType !== 'open_id' && rawUserIdType !== 'union_id') {
              throw new Error(
                `Invalid FEISHU_USER_ID_TYPE "${rawUserIdType}": expected "open_id" or "union_id"`,
              );
            }
            const adminSubjectIds = resolvePlatformAdminSubjectIdsFromEnv(env);
            const adminEmails = resolvePlatformAdminEmailsFromEnv(env);
            const redirectUri =
              env.FEISHU_REDIRECT_URI?.trim() || 'http://localhost:3000/api/auth/feishu/callback';
            return createFeishuIdentityProvider({
              appId,
              appSecret,
              redirectUri,
              oauthScopes: normalizeFeishuOAuthScopes(env.FEISHU_OAUTH_SCOPES),
              accountsBaseUrl: env.FEISHU_ACCOUNTS_BASE_URL?.trim() || undefined,
              openApiBaseUrl: env.FEISHU_OPEN_API_BASE_URL?.trim() || undefined,
              adminSubjectIds,
              adminEmails,
              userIdType: rawUserIdType,
            });
          })()
        : createMockIdentityProvider());

    const rawDriver = (env.CONTROL_PLANE_DRIVER ?? 'memory').trim().toLowerCase() || 'memory';
    if (rawDriver !== 'memory' && rawDriver !== 'file' && rawDriver !== 'postgres') {
      throw new Error(
        `Invalid CONTROL_PLANE_DRIVER "${rawDriver}": expected "memory", "file", or "postgres"`,
      );
    }
    const isPostgresDriver = rawDriver === 'postgres';
    const resolvedOutPath = resolve(parsed.outPath);
    const derivedSiblingStatePath =
      basename(dirname(resolvedOutPath)) === '_platform'
        ? join(dirname(resolvedOutPath), 'control-plane-state.json')
        : undefined;
    const effectiveControlPlaneStatePath = !isPostgresDriver
      ? (parsed.controlPlaneStatePath ? resolve(parsed.controlPlaneStatePath) : derivedSiblingStatePath)
      : undefined;

    let cpHandle: ControlPlaneStoreHandle | null = null;
    let bridge: ControlPlaneOrgDirectoryBridge | null = null;
    let store: OrgDirectoryStore;

    try {
      if (io.controlPlaneStoreOverride) {
        if (parsed.dryRun) {
          const readOnlyBridge = new ControlPlaneOrgDirectoryBridge(io.controlPlaneStoreOverride);
          await readOnlyBridge.hydrate();
          const memStore = new InMemoryOrgDirectoryStore();
          if (readOnlyBridge.listDepartments().length > 0 || readOnlyBridge.listUsers().length > 0) {
            memStore.importSnapshot(readOnlyBridge.exportSnapshot(parsed.providerFlag));
          } else {
            const existingSnapshot = memStore.loadSnapshot(resolvedOutPath);
            if (existingSnapshot) {
              memStore.importSnapshot(existingSnapshot);
            }
          }
          store = memStore;
        } else {
          bridge = new ControlPlaneOrgDirectoryBridge(io.controlPlaneStoreOverride);
          await bridge.hydrate();
          const diskSnapshot = bridge.loadSnapshot(resolvedOutPath);
          if (diskSnapshot) {
            await bridge.syncSnapshot(diskSnapshot);
          }
          store = bridge;
        }
      } else if (isPostgresDriver) {
        const cpEnv: Record<string, string | undefined> = {
          ...env,
          AUTH_PROVIDER: 'mock',
          NODE_ENV: 'development',
        };
        const cpAuthConfig = resolveAuthConfigFromEnv(cpEnv);
        cpHandle = createControlPlaneStoreFromConfig({
          config: cpAuthConfig.controlPlane,
          tokenEncryptionSecret: env.AUTH_SESSION_SECRET?.trim() || undefined,
          ...(io.pgPoolFactory ? { poolFactory: io.pgPoolFactory } : {}),
          pgPoolOptions: { applicationName: 'local-bi-org-sync-cli' },
        });
        await cpHandle.ensureReady();
        if (parsed.dryRun) {
          const readOnlyBridge = new ControlPlaneOrgDirectoryBridge(cpHandle.store);
          await readOnlyBridge.hydrate();
          const memStore = new InMemoryOrgDirectoryStore();
          if (readOnlyBridge.listDepartments().length > 0 || readOnlyBridge.listUsers().length > 0) {
            memStore.importSnapshot(readOnlyBridge.exportSnapshot(parsed.providerFlag));
          } else {
            const existingSnapshot = memStore.loadSnapshot(resolvedOutPath);
            if (existingSnapshot) {
              memStore.importSnapshot(existingSnapshot);
            }
          }
          store = memStore;
        } else {
          bridge = new ControlPlaneOrgDirectoryBridge(cpHandle.store);
          await bridge.hydrate();
          const diskSnapshot = bridge.loadSnapshot(resolvedOutPath);
          if (diskSnapshot) {
            await bridge.syncSnapshot(diskSnapshot);
          }
          store = bridge;
        }
      } else if (effectiveControlPlaneStatePath) {
        if (parsed.dryRun) {
          const memStore = new InMemoryOrgDirectoryStore();
          if (existsSync(effectiveControlPlaneStatePath)) {
            const readHandle = createControlPlaneStoreFromConfig({
              config: { driver: 'file', statePath: effectiveControlPlaneStatePath },
              tokenEncryptionSecret: env.AUTH_SESSION_SECRET?.trim() || undefined,
            });
            const readBridge = new ControlPlaneOrgDirectoryBridge(readHandle.store);
            await readBridge.hydrate();
            if (readBridge.listDepartments().length > 0 || readBridge.listUsers().length > 0) {
              memStore.importSnapshot(readBridge.exportSnapshot(parsed.providerFlag));
            }
          }
          if (memStore.listDepartments().length === 0 && memStore.listUsers().length === 0) {
            const existingSnapshot = memStore.loadSnapshot(resolvedOutPath);
            if (existingSnapshot) {
              memStore.importSnapshot(existingSnapshot);
            }
          }
          store = memStore;
        } else {
          cpHandle = createControlPlaneStoreFromConfig({
            config: { driver: 'file', statePath: effectiveControlPlaneStatePath },
            tokenEncryptionSecret: env.AUTH_SESSION_SECRET?.trim() || undefined,
          });
          bridge = new ControlPlaneOrgDirectoryBridge(cpHandle.store);
          await bridge.hydrate();
          const diskSnapshot = bridge.loadSnapshot(resolvedOutPath);
          if (diskSnapshot) {
            await bridge.syncSnapshot(diskSnapshot);
          }
          store = bridge;
        }
      } else {
        const memStore = new InMemoryOrgDirectoryStore();
        const existingSnapshot = memStore.loadSnapshot(resolvedOutPath);
        if (existingSnapshot) {
          memStore.importSnapshot(existingSnapshot);
        }
        store = memStore;
      }

      const thresholdRatio = parsed.maxDeactivationRatio ?? envRatio;
      const minBaseline = parsed.minBaseline ?? envMinBaseline;

      const service = new OrgSyncService({
        provider,
        store,
        circuitBreaker: {
          thresholdRatio,
          minBaseline,
        },
        snapshotPath: parsed.dryRun ? undefined : resolvedOutPath,
      });

      const report = await service.reconcileFull({
        dryRun: parsed.dryRun,
        forceCircuitOverride: parsed.forceCircuitOverride,
        maxDeactivationRatio: thresholdRatio,
        minBaseline,
      });

      if (bridge && !parsed.dryRun) {
        await bridge.flush();
      }

      stdout(JSON.stringify(report, null, 2));
      return report.ok ? 0 : 1;
    } finally {
      await cpHandle?.close();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(JSON.stringify({ ok: false, error: message }, null, 2));
    return 1;
  }
}

if ((import.meta as { readonly main?: boolean }).main) {
  runOrgSyncCli().then((code) => {
    process.exitCode = code;
  });
}
