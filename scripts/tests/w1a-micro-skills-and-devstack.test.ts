import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FileControlPlaneStore,
  FileReleasePointerStore,
  signSigV4Request,
  verifySliceBytesAgainstManifest,
} from '../../packages/platform-core/src/index.ts';
import { scanRepositoryCleanliness } from '../audit-base-cleanliness.mjs';
import {
  isLoopbackPgUrl,
  loadAllMigrations,
  MigrationChecksumError,
  parseMigrateArgs,
  provisionLocalDevRoles,
  redactPgUrl,
  RoleProvisionSafetyError,
  runLocalMigrations,
} from '../dev-db-migrate.mjs';
import {
  buildLocalSeedBundle,
  parseSeedArgs,
  runLocalSeed,
  signAwsV4Put,
} from '../seed-local-dev.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const EXPECTED_MICRO_SKILLS = [
  'add-a-domain',
  'add-a-data-table',
  'add-a-provider',
  'add-a-permission-rule',
  'add-a-ui-primitive',
  'add-an-api-route',
  'add-a-migration',
  'verify-base-parity',
] as const;

const REQUIRED_SECTIONS = [
  '## When to Use',
  '## Files to Touch',
  '## Exact Steps',
  '## Verification Gate',
] as const;

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function parseSkillFrontmatter(content: string): {
  readonly name: string | null;
  readonly description: string | null;
  readonly body: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) {
    return { name: null, description: null, body: content };
  }
  const fm = match[1] ?? '';
  const body = match[2] ?? '';
  const nameMatch = fm.match(/^name:\s*(.+)$/m);
  const descMatch = fm.match(/^description:\s*(.+)$/m);
  return {
    name: nameMatch ? nameMatch[1].trim() : null,
    description: descMatch ? descMatch[1].trim() : null,
    body,
  };
}

describe('W1a: 8 concise 4-section micro-skills', () => {
  test('all 8 micro-skills exist with valid frontmatter, 4-section contract, and ~40-line budget', () => {
    for (const skillName of EXPECTED_MICRO_SKILLS) {
      const skillPath = path.join(REPO_ROOT, '.agents', 'skills', skillName, 'SKILL.md');
      expect(existsSync(skillPath)).toBe(true);

      const content = readFileSync(skillPath, 'utf8');
      const lines = content.trimEnd().split(/\r?\n/);
      expect(lines.length).toBeGreaterThanOrEqual(25);
      expect(lines.length).toBeLessThanOrEqual(48);

      const { name, description, body } = parseSkillFrontmatter(content);
      expect(name).toBe(skillName);
      expect(description).toBeTruthy();
      expect((description ?? '').length).toBeGreaterThan(20);

      const h2Headings = body
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('## '));
      expect(h2Headings).toEqual([...REQUIRED_SECTIONS]);

      // Verification Gate must include an executable bash fence.
      const gateSection = body.split('## Verification Gate')[1] ?? '';
      expect(gateSection).toContain('```bash');
    }
  });

  test('all W1a artifacts pass base cleanliness audit with zero forbidden tokens', () => {
    const repoReport = scanRepositoryCleanliness(REPO_ROOT);
    expect(repoReport.ok).toBe(true);
    expect(repoReport.hitCount).toBe(0);
  });
});

