#!/usr/bin/env node
/**
 * Idempotent local development seeder supporting BOTH:
 * - Zero-Docker default fallback: CONTROL_PLANE_DRIVER=file + OBJECT_STORAGE_DRIVER=local
 * - Optional Docker dev stack:    CONTROL_PLANE_DRIVER=postgres + OBJECT_STORAGE_DRIVER=s3 (SeaweedFS)
 *
 * Seeds synthetic organization fixtures, default V3 permissions policy, and a starter
 * lakehouse release manifest + pointer (`isSynthetic: true`) with zero production data.
 *
 * Usage:
 *   node scripts/seed-local-dev.mjs [--driver file|postgres] [--storage local|s3]
 *     [--domain template-demo] [--lake-root .local-lake] [--state-path <file>]
 *     [--dry-run] [--json]
 */

import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createNodePgExecutor,
  DEFAULT_DEV_CONTROL_ROLE_PASSWORD,
  DEFAULT_DEV_PG_DB,
  DEFAULT_DEV_PG_HOST,
  DEFAULT_DEV_PG_PORT,
  isLoopbackPgUrl,
  redactPgUrl,
  sha256Hex,
} from './dev-db-migrate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_SEED_DOMAIN = 'template-demo';
export const DEFAULT_SEED_VERSION = 'seed-v1';
export const DEFAULT_SEED_TIMESTAMP = '2026-01-01T00:00:00.000Z';
export const DEFAULT_S3_ENDPOINT = 'http://127.0.0.1:8333';
export const DEFAULT_S3_BUCKET = 'app-base-local';
export const DEFAULT_S3_REGION = 'us-east-1';
export const DEFAULT_LOCAL_DEV_S3_ACCESS_KEY = 'local-dev-access-key';
export const DEFAULT_LOCAL_DEV_S3_SECRET_KEY = 'local-dev-secret-key';

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function assertSafeIdentifier(value, label) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    !SAFE_ID_RE.test(value)
  ) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
  return value;
}

export function buildDefaultLocalControlPgUrl(env = process.env) {
  const host = (env.DEV_PG_HOST || DEFAULT_DEV_PG_HOST).trim();
  const port = (env.DEV_PG_PORT || DEFAULT_DEV_PG_PORT).trim();
  const db = (env.DEV_PG_DB || DEFAULT_DEV_PG_DB).trim();
  const password = env.DEV_PG_CONTROL_PASSWORD || DEFAULT_DEV_CONTROL_ROLE_PASSWORD;
  return `postgres://app_control_rw:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(db)}`;
}

function isLoopbackHttpUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported object storage endpoint scheme: ${parsed.protocol}`);
  }
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
}

export function parseSeedArgs(argv, env = process.env) {
  let driver = (env.CONTROL_PLANE_DRIVER || '').trim().toLowerCase() === 'postgres' ? 'postgres' : 'file';
  let storage = (env.OBJECT_STORAGE_DRIVER || '').trim().toLowerCase() === 's3' ? 's3' : 'local';
  let domainId = (env.BI_ACTIVE_DOMAIN || DEFAULT_SEED_DOMAIN).trim();
  let dataVersion = DEFAULT_SEED_VERSION;
  let lakeRoot = path.resolve(env.LAKE_ROOT || '.local-lake');
  let statePath = (env.CONTROL_PLANE_STATE_PATH || '').trim() || null;
  let pgUrl = (env.CONTROL_PLANE_PG_URL || '').trim() || buildDefaultLocalControlPgUrl(env);
  let s3Endpoint =
    (env.OBJECT_STORAGE_ENDPOINT || '').trim() ||
    `http://127.0.0.1:${(env.DEV_S3_PORT || '8333').trim()}`;
  let s3Bucket =
    (env.OBJECT_STORAGE_BUCKET || '').trim() ||
    (env.DEV_S3_BUCKET || '').trim() ||
    DEFAULT_S3_BUCKET;
  let s3Region = (env.OBJECT_STORAGE_REGION || DEFAULT_S3_REGION).trim();
  let s3AccessKeyId = (env.OBJECT_STORAGE_ACCESS_KEY_ID || '').trim();
  let s3SecretAccessKey = (env.OBJECT_STORAGE_SECRET_ACCESS_KEY || '').trim();
  let dryRun = false;
  let json = false;
  let allowRemoteSeed = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--allow-remote-seed') {
      allowRemoteSeed = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--driver') {
      const next = (argv[++i] || '').trim().toLowerCase();
      if (next !== 'file' && next !== 'postgres') {
        throw new Error(`Invalid --driver ${JSON.stringify(next)}: expected "file" or "postgres"`);
      }
      driver = next;
    } else if (arg === '--storage') {
      const next = (argv[++i] || '').trim().toLowerCase();
      if (next !== 'local' && next !== 's3') {
        throw new Error(`Invalid --storage ${JSON.stringify(next)}: expected "local" or "s3"`);
      }
      storage = next;
    } else if (arg === '--domain') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--domain requires a domain identifier');
      }
      domainId = next.trim();
    } else if (arg === '--version') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--version requires a data version identifier');
      }
      dataVersion = next.trim();
    } else if (arg === '--lake-root') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--lake-root requires a directory path');
      }
      lakeRoot = path.resolve(next);
    } else if (arg === '--state-path') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--state-path requires a file path');
      }
      statePath = path.resolve(next);
    } else if (arg === '--pg-url') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--pg-url requires a postgres:// URL');
      }
      pgUrl = next.trim();
    } else if (arg === '--s3-endpoint') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--s3-endpoint requires a URL');
      }
      s3Endpoint = next.trim();
    } else if (arg === '--s3-bucket') {
      const next = argv[++i];
      if (!next) {
        throw new Error('--s3-bucket requires a bucket name');
      }
      s3Bucket = next.trim();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  assertSafeIdentifier(domainId, 'domainId');
  assertSafeIdentifier(dataVersion, 'dataVersion');
  const resolvedStatePath =
    statePath || path.join(lakeRoot, '_platform', 'control-plane-state.json');

  // Apply non-secret local dev S3 credentials ONLY for loopback SeaweedFS endpoints.
  if (storage === 's3' && !s3AccessKeyId && !s3SecretAccessKey && isLoopbackHttpUrl(s3Endpoint)) {
    s3AccessKeyId = DEFAULT_LOCAL_DEV_S3_ACCESS_KEY;
    s3SecretAccessKey = DEFAULT_LOCAL_DEV_S3_SECRET_KEY;
  }

  return {
    driver,
    storage,
    domainId,
    dataVersion,
    lakeRoot,
    statePath: resolvedStatePath,
    pgUrl,
    s3Endpoint,
    s3Bucket,
    s3Region,
    s3AccessKeyId,
    s3SecretAccessKey,
    dryRun,
    json,
    allowRemoteSeed,
    help,
  };
}

