import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DomainTripleMigration {
  readonly filename: string;
  readonly sql: string;
}

const DEFAULT_DOMAIN_MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../db/domain-migrations',
);

export function loadDomainTripleMigrations(
  migrationsDir: string = DEFAULT_DOMAIN_MIGRATIONS_DIR,
): readonly DomainTripleMigration[] {
  if (!existsSync(migrationsDir)) {
    return [];
  }
  return readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((filename) => ({
      filename,
      sql: readFileSync(join(migrationsDir, filename), 'utf-8'),
    }));
}