describe('W1a: local Docker dev stack (docker-compose.yml & infra/local-dev)', () => {
  test('docker-compose.yml parses cleanly and defines PG16 + SeaweedFS S3 with healthchecks and loopback defaults', () => {
    const composePath = path.join(REPO_ROOT, 'docker-compose.yml');
    expect(existsSync(composePath)).toBe(true);
    const rawYaml = readFileSync(composePath, 'utf8');

    // Parse YAML cleanly using Bun's built-in YAML parser.
    const parsed = Bun.YAML.parse(rawYaml) as {
      services?: Record<string, Record<string, unknown>>;
      volumes?: Record<string, unknown>;
    };

    expect(parsed.services).toBeDefined();
    const postgres = parsed.services?.postgres;
    const seaweedfs = parsed.services?.seaweedfs;
    const seaweedInit = parsed.services?.['seaweedfs-init'];

    expect(postgres).toBeDefined();
    expect(String(postgres?.image)).toContain('postgres:16');
    expect(postgres?.healthcheck).toBeDefined();
    expect(JSON.stringify(postgres?.ports)).toContain('127.0.0.1');
    expect(JSON.stringify(postgres?.ports)).toContain('5432');

    expect(seaweedfs).toBeDefined();
    expect(String(seaweedfs?.image)).toContain('seaweedfs');
    expect(seaweedfs?.healthcheck).toBeDefined();
    expect(JSON.stringify(seaweedfs?.ports)).toContain('127.0.0.1');
    expect(JSON.stringify(seaweedfs?.ports)).toContain('8333');
    expect(JSON.stringify(seaweedfs?.volumes)).toContain('./infra/local-dev/seaweedfs-s3.json');

    expect(seaweedInit).toBeDefined();
    expect(seaweedInit?.restart).toBe('no');
    expect(JSON.stringify(seaweedInit?.depends_on)).toContain('service_healthy');

    expect(parsed.volumes?.app_base_pg_data).toBeDefined();
    expect(parsed.volumes?.app_base_seaweed_data).toBeDefined();
  });

  test('infra/local-dev assets exist and seaweedfs-s3.json is valid JSON', () => {
    const s3CfgPath = path.join(REPO_ROOT, 'infra', 'local-dev', 'seaweedfs-s3.json');
    const initScriptPath = path.join(REPO_ROOT, 'infra', 'local-dev', 'init-seaweedfs-bucket.sh');

    expect(existsSync(s3CfgPath)).toBe(true);
    expect(existsSync(initScriptPath)).toBe(true);

    const cfg = JSON.parse(readFileSync(s3CfgPath, 'utf8')) as {
      identities?: Array<{
        name?: string;
        credentials?: Array<{ accessKey?: string; secretKey?: string }>;
        actions?: string[];
      }>;
    };
    expect(Array.isArray(cfg.identities)).toBe(true);
    expect(cfg.identities?.[0]?.credentials?.[0]?.accessKey).toBe('local-dev-access-key');
    expect(cfg.identities?.[0]?.credentials?.[0]?.secretKey).toBe('local-dev-secret-key');
    expect(cfg.identities?.[0]?.actions).toContain('Admin');

    const mode = statSync(initScriptPath).mode;
    expect(mode & 0o111).toBeGreaterThan(0);

    // Bucket name validation must reject leading/trailing dots, IPv4 literals, and >63-char names.
    for (const badBucket of ['.foo', 'foo.', 'ab', '192.168.1.1', 'a'.repeat(64)]) {
      const res = spawnSync('/bin/sh', [initScriptPath], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', DEV_S3_BUCKET: badBucket },
        encoding: 'utf8',
      });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('invalid bucket name');
    }
  });

  test('root package.json registers dev:stack:*, dev:db:migrate, and dev:seed convenience scripts', () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['dev:stack:up']).toBe('docker compose up -d');
    expect(pkg.scripts['dev:stack:down']).toBe('docker compose down');
    expect(pkg.scripts['dev:stack:logs']).toBe('docker compose logs -f');
    expect(pkg.scripts['dev:stack:status']).toBe('docker compose ps');
    expect(pkg.scripts['dev:db:migrate']).toBe('node scripts/dev-db-migrate.mjs');
    expect(pkg.scripts['dev:seed']).toBe('node scripts/seed-local-dev.mjs');
  });
});