export function buildLocalSeedBundle(options = {}) {
  const domainId = assertSafeIdentifier(options.domainId || DEFAULT_SEED_DOMAIN, 'domainId');
  const dataVersion = assertSafeIdentifier(
    options.dataVersion || DEFAULT_SEED_VERSION,
    'dataVersion',
  );
  const timestamp = options.timestamp || DEFAULT_SEED_TIMESTAMP;
  const storageBackend = options.storage === 's3' ? 's3' : 'local';

  // Synthetic org directory matching packages/platform-core/src/auth/mock-provider.ts
  const departments = [
    {
      deptId: 'dept_root',
      externalProvider: 'mock',
      externalId: 'mock_dept_root',
      name: 'Organization Root',
      parentDeptId: null,
      ancestorDeptIds: ['dept_root'],
      isDeleted: false,
      unresolvedParent: false,
      lastEventTs: 1,
      lastEventId: 'seed_dept_root',
    },
    {
      deptId: 'dept_analytics',
      externalProvider: 'mock',
      externalId: 'mock_dept_analytics',
      name: 'Analytics Department',
      parentDeptId: 'dept_root',
      ancestorDeptIds: ['dept_root', 'dept_analytics'],
      isDeleted: false,
      unresolvedParent: false,
      lastEventTs: 1,
      lastEventId: 'seed_dept_analytics',
    },
    {
      deptId: 'dept_platform',
      externalProvider: 'mock',
      externalId: 'mock_dept_platform',
      name: 'Platform Department',
      parentDeptId: 'dept_root',
      ancestorDeptIds: ['dept_root', 'dept_platform'],
      isDeleted: false,
      unresolvedParent: false,
      lastEventTs: 1,
      lastEventId: 'seed_dept_platform',
    },
    {
      deptId: 'dept_operations',
      externalProvider: 'mock',
      externalId: 'mock_dept_operations',
      name: 'Operations Department',
      parentDeptId: 'dept_root',
      ancestorDeptIds: ['dept_root', 'dept_operations'],
      isDeleted: false,
      unresolvedParent: false,
      lastEventTs: 1,
      lastEventId: 'seed_dept_operations',
    },
  ];

  const users = [
    {
      userId: 'usr_synth_analyst',
      externalProvider: 'mock',
      externalSubjectId: 'synth-analyst',
      externalIdentities: { mock: 'synth-analyst' },
      displayName: 'Alex Chen',
      primaryDeptId: 'dept_analytics',
      deptIds: ['dept_analytics'],
      ancestorDeptIds: ['dept_root', 'dept_analytics'],
      status: 'active',
      roles: ['platform_user'],
      attributes: {
        email: 'alex.chen@synthetic.local',
        isSynthetic: true,
      },
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 1,
      lastEventId: 'seed_usr_synth_analyst',
    },
    {
      userId: 'usr_synth_admin',
      externalProvider: 'mock',
      externalSubjectId: 'synth-admin',
      externalIdentities: { mock: 'synth-admin' },
      displayName: 'Morgan Lee',
      primaryDeptId: 'dept_platform',
      deptIds: ['dept_platform'],
      ancestorDeptIds: ['dept_root', 'dept_platform'],
      status: 'active',
      roles: ['platform_admin'],
      attributes: {
        email: 'morgan.lee@synthetic.local',
        isSynthetic: true,
      },
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 1,
      lastEventId: 'seed_usr_synth_admin',
    },
    {
      userId: 'usr_synth_viewer',
      externalProvider: 'mock',
      externalSubjectId: 'synth-viewer',
      externalIdentities: { mock: 'synth-viewer' },
      displayName: 'Taylor Wu',
      primaryDeptId: 'dept_operations',
      deptIds: ['dept_operations'],
      ancestorDeptIds: ['dept_root', 'dept_operations'],
      status: 'active',
      roles: ['platform_user'],
      attributes: {
        email: 'taylor.wu@synthetic.local',
        isSynthetic: true,
      },
      permVersion: 1,
      isSynthetic: true,
      lastEventTs: 1,
      lastEventId: 'seed_usr_synth_viewer',
    },
  ];

  const allowedUserIds = users.map((u) => u.userId);
  const permissionsConfig = {
    schemaVersion: 3,
    updatedAt: timestamp,
    updatedBy: 'seed-local-dev',
    revision: 1,
    roles: [
      {
        id: 'role_member',
        name: 'Member',
        description: 'Default standard workspace member role',
        isBuiltin: true,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      {
        id: 'role_admin',
        name: 'Admin',
        description: 'Workspace administrator role',
        isBuiltin: true,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
    userRoleAssignments: {
      usr_synth_admin: ['role_admin'],
    },
    loginAllowlist: {
      mode: 'allowlist',
      allowedUserIds,
      allowedEmails: [],
      allowedDeptIds: [],
    },
    rules: [],
    pagePolicies: {
      defaultPolicy: {
        allowedPages: [],
        variables: {
          mode: 'org_bound',
          allowUnfilteredAll: false,
          manualValues: [],
        },
      },
      roleRules: {},
      deptRules: {},
      userOverrides: {},
    },
    dataSourcePolicies: {
      defaultRules: {},
      roleRules: {},
      deptRules: {},
      userOverrides: {},
    },
  };

  const userRoleAssignments = [
    {
      domainId,
      userId: 'usr_synth_admin',
      roleId: 'role_admin',
      orderIndex: 0,
      assignedBy: 'seed-local-dev',
      assignedAt: timestamp,
    },
  ];

  const loginAllowlist = allowedUserIds.map((userId) => ({
    domainId,
    entryType: 'user_id',
    entryValue: userId,
    createdBy: 'seed-local-dev',
    createdAt: timestamp,
  }));

  // Starter synthetic lakehouse slices matching domains/_template/domain.manifest.json
  const summaryCubeRows = [
    {
      period: '2026-01',
      dept_id: 'dept_analytics',
      record_count: 12,
      metric_total: 420,
      is_synthetic: true,
    },
    {
      period: '2026-01',
      dept_id: 'dept_operations',
      record_count: 8,
      metric_total: 260,
      is_synthetic: true,
    },
  ];
  const activeRows = [
    {
      record_id: 'seed_row_001',
      dept_id: 'dept_analytics',
      owner_user_id: 'usr_synth_analyst',
      status: 'active',
      amount: 210,
      is_synthetic: true,
    },
    {
      record_id: 'seed_row_002',
      dept_id: 'dept_operations',
      owner_user_id: 'usr_synth_viewer',
      status: 'active',
      amount: 130,
      is_synthetic: true,
    },
  ];

  const summaryCubeJson = `${JSON.stringify(summaryCubeRows, null, 2)}\n`;
  const activeRowsJson = `${JSON.stringify(activeRows, null, 2)}\n`;
  const summaryBuf = Buffer.from(summaryCubeJson, 'utf8');
  const activeRowsBuf = Buffer.from(activeRowsJson, 'utf8');

  const manifest = {
    domainId,
    dataVersion,
    generatedAt: timestamp,
    isSynthetic: true,
    sourceMode: 'local-synthetic',
    storageBackend,
    artifacts: [
      {
        name: 'summary_cube',
        path: 'ads/summary_cube.json',
        rowCount: summaryCubeRows.length,
        byteSize: summaryBuf.length,
        sha256: sha256Hex(summaryCubeJson),
        format: 'json',
        sliceRole: 'canonical',
      },
      {
        name: 'row_detail',
        path: 'dwd/active_rows.json',
        rowCount: activeRows.length,
        byteSize: activeRowsBuf.length,
        sha256: sha256Hex(activeRowsJson),
        format: 'json',
        sliceRole: 'canonical',
      },
    ],
  };

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestSha256 = sha256Hex(manifestJson);
  const manifestKey = `${domainId}/lake/v=${dataVersion}/release-manifest.json`;
  const pointerKey = `${domainId}/current-pointer.json`;

  const pointer = {
    domainId,
    activeVersion: dataVersion,
    previousVersion: null,
    switchedAt: timestamp,
    manifestPath: manifestKey,
    manifestSha256,
    storageBackend,
    ...(storageBackend === 's3' && options.s3Bucket ? { storageBucket: options.s3Bucket } : {}),
    isSynthetic: true,
    sourceMode: 'local-synthetic',
  };
  const pointerJson = `${JSON.stringify(pointer, null, 2)}\n`;

  const lakeFiles = [
    {
      key: `${domainId}/lake/v=${dataVersion}/ads/summary_cube.json`,
      body: summaryCubeJson,
      sha256: sha256Hex(summaryCubeJson),
      byteSize: summaryBuf.length,
    },
    {
      key: `${domainId}/lake/v=${dataVersion}/dwd/active_rows.json`,
      body: activeRowsJson,
      sha256: sha256Hex(activeRowsJson),
      byteSize: activeRowsBuf.length,
    },
    {
      key: manifestKey,
      body: manifestJson,
      sha256: manifestSha256,
      byteSize: Buffer.byteLength(manifestJson, 'utf8'),
    },
    {
      key: pointerKey,
      body: pointerJson,
      sha256: sha256Hex(pointerJson),
      byteSize: Buffer.byteLength(pointerJson, 'utf8'),
    },
  ];

  return {
    domainId,
    dataVersion,
    timestamp,
    departments,
    users,
    permissionsConfig,
    userRoleAssignments,
    loginAllowlist,
    manifest,
    pointer,
    lakeFiles,
  };
}

function assertNotSymlinkIfExists(targetPath, label) {
  if (!existsSync(targetPath)) {
    return;
  }
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink target for ${label}: ${targetPath}`);
  }
}

function resolveContainedTargetPath(baseDir, relSegments, label, createMissingParents) {
  const resolvedBase = path.resolve(baseDir);
  if (existsSync(resolvedBase)) {
    assertNotSymlinkIfExists(resolvedBase, `${label} root`);
  } else if (createMissingParents) {
    mkdirSync(resolvedBase, { recursive: true });
  }
  const baseReal = existsSync(resolvedBase) ? realpathSync(resolvedBase) : resolvedBase;
  let current = baseReal;

  for (let i = 0; i < relSegments.length; i += 1) {
    const seg = relSegments[i];
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Unsafe ${label} path segment: ${JSON.stringify(seg)}`);
    }
    const nextPath = path.join(current, seg);
    const isFileSegment = i === relSegments.length - 1;

    if (existsSync(nextPath)) {
      const st = lstatSync(nextPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink segment for ${label}: ${nextPath}`);
      }
      if (!isFileSegment && !st.isDirectory()) {
        throw new Error(`Path component is not a directory for ${label}: ${nextPath}`);
      }
      const real = realpathSync(nextPath);
      if (real !== baseReal && !real.startsWith(`${baseReal}${path.sep}`)) {
        throw new Error(`Resolved path escapes root directory for ${label}: ${nextPath}`);
      }
    } else if (!isFileSegment && createMissingParents) {
      mkdirSync(nextPath);
    }
    current = nextPath;
  }

  return { baseReal, targetPath: current };
}

const OS_TOP_LEVEL_SYMLINKS = new Set(['/tmp', '/var', '/etc']);

function assertSafeStatePathChain(statePath, lakeRoot, createMissingParents) {
  const resolvedState = path.resolve(statePath);
  if (lakeRoot) {
    const resolvedLake = path.resolve(lakeRoot);
    const rel = path.relative(resolvedLake, resolvedState);
    if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const segments = rel.split(path.sep);
      return resolveContainedTargetPath(
        resolvedLake,
        segments,
        'control-plane state',
        createMissingParents,
      ).targetPath;
    }
  }

  // Standalone statePath outside lakeRoot: walk every path component from root down to target,
  // rejecting any symlink segment (excluding standard macOS top-level /var, /tmp, /etc aliases).
  const parsed = path.parse(resolvedState);
  const segments = resolvedState
    .slice(parsed.root.length)
    .split(path.sep)
    .filter(Boolean);
  let cursor = parsed.root;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]);
    const isFileSegment = i === segments.length - 1;
    if (existsSync(cursor)) {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink() && !(i === 0 && OS_TOP_LEVEL_SYMLINKS.has(cursor))) {
        throw new Error(
          `Refusing symlink segment for control-plane state path: ${cursor}`,
        );
      }
      if (!isFileSegment && !st.isDirectory() && !st.isSymbolicLink()) {
        throw new Error(
          `Control-plane state path component is not a directory: ${cursor}`,
        );
      }
    } else if (!isFileSegment && createMissingParents) {
      mkdirSync(cursor, { mode: 0o700 });
    }
  }
  return resolvedState;
}

function writeFileAtomic(targetPath, content, fileMode = 0o600) {
  const dirPath = path.dirname(targetPath);
  mkdirSync(dirPath, { recursive: true });
  assertNotSymlinkIfExists(dirPath, 'parent directory');
  assertNotSymlinkIfExists(targetPath, 'target file');

  const tmpPath = path.join(dirPath, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: fileMode });
    renameSync(tmpPath, targetPath);
    try {
      chmodSync(targetPath, fileMode);
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX mode bits.
    }
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function mergeByKey(existingList, seedList, keyFn) {
  const merged = [];
  const indexByKey = new Map();
  for (const item of existingList || []) {
    const key = keyFn(item);
    indexByKey.set(key, merged.length);
    merged.push(item);
  }
  let inserted = 0;
  let updated = 0;
  for (const item of seedList) {
    const key = keyFn(item);
    if (indexByKey.has(key)) {
      merged[indexByKey.get(key)] = item;
      updated += 1;
    } else {
      indexByKey.set(key, merged.length);
      merged.push(item);
      inserted += 1;
    }
  }
  return { merged, inserted, updated };
}

function appendMissingByKey(existingList, seedList, keyFn) {
  const merged = [...(existingList || [])];
  const seen = new Set(merged.map(keyFn));
  let inserted = 0;
  for (const item of seedList) {
    const key = keyFn(item);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
      inserted += 1;
    }
  }
  return { merged, inserted };
}

export function seedFileControlPlane({ statePath, lakeRoot, bundle, dryRun = false }) {
  const safeStatePath = assertSafeStatePathChain(statePath, lakeRoot, !dryRun);
  const exists = existsSync(safeStatePath);
  let state;

  if (exists) {
    const parsed = JSON.parse(readFileSync(safeStatePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1) {
      throw new Error(
        `Existing control-plane state file has unsupported schemaVersion: ${statePath}`,
      );
    }
    state = parsed;
  } else {
    state = {
      schemaVersion: 1,
      securityEpoch: {
        globalEpoch: 1,
        mcpEnabled: true,
        killSwitchActive: false,
        policyRevision: 1,
        sessionRevision: 1,
        orgRevision: 1,
        triggeredBy: null,
        reason: null,
        updatedAt: bundle.timestamp,
      },
      sessions: [],
      departments: [],
      users: [],
      orgCursors: [],
      latestCursorProviderId: null,
      processedOrgEventIds: [],
      deviceCodes: [],
      policies: [],
      permissionsConfigs: {},
      userRoleAssignments: [],
      loginAllowlist: [],
      auditLogs: [],
    };
  }

  const deptMerge = mergeByKey(state.departments, bundle.departments, (d) => d.deptId);
  const userMerge = mergeByKey(state.users, bundle.users, (u) => u.userId);
  const permissionsConfigs = { ...(state.permissionsConfigs || {}) };
  let permissionsSeeded = false;
  if (!permissionsConfigs[bundle.domainId]) {
    permissionsConfigs[bundle.domainId] = bundle.permissionsConfig;
    permissionsSeeded = true;
  }

  const roleAssignMerge = appendMissingByKey(
    state.userRoleAssignments,
    bundle.userRoleAssignments,
    (r) => `${r.domainId}\u0000${r.userId}\u0000${r.roleId}`,
  );
  const allowlistMerge = appendMissingByKey(
    state.loginAllowlist,
    bundle.loginAllowlist,
    (a) => `${a.domainId}\u0000${a.entryType}\u0000${a.entryValue}`,
  );

  const nextState = {
    ...state,
    departments: deptMerge.merged,
    users: userMerge.merged,
    permissionsConfigs,
    userRoleAssignments: roleAssignMerge.merged,
    loginAllowlist: allowlistMerge.merged,
  };

  if (!dryRun) {
    const parentDir = path.dirname(safeStatePath);
    if (path.basename(parentDir) === '_platform') {
      try {
        chmodSync(parentDir, 0o700);
      } catch {
        // Ignore chmod errors on non-POSIX filesystems.
      }
    }
    writeFileAtomic(safeStatePath, `${JSON.stringify(nextState, null, 2)}\n`, 0o600);
  }

  return {
    driver: 'file',
    statePath: safeStatePath,
    existedBefore: exists,
    departments: { inserted: deptMerge.inserted, updated: deptMerge.updated },
    users: { inserted: userMerge.inserted, updated: userMerge.updated },
    permissionsPolicySeeded: permissionsSeeded,
    userRoleAssignmentsInserted: roleAssignMerge.inserted,
    loginAllowlistInserted: allowlistMerge.inserted,
  };
}

export async function seedPostgresControlPlane({
  executor,
  pgUrl,
  bundle,
  dryRun = false,
  allowRemoteSeed = false,
}) {
  const redactedUrl = pgUrl ? redactPgUrl(pgUrl) : null;
  if (pgUrl) {
    const loopback = isLoopbackPgUrl(pgUrl);
    if (!loopback && !allowRemoteSeed) {
      throw new Error(
        'Refusing to seed synthetic local-dev fixtures into a non-loopback PostgreSQL host ' +
          '(pass --allow-remote-seed if intentional).',
      );
    }
  }

  if (dryRun) {
    return {
      driver: 'postgres',
      targetUrl: redactedUrl,
      dryRun: true,
      departments: bundle.departments.length,
      users: bundle.users.length,
      domainId: bundle.domainId,
      dataVersion: bundle.dataVersion,
    };
  }

  if (!executor || typeof executor.withTransaction !== 'function') {
    throw new Error('seedPostgresControlPlane requires a PgPoolLike executor with withTransaction()');
  }

  return executor.withTransaction(async (tx) => {
    for (const dept of bundle.departments) {
      await tx.query(
        `INSERT INTO auth.org_department (
          dept_id, external_provider, external_id, dept_name,
          parent_dept_id, ancestor_ids, is_deleted, unresolved_parent,
          last_event_ts, last_event_id, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
        ON CONFLICT (dept_id) DO UPDATE SET
          external_provider = EXCLUDED.external_provider,
          external_id = EXCLUDED.external_id,
          dept_name = EXCLUDED.dept_name,
          parent_dept_id = EXCLUDED.parent_dept_id,
          ancestor_ids = EXCLUDED.ancestor_ids,
          is_deleted = EXCLUDED.is_deleted,
          unresolved_parent = EXCLUDED.unresolved_parent,
          updated_at = now();`,
        [
          dept.deptId,
          dept.externalProvider,
          dept.externalId ?? null,
          dept.name,
          dept.parentDeptId,
          dept.ancestorDeptIds,
          dept.isDeleted,
          dept.unresolvedParent,
          dept.lastEventTs,
          dept.lastEventId,
        ],
      );
    }

    for (const user of bundle.users) {
      await tx.query(
        `INSERT INTO auth.org_user (
          user_id, external_provider, external_subject_id, display_name,
          primary_dept_id, dept_ids, ancestor_dept_ids, status, roles,
          attributes, perm_version, is_synthetic, last_event_ts, last_event_id, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, now())
        ON CONFLICT (user_id) DO UPDATE SET
          display_name = EXCLUDED.display_name,
          primary_dept_id = EXCLUDED.primary_dept_id,
          dept_ids = EXCLUDED.dept_ids,
          ancestor_dept_ids = EXCLUDED.ancestor_dept_ids,
          status = EXCLUDED.status,
          roles = EXCLUDED.roles,
          attributes = EXCLUDED.attributes,
          is_synthetic = EXCLUDED.is_synthetic,
          updated_at = now();`,
        [
          user.userId,
          user.externalProvider,
          user.externalSubjectId,
          user.displayName,
          user.primaryDeptId,
          user.deptIds,
          user.ancestorDeptIds,
          user.status,
          user.roles,
          JSON.stringify(user.attributes || {}),
          user.permVersion,
          user.isSynthetic,
          user.lastEventTs,
          user.lastEventId,
        ],
      );
    }

    const slimConfig = {
      ...bundle.permissionsConfig,
      userRoleAssignments: {},
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: [],
        allowedEmails: [],
        allowedDeptIds: [],
      },
    };
    await tx.query(
      `INSERT INTO control.permissions_policy_config (domain_id, config_json, updated_by, updated_at)
       VALUES ($1, $2::jsonb, $3, now())
       ON CONFLICT (domain_id) DO NOTHING;`,
      [bundle.domainId, JSON.stringify(slimConfig), 'seed-local-dev'],
    );

    for (const row of bundle.userRoleAssignments) {
      await tx.query(
        `INSERT INTO control.user_role_assignments (domain_id, user_id, role_id, order_index, assigned_by, assigned_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (domain_id, user_id, role_id) DO NOTHING;`,
        [row.domainId, row.userId, row.roleId, row.orderIndex, row.assignedBy],
      );
    }

    for (const entry of bundle.loginAllowlist) {
      await tx.query(
        `INSERT INTO control.login_allowlist (domain_id, entry_type, entry_value, created_by, created_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (domain_id, entry_type, entry_value) DO NOTHING;`,
        [entry.domainId, entry.entryType, entry.entryValue, entry.createdBy],
      );
    }

    await tx.query(
      `INSERT INTO control.data_release_pointer (
        domain_id, active_version, previous_version, manifest_path, switched_by, switched_at
      )
      VALUES ($1, $2, NULL, $3, $4, now())
      ON CONFLICT (domain_id) DO NOTHING;`,
      [bundle.domainId, bundle.dataVersion, bundle.pointer.manifestPath, 'seed-local-dev'],
    );

    return {
      driver: 'postgres',
      targetUrl: redactedUrl,
      dryRun: false,
      departments: bundle.departments.length,
      users: bundle.users.length,
      domainId: bundle.domainId,
      dataVersion: bundle.dataVersion,
    };
  });
}

export function seedLocalLakehouse({ lakeRoot, bundle, dryRun = false }) {
  const resolvedRoot = path.resolve(lakeRoot);
  if (!dryRun) {
    if (existsSync(resolvedRoot)) {
      assertNotSymlinkIfExists(resolvedRoot, 'lake root');
    } else {
      mkdirSync(resolvedRoot, { recursive: true });
    }
  } else if (existsSync(resolvedRoot)) {
    assertNotSymlinkIfExists(resolvedRoot, 'lake root');
  }

  const writtenKeys = [];

  for (const file of bundle.lakeFiles) {
    const segments = file.key.split('/');
    const { targetPath } = resolveContainedTargetPath(
      resolvedRoot,
      segments,
      `lakehouse object ${file.key}`,
      !dryRun,
    );
    if (!dryRun) {
      writeFileAtomic(targetPath, file.body, 0o644);
    }
    writtenKeys.push({
      key: file.key,
      byteSize: file.byteSize,
      sha256: file.sha256,
    });
  }

  return {
    storage: 'local',
    lakeRoot: resolvedRoot,
    files: writtenKeys,
  };
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

export function signAwsV4Put({
  url,
  bodySha256,
  contentType,
  accessKeyId,
  secretAccessKey,
  region,
  nowMs = Date.now(),
}) {
  const parsed = new URL(url);
  const dt = new Date(nowMs);
  const pad2 = (n) => String(n).padStart(2, '0');
  const dateStamp = `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}`;
  const amzDate = `${dateStamp}T${pad2(dt.getUTCHours())}${pad2(dt.getUTCMinutes())}${pad2(dt.getUTCSeconds())}Z`;

  const canonicalUri = parsed.pathname
    .split('/')
    .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
    .join('/');

  const headers = {
    'content-type': contentType,
    host: parsed.host,
    'x-amz-content-sha256': bodySha256,
    'x-amz-date': amzDate,
  };
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((k) => `${k}:${headers[k]}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    bodySha256,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export async function seedS3Lakehouse({
  s3Endpoint,
  s3Bucket,
  s3Region = DEFAULT_S3_REGION,
  s3AccessKeyId,
  s3SecretAccessKey,
  bundle,
  dryRun = false,
  fetchImpl = globalThis.fetch,
}) {
  const endpoint = s3Endpoint.replace(/\/+$/, '');
  const loopback = isLoopbackHttpUrl(endpoint);
  if (!s3AccessKeyId || !s3SecretAccessKey) {
    throw new Error(
      'S3 lakehouse seeding requires OBJECT_STORAGE_ACCESS_KEY_ID and OBJECT_STORAGE_SECRET_ACCESS_KEY ' +
        '(or a loopback SeaweedFS endpoint using local dev defaults).',
    );
  }
  if (!loopback && endpoint.startsWith('http://')) {
    throw new Error('Refusing insecure http:// S3 endpoint for non-loopback host');
  }

  const uploaded = [];
  for (const file of bundle.lakeFiles) {
    const objectUrl = `${endpoint}/${encodeRfc3986(s3Bucket)}/${file.key
      .split('/')
      .map(encodeRfc3986)
      .join('/')}`;
    if (!dryRun) {
      if (typeof fetchImpl !== 'function') {
        throw new Error('fetch implementation is required for S3 seeding');
      }
      const headers = signAwsV4Put({
        url: objectUrl,
        bodySha256: file.sha256,
        contentType: 'application/json; charset=utf-8',
        accessKeyId: s3AccessKeyId,
        secretAccessKey: s3SecretAccessKey,
        region: s3Region,
      });
      const res = await fetchImpl(objectUrl, {
        method: 'PUT',
        headers,
        body: file.body,
      });
      if (!res || (res.status < 200 || res.status >= 300)) {
        const status = res ? res.status : 'NO_RESPONSE';
        throw new Error(`S3 PUT failed for ${file.key} (HTTP ${status})`);
      }
    }
    uploaded.push({
      key: file.key,
      byteSize: file.byteSize,
      sha256: file.sha256,
    });
  }

  return {
    storage: 's3',
    endpoint,
    bucket: s3Bucket,
    files: uploaded,
  };
}

export async function runLocalSeed(options) {
  const bundle = buildLocalSeedBundle({
    domainId: options.domainId,
    dataVersion: options.dataVersion,
    storage: options.storage,
    s3Bucket: options.s3Bucket,
    timestamp: options.timestamp,
  });

  const controlPlane =
    options.driver === 'postgres'
      ? await seedPostgresControlPlane({
          executor: options.pgExecutor,
          pgUrl: options.pgUrl,
          bundle,
          dryRun: options.dryRun,
          allowRemoteSeed: options.allowRemoteSeed,
        })
      : seedFileControlPlane({
          statePath: options.statePath,
          lakeRoot: options.lakeRoot,
          bundle,
          dryRun: options.dryRun,
        });

  const lakehouse =
    options.storage === 's3'
      ? await seedS3Lakehouse({
          s3Endpoint: options.s3Endpoint,
          s3Bucket: options.s3Bucket,
          s3Region: options.s3Region,
          s3AccessKeyId: options.s3AccessKeyId,
          s3SecretAccessKey: options.s3SecretAccessKey,
          bundle,
          dryRun: options.dryRun,
          fetchImpl: options.fetchImpl,
        })
      : seedLocalLakehouse({
          lakeRoot: options.lakeRoot,
          bundle,
          dryRun: options.dryRun,
        });

  return {
    ok: true,
    dryRun: Boolean(options.dryRun),
    domainId: bundle.domainId,
    dataVersion: bundle.dataVersion,
    controlPlane,
    lakehouse,
  };
}

async function main() {
  const rawArgv = process.argv.slice(2);
  const wantsJson = rawArgv.includes('--json');
  let pgExecutor = null;
  try {
    const args = parseSeedArgs(rawArgv, process.env);
    if (args.help) {
      console.log(
        'Usage: node scripts/seed-local-dev.mjs [--driver file|postgres] [--storage local|s3] [--domain <id>] [--lake-root <dir>] [--state-path <file>] [--allow-remote-seed] [--dry-run] [--json]',
      );
      process.exit(0);
    }

    if (args.driver === 'postgres' && !args.dryRun) {
      pgExecutor = createNodePgExecutor(args.pgUrl);
    }

    const report = await runLocalSeed({
      ...args,
      pgExecutor,
    });

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.dryRun) {
      console.log(
        `[seed-local-dev] DRY-RUN: domain=${report.domainId} version=${report.dataVersion} controlPlane=${report.controlPlane.driver} storage=${report.lakehouse.storage} (${report.lakehouse.files.length} lakehouse files).`,
      );
    } else {
      console.log(
        `[seed-local-dev] PASS: seeded domain=${report.domainId} version=${report.dataVersion} via controlPlane=${report.controlPlane.driver} + storage=${report.lakehouse.storage} (${report.lakehouse.files.length} lakehouse files).`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      console.error(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`[seed-local-dev] ERROR: ${message}`);
    }
    process.exitCode = 1;
  } finally {
    if (pgExecutor && typeof pgExecutor.close === 'function') {
      await pgExecutor.close().catch(() => {});
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  await main();
}
