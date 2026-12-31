import type {
  NewPermAuditLogEntry,
  PermAuditChannel,
  PermAuditDecision,
  PermAuditLogRecord,
} from '@local-bi/contracts';
import { PERM_AUDIT_CHANNELS } from './schema/column-types.ts';
import type { AuditLogFilter, ControlPlaneStore } from './store.ts';

export const ALLOWED_PERM_AUDIT_CHANNELS: readonly PermAuditChannel[] = PERM_AUDIT_CHANNELS;

const ALLOWED_PERM_AUDIT_CHANNEL_SET = new Set<string>(PERM_AUDIT_CHANNELS);

export function isValidPermAuditChannel(value: unknown): value is PermAuditChannel {
  return typeof value === 'string' && ALLOWED_PERM_AUDIT_CHANNEL_SET.has(value);
}

export class ControlPlaneAuditLogger {
  private readonly store: ControlPlaneStore;

  constructor(store: ControlPlaneStore) {
    this.store = store;
  }

  async record(entry: NewPermAuditLogEntry): Promise<PermAuditLogRecord> {
    return this.store.appendAuditLog(entry);
  }

  async logEvent(input: {
    readonly actorUserId: string | null;
    readonly targetUserId?: string | null;
    readonly eventAction: string;
    readonly channel: PermAuditChannel;
    readonly resourceKind?: string | null;
    readonly permHash?: string | null;
    readonly decision: PermAuditDecision;
    readonly detail?: Readonly<Record<string, unknown>>;
  }): Promise<PermAuditLogRecord> {
    return this.store.appendAuditLog(input);
  }

  async list(filter?: AuditLogFilter): Promise<readonly PermAuditLogRecord[]> {
    return this.store.listAuditLogs(filter);
  }
}