describe('W1a: scripts/dev-db-migrate.mjs (zero-Docker unit tests)', () => {
  function createMockPgExecutor() {
    const applied = new Map<string, string>();
    const executedSql: string[] = [];
    const roleConfigs: string[] = [];
    const existingRoles = new Set<string>(['app_control_rw', 'app_domain_rw']);

    const tx = {
      async query(sql: string, params?: readonly unknown[]) {
        executedSql.push(sql);
        const trimmed = sql.trim();
        if (trimmed.startsWith('SELECT version, checksum FROM control.schema_migrations')) {
          const rows = Array.from(applied.entries())
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([version, checksum]) => ({ version, checksum }));
          return { rows, rowCount: rows.length };
        }
        if (trimmed.startsWith('INSERT INTO control.schema_migrations')) {
          const version = String(params?.[0] ?? '');
          const checksum = String(params?.[1] ?? '');
          if (!applied.has(version)) {
            applied.set(version, checksum);
          }
          return { rows: [], rowCount: 1 };
        }
        if (trimmed.startsWith('SELECT 1 AS ok FROM pg_roles')) {
          const roleName = String(params?.[0] ?? '');
          return existingRoles.has(roleName)
            ? { rows: [{ ok: 1 }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (trimmed.startsWith("SELECT set_config('app.dev_role_pw'")) {
          roleConfigs.push(String(params?.[0] ?? ''));
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    return {
      applied,
      executedSql,
      roleConfigs,
      executor: {
        async query(sql: string, params?: readonly unknown[]) {
          return tx.query(sql, params);
        },
        async withTransaction<T>(fn: (t: typeof tx) => Promise<T>): Promise<T> {
          return fn(tx);
        },
      },
    };
  }

  test('loads all control + domain migrations in deterministic order with SHA-256 checksums', () => {
    const migrations = loadAllMigrations(REPO_ROOT);
    const control = migrations.filter((m) => m.scope === 'control');
    const domain = migrations.filter((m) => m.scope === 'domain');

    expect(control.length).toBeGreaterThanOrEqual(12);
    expect(domain.length).toBeGreaterThanOrEqual(2);
    expect(control[0]?.version).toBe('0001_extensions_and_schemas');
    expect(domain[0]?.version).toBe('domain:0001_domain_triples');

    for (const mig of migrations) {
      expect(mig.checksum).toMatch(/^[0-9a-f]{64}$/);
      const expectedHash = createHash('sha256').update(mig.sql, 'utf8').digest('hex');
      expect(mig.checksum).toBe(expectedHash);
    }
  });

  test('applies migrations idempotently, provisions roles safely, and fails closed on checksum drift', async () => {
    const mock = createMockPgExecutor();
    const pgUrl = 'postgres://app_admin:local_dev_only_pg_admin@127.0.0.1:5432/app_base';

    const first = await runLocalMigrations({
      repoRoot: REPO_ROOT,
      executor: mock.executor,
      pgUrl,
    });
    expect(first.ok).toBe(true);
    expect(first.applied.length).toBe(first.total);
    expect(first.skipped).toEqual([]);
    expect(first.provisionedRoles).toEqual(['app_control_rw', 'app_domain_rw']);
    expect(first.targetUrl).toBe('postgres://***:***@127.0.0.1:5432/app_base');

    // Never interpolate raw passwords directly into ALTER ROLE SQL text.
    const alterSqls = mock.executedSql.filter((s) => s.includes('ALTER ROLE'));
    expect(alterSqls.length).toBe(2);
    for (const sql of alterSqls) {
      expect(sql).not.toContain('local_dev_only_control_rw');
      expect(sql).not.toContain('local_dev_only_domain_rw');
    }

    // Second run is strictly idempotent.
    const second = await runLocalMigrations({
      repoRoot: REPO_ROOT,
      executor: mock.executor,
      pgUrl,
    });
    expect(second.applied).toEqual([]);
    expect(second.skipped.length).toBe(second.total);

    // Tampering with recorded checksum fails closed.
    mock.applied.set('0001_extensions_and_schemas', '0'.repeat(64));
    await expect(
      runLocalMigrations({
        repoRoot: REPO_ROOT,
        executor: mock.executor,
        pgUrl,
      }),
    ).rejects.toBeInstanceOf(MigrationChecksumError);
  });

  test('refuses local role provisioning against non-loopback hosts, query overrides, and invalid passwords; redacts query secrets', async () => {
    const remoteUrl = 'postgres://admin:secret@db.example.internal:5432/app_base';
    expect(isLoopbackPgUrl(remoteUrl)).toBe(false);
    expect(redactPgUrl(remoteUrl)).toBe('postgres://***:***@db.example.internal:5432/app_base');

    // Query-param secrets must be redacted.
    const querySecretUrl =
      'postgres://app_admin@127.0.0.1:5432/app_base?password=supersecret&sslmode=disable';
    const redactedQuery = redactPgUrl(querySecretUrl);
    expect(redactedQuery).not.toContain('supersecret');
    expect(redactedQuery).toContain('sslmode=disable');

    // Query-param host/port/password overrides must be rejected fail-closed so pg-connection-string cannot bypass loopback guard.
    for (const bypassUrl of [
      'postgres://u:p@127.0.0.1:5432/app_base?host=db.example.internal',
      'postgres://u:p@127.0.0.1:5432/app_base?hostaddr=10.0.0.5',
      'postgres://u:p@127.0.0.1:5432/app_base?password=leak',
    ]) {
      expect(() => isLoopbackPgUrl(bypassUrl)).toThrow(RoleProvisionSafetyError);
    }

    await expect(
      runLocalMigrations({
        repoRoot: REPO_ROOT,
        pgUrl: remoteUrl,
        dryRun: true,
      }),
    ).rejects.toBeInstanceOf(RoleProvisionSafetyError);

    const safeDryRun = await runLocalMigrations({
      repoRoot: REPO_ROOT,
      pgUrl: remoteUrl,
      dryRun: true,
      skipRoleProvision: true,
    });
    expect(safeDryRun.ok).toBe(true);
    expect(safeDryRun.plannedRoleProvision).toEqual([]);

    const explicitRemote = await runLocalMigrations({
      repoRoot: REPO_ROOT,
      pgUrl: remoteUrl,
      dryRun: true,
      allowRemoteRoleProvision: true,
    });
    expect(explicitRemote.ok).toBe(true);
    expect(explicitRemote.plannedRoleProvision).toEqual(['app_control_rw', 'app_domain_rw']);

    // Newline/NUL characters in role passwords must fail closed.
    const mock = createMockPgExecutor();
    await expect(
      provisionLocalDevRoles(mock.executor, {
        pgUrl: 'postgres://app_admin:pw@127.0.0.1:5432/app_base',
        controlRolePassword: 'bad\npassword',
      }),
    ).rejects.toBeInstanceOf(RoleProvisionSafetyError);
  });

  test('loadAllMigrations rejects symlinked SQL files fail-closed', () => {
    const tmpRepo = createTempDir('w1a-mig-symlink-');
    const migDir = path.join(tmpRepo, 'db', 'migrations');
    mkdirSync(migDir, { recursive: true });
    const targetSql = path.join(tmpRepo, 'outside.sql');
    writeFileSync(targetSql, 'SELECT 1;\n', 'utf8');
    symlinkSync(targetSql, path.join(migDir, '0001_linked.sql'));
    expect(() => loadAllMigrations(tmpRepo)).toThrow(/symlink migration file/i);
  });

  test('CLI --dry-run --json exits 0 without Docker under isolated env', () => {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'dev-db-migrate.mjs'), '--dry-run', '--json'],
      {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      },
    );
    const parsed = JSON.parse(out) as { ok: boolean; dryRun: boolean; total: number; targetUrl: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.total).toBeGreaterThanOrEqual(14);
    expect(parsed.targetUrl).not.toContain('local_dev_only_pg_admin');
  });

  test('parseMigrateArgs respects env overrides', () => {
    const args = parseMigrateArgs(['--dry-run'], {
      CONTROL_PLANE_ADMIN_PG_URL: 'postgres://u:p@localhost:5439/test_db',
    });
    expect(args.dryRun).toBe(true);
    expect(args.pgUrl).toBe('postgres://u:p@localhost:5439/test_db');
  });
});

describe('W1a: scripts/seed-local-dev.mjs (zero-Docker file+local and mocked postgres+s3)', () => {
  test('seeds local JSON control-plane + filesystem lakehouse compatible with FileControlPlaneStore and FileReleasePointerStore', async () => {
    const tmpDir = createTempDir('w1a-seed-local-');
    const lakeRoot = path.join(tmpDir, '.local-lake');
    const statePath = path.join(lakeRoot, '_platform', 'control-plane-state.json');

    const first = await runLocalSeed({
      driver: 'file',
      storage: 'local',
      domainId: 'template-demo',
      dataVersion: 'seed-v1',
      lakeRoot,
      statePath,
      dryRun: false,
    });
    expect(first.ok).toBe(true);
    expect(first.controlPlane.driver).toBe('file');
    expect(first.lakehouse.storage).toBe('local');
    expect(first.lakehouse.files.length).toBe(4);
    expect(existsSync(statePath)).toBe(true);

    // Seeded file state must load cleanly through the real FileControlPlaneStore validator.
    const store = new FileControlPlaneStore({ filePath: statePath });
    const depts = await store.listDepartments();
    const users = await store.listUsers();
    const perms = await store.getPermissionsConfig('template-demo');
    expect(depts.length).toBe(4);
    expect(users.length).toBe(3);
    expect(users.every((u) => u.isSynthetic)).toBe(true);
    expect(perms?.schemaVersion).toBe(3);

    // Seeded lakehouse pointer & manifest must verify through FileReleasePointerStore.
    const pointerStore = new FileReleasePointerStore(lakeRoot);
    const pointer = pointerStore.readPointer('template-demo');
    const manifest = pointerStore.readActiveManifest('template-demo');
    expect(pointer?.activeVersion).toBe('seed-v1');
    expect(manifest?.artifacts.length).toBe(2);

    for (const artifact of manifest?.artifacts ?? []) {
      const artifactBytes = readFileSync(
        path.join(lakeRoot, 'template-demo', 'lake', 'v=seed-v1', artifact.path),
      );
      expect(() =>
        verifySliceBytesAgainstManifest({
          domainId: 'template-demo',
          dataVersion: 'seed-v1',
          manifest,
          artifactRelPath: artifact.path,
          bytes: artifactBytes,
        }),
      ).not.toThrow();
    }

    // Re-running seed is idempotent and does not duplicate rows or clobber custom permissions.
    const second = await runLocalSeed({
      driver: 'file',
      storage: 'local',
      domainId: 'template-demo',
      dataVersion: 'seed-v1',
      lakeRoot,
      statePath,
      dryRun: false,
    });
    expect(second.controlPlane.existedBefore).toBe(true);
    expect(second.controlPlane.permissionsPolicySeeded).toBe(false);
    expect(second.controlPlane.userRoleAssignmentsInserted).toBe(0);
    expect(second.controlPlane.loginAllowlistInserted).toBe(0);
  });

  test('seeds mocked postgres + SeaweedFS S3 with AWS SigV4 PUT requests and fails closed on remote http:// S3', async () => {
    const queries: Array<{ sql: string; params?: readonly unknown[] }> = [];
    const mockPgExecutor = {
      async withTransaction<T>(
        fn: (tx: {
          query(sql: string, params?: readonly unknown[]): Promise<{ rows: unknown[]; rowCount: number }>;
        }) => Promise<T>,
      ): Promise<T> {
        return fn({
          async query(sql: string, params?: readonly unknown[]) {
            queries.push({ sql, params });
            return { rows: [], rowCount: 1 };
          },
        });
      },
    };

    const puts: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockFetch = async (
      url: string,
      init: { method: string; headers: Record<string, string>; body: string },
    ) => {
      puts.push({ url, headers: init.headers, body: init.body });
      return { status: 200 };
    };

    const result = await runLocalSeed({
      driver: 'postgres',
      storage: 's3',
      domainId: 'template-demo',
      dataVersion: 'seed-v1',
      pgUrl: 'postgres://app_control_rw:local_dev_only_control_rw@127.0.0.1:5432/app_base',
      pgExecutor: mockPgExecutor,
      s3Endpoint: 'http://127.0.0.1:8333',
      s3Bucket: 'app-base-local',
      s3Region: 'us-east-1',
      s3AccessKeyId: 'local-dev-access-key',
      s3SecretAccessKey: 'local-dev-secret-key',
      fetchImpl: mockFetch,
      dryRun: false,
    });

    expect(result.ok).toBe(true);
    expect(result.controlPlane.driver).toBe('postgres');
    expect(result.controlPlane.targetUrl).toBe('postgres://***:***@127.0.0.1:5432/app_base');
    expect(result.lakehouse.storage).toBe('s3');

    // 4 depts + 3 users + 1 policy + 1 role assignment + 3 allowlist + 1 pointer = 13 idempotent queries
    expect(queries.length).toBe(13);
    expect(queries.every((q) => q.sql.includes('ON CONFLICT'))).toBe(true);

    // 4 SigV4 signed PUT requests to path-style SeaweedFS S3 URLs
    expect(puts.length).toBe(4);
    for (const put of puts) {
      expect(put.url.startsWith('http://127.0.0.1:8333/app-base-local/template-demo/')).toBe(true);
      expect(put.headers.authorization).toContain('AWS4-HMAC-SHA256');
      expect(put.headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    }

    // Exact AWS SigV4 signature parity against platform-core signSigV4Request.
    const fixedNowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
    const testUrl =
      'http://127.0.0.1:8333/app-base-local/template-demo/lake/v%3Dseed-v1/release-manifest.json';
    const bodyHash = createHash('sha256').update('{"ok":true}\n', 'utf8').digest('hex');
    const seedSigned = signAwsV4Put({
      url: testUrl,
      bodySha256: bodyHash,
      contentType: 'application/json; charset=utf-8',
      accessKeyId: 'local-dev-access-key',
      secretAccessKey: 'local-dev-secret-key',
      region: 'us-east-1',
      nowMs: fixedNowMs,
    });
    const platformSigned = signSigV4Request({
      method: 'PUT',
      canonicalUri: '/app-base-local/template-demo/lake/v%3Dseed-v1/release-manifest.json',
      headers: {
        host: '127.0.0.1:8333',
        'content-type': 'application/json; charset=utf-8',
      },
      payloadSha256: bodyHash,
      accessKeyId: 'local-dev-access-key',
      secretAccessKey: 'local-dev-secret-key',
      region: 'us-east-1',
      service: 's3',
      protocol: 'aws4',
      nowMs: fixedNowMs,
    });
    expect(seedSigned.authorization).toBe(platformSigned.headers.authorization);

    // Fail closed on non-loopback Postgres seeding unless allowRemoteSeed=true
    await expect(
      runLocalSeed({
        driver: 'postgres',
        storage: 'local',
        domainId: 'template-demo',
        dataVersion: 'seed-v1',
        lakeRoot: createTempDir('w1a-remote-pg-lake-'),
        pgUrl: 'postgres://app_control_rw:secret@db.example.internal:5432/app_base',
        dryRun: true,
      }),
    ).rejects.toThrow(/non-loopback PostgreSQL host/i);

    // Fail closed on non-loopback insecure http:// S3 endpoint
    await expect(
      runLocalSeed({
        driver: 'file',
        storage: 's3',
        domainId: 'template-demo',
        dataVersion: 'seed-v1',
        lakeRoot: createTempDir('w1a-remote-s3-'),
        statePath: path.join(createTempDir('w1a-remote-state-'), 'state.json'),
        s3Endpoint: 'http://s3.example.internal:8333',
        s3Bucket: 'app-base-local',
        s3Region: 'us-east-1',
        s3AccessKeyId: 'k',
        s3SecretAccessKey: 's',
        fetchImpl: mockFetch,
        dryRun: true,
      }),
    ).rejects.toThrow(/insecure http:\/\//i);
  });

  test('blocks intermediate-symlink path escapes in both lakehouse and control-plane state writes', async () => {
    const tmpDir = createTempDir('w1a-symlink-escape-');
    const outsideDir = path.join(tmpDir, 'outside');
    const lakeRoot = path.join(tmpDir, 'lake');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(lakeRoot, { recursive: true });

    // Pre-existing symlink for intermediate domain directory must fail before writing any files outside.
    symlinkSync(outsideDir, path.join(lakeRoot, 'template-demo'));
    await expect(
      runLocalSeed({
        driver: 'file',
        storage: 'local',
        domainId: 'template-demo',
        dataVersion: 'seed-v1',
        lakeRoot,
        statePath: path.join(lakeRoot, '_platform', 'control-plane-state.json'),
        dryRun: false,
      }),
    ).rejects.toThrow(/Refusing symlink segment/i);
    expect(existsSync(path.join(outsideDir, 'lake'))).toBe(false);

    // Pre-existing symlink for _platform parent directory must also be rejected.
    const lakeRoot2 = path.join(tmpDir, 'lake2');
    mkdirSync(lakeRoot2, { recursive: true });
    symlinkSync(outsideDir, path.join(lakeRoot2, '_platform'));
    await expect(
      runLocalSeed({
        driver: 'file',
        storage: 'local',
        domainId: 'template-demo',
        dataVersion: 'seed-v1',
        lakeRoot: lakeRoot2,
        statePath: path.join(lakeRoot2, '_platform', 'control-plane-state.json'),
        dryRun: false,
      }),
    ).rejects.toThrow(/Refusing symlink segment/i);
    expect(existsSync(path.join(outsideDir, 'control-plane-state.json'))).toBe(false);

    // Standalone --state-path outside lakeRoot with an intermediate symlink to an existing subdirectory must also fail closed.
    const outsideSub = path.join(outsideDir, 'sub');
    mkdirSync(outsideSub, { recursive: true });
    const standaloneBase = path.join(tmpDir, 'standalone');
    mkdirSync(standaloneBase, { recursive: true });
    symlinkSync(outsideDir, path.join(standaloneBase, 'link'));
    await expect(
      runLocalSeed({
        driver: 'file',
        storage: 'local',
        domainId: 'template-demo',
        dataVersion: 'seed-v1',
        lakeRoot: createTempDir('w1a-standalone-lake-'),
        statePath: path.join(standaloneBase, 'link', 'sub', 'state.json'),
        dryRun: false,
      }),
    ).rejects.toThrow(/Refusing symlink segment/i);
    expect(existsSync(path.join(outsideSub, 'state.json'))).toBe(false);

    // In-root path whose first segment starts with '..' (e.g. '..data') must still use lakeRoot containment.
    const lakeRoot3 = path.join(tmpDir, 'lake3');
    mkdirSync(lakeRoot3, { recursive: true });
    symlinkSync(outsideDir, path.join(lakeRoot3, '..data'));
    await expect(
      runLocalSeed({
        driver: 'file',
        storage: 'local',
        domainId: 'template-demo',
        dataVersion: 'seed-v1',
        lakeRoot: lakeRoot3,
        statePath: path.join(lakeRoot3, '..data', 'sub', 'state.json'),
        dryRun: false,
      }),
    ).rejects.toThrow(/Refusing symlink segment/i);
    expect(existsSync(path.join(outsideSub, 'state.json'))).toBe(false);
  });

  test('CLI --driver file --dry-run --json exits 0 with zero side effects under isolated env', () => {
    const tmpDir = createTempDir('w1a-seed-cli-');
    const lakeRoot = path.join(tmpDir, 'dry-lake');
    const out = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts', 'seed-local-dev.mjs'),
        '--driver',
        'file',
        '--storage',
        'local',
        '--lake-root',
        lakeRoot,
        '--dry-run',
        '--json',
      ],
      {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      },
    );
    const parsed = JSON.parse(out) as { ok: boolean; dryRun: boolean; domainId: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.domainId).toBe('template-demo');
    expect(existsSync(lakeRoot)).toBe(false);

    const parsedArgs = parseSeedArgs(['--driver', 'postgres', '--storage', 's3'], {});
    expect(parsedArgs.driver).toBe('postgres');
    expect(parsedArgs.storage).toBe('s3');
    expect(parsedArgs.s3AccessKeyId).toBe('local-dev-access-key');

    const bundle = buildLocalSeedBundle({ domainId: 'template-demo' });
    expect(bundle.manifest.isSynthetic).toBe(true);
  });
});
