import { createHash } from 'node:crypto';
import type { CompiledDuckDbWhere } from '@local-bi/contracts';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalizeSetInvariant(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalizeSetInvariant(item));
    const keyed = items.map((item) => ({
      item,
      sortKey: JSON.stringify(item) ?? 'null',
    }));
    keyed.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
    return keyed.map((entry) => entry.item);
  }
  if (!isPlainRecord(value)) {
    return String(value);
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const propVal = value[key];
    if (propVal !== undefined && typeof propVal !== 'function' && typeof propVal !== 'symbol') {
      out[key] = canonicalizeSetInvariant(propVal);
    }
  }
  return out;
}

function canonicalizeOrdered(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeOrdered(item));
  }
  if (!isPlainRecord(value)) {
    return String(value);
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const propVal = value[key];
    if (propVal !== undefined && typeof propVal !== 'function' && typeof propVal !== 'symbol') {
      out[key] = canonicalizeOrdered(propVal);
    }
  }
  return out;
}

export function computeCanonicalPermHash(input: unknown): string {
  const canonical = JSON.stringify(canonicalizeSetInvariant(input)) ?? 'null';
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

// CompiledDuckDbWhere params are positional ($1..$k) so array order must be preserved.
export function computeCompiledWhereHash(compiled: CompiledDuckDbWhere): string {
  const canonical = JSON.stringify(
    canonicalizeOrdered({
      allowed: compiled.allowed,
      sql: compiled.sql,
      params: compiled.params,
    }),
  );
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}
