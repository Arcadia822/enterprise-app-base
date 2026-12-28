import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Loader2,
  Lock,
  Pencil,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_FALLBACK_ROLE_ID,
  PLATFORM_ADMIN_ROLE_ID,
  type AdminPermissionsConfigResponse,
  type AdminPermissionsRoleMutationResponse,
  type AdminPermissionsRuleMutationResponse,
  type AdminPermissionsUpdateResponse,
  type AuthSessionView,
  type AuthUserIdentity,
  type DirectoryUserItem,
  type DomainPermissionsCatalog,
  type EffectivePermissionsResponse,
  type Locale,
  type LoginAllowlistConfig,
  type OrgDirectoryDepartmentRecord,
  type OrgDirectoryResponse,
  type OrgDirectorySnapshot,
  type OrgDirectoryUserRecord,
  type OrgUserAttributes,
  type PermissionRoleDefinition,
  type PermissionRuleV2,
  type PermissionRuleV2Input,
  type ProtectedAdminSummary,
  type SimulatedEffectivePermissions,
  type UserRoleAssignmentsMap,
} from '@local-bi/contracts';
import { Badge } from '@local-bi/ui-kit/arc/badge/badge.tsx';
import { Button } from '@local-bi/ui-kit/arc/button/button.tsx';
import { EmptyState } from '@local-bi/ui-kit/arc/empty-state/empty-state.tsx';
import { IconButton } from '@local-bi/ui-kit/arc/icon-button';
import { ScrollArea } from '@local-bi/ui-kit/arc/scroll-area';
import { Switch } from '@local-bi/ui-kit/arc/switch/switch.tsx';
import { useToastStack } from '@local-bi/ui-kit/arc/toast-stack/toast-stack.tsx';
import {
  useAppShellHeader,
  useOptionalAppShell,
  type AppShellHeaderConfig,
} from '../AppShellContext.tsx';
import { AuthorizedMembersTable } from '../components/permissions/AuthorizedMembersTable.tsx';
import {
  buildAuthorizedFlatTableModel,
  buildBatchRoleAssignmentsPayload,
  removeDirectMembersFromAllowlist,
  type AuthorizedDeptChipItem,
  type AuthorizedFlatMemberRow,
} from '../components/permissions/authorized-members-table-utils.ts';
import type { SimulatorMember } from '../components/permissions/EffectivePermissionsSimulator.tsx';
import { PermissionsConfirmDialog } from '../components/permissions/PermissionsConfirmDialog.tsx';
import {
  PermissionsI18nProvider,
  getDefaultPermissionsPageCopy,
  type PermissionsPageCopy,
} from '../components/permissions/permissions-i18n.tsx';
import { RoleEditorModal } from '../components/permissions/RoleEditorModal.tsx';
import { RolesManagementPanel } from '../components/permissions/RolesManagementPanel.tsx';
import {
  buildSuperAdminMatcher,
  isSuperAdminMember,
  removeDeptFromAllowlist,
} from '../components/permissions/org-tree-utils.ts';
import {
  buildUnifiedPermissionMembers,
  countMembersPerRole,
  expandLookupKeys,
  isSuperAdminRoleDefinition,
  type UnifiedPermissionMember,
} from '../components/permissions/policy-rules-utils.ts';
import {
  formatScopeBadgeItems,
  summarizeRulePermissions,
} from '../components/permissions/rule-studio-utils.ts';
import { optimizeFeishuAvatarUrl } from '../components/workbench/AvatarUrl.ts';
import { maskSensitiveEmail, maskSensitiveName } from '../privacy.ts';
import {
  AppQueryProvider,
  QueryHttpError,
  fetchPlatformJson,
  normalizeAbortError,
  platformQueryKeys,
  resolvePlatformUrl,
  usePlatformMutation,
  usePlatformQuery,
  type ShellQueryRuntime,
} from '../query/index.ts';
import { useShellQueryContext } from '../query/app-query-provider.tsx';
import styles from './PermissionsPage.module.css';

const RuleStudioEditor = lazy(() =>
  import('../components/permissions/RuleStudioEditor.tsx').then((m) => ({
    default: m.RuleStudioEditor,
  })),
);
const EffectivePermissionsSimulator = lazy(() =>
  import('../components/permissions/EffectivePermissionsSimulator.tsx').then((m) => ({
    default: m.EffectivePermissionsSimulator,
  })),
);
const LoginAuthOrgModal = lazy(() =>
  import('../components/permissions/LoginAuthOrgModal.tsx').then((m) => ({
    default: m.LoginAuthOrgModal,
  })),
);

export type PermissionsTabId = 'allowlist' | 'roles' | 'rules' | 'preview';

export interface AppPermissionsPageProps {
  readonly domainId?: string;
  readonly activeTab?: PermissionsTabId;
  readonly defaultTab?: PermissionsTabId;
  readonly onActiveTabChange?: (tab: PermissionsTabId) => void;
  readonly showBuiltInTabs?: boolean;
  readonly locale?: Locale;
  readonly privacyMask?: boolean;
  readonly maskName?: (name: string) => string;
  readonly maskEmail?: (email: string) => string;
  readonly copy?: PermissionsPageCopy;
  readonly pageLabelFallbacks?: Readonly<Record<string, string>>;
  readonly dataSourceLabelFallbacks?: Readonly<Record<string, string>>;
  readonly apiBaseUrl?: string;
  readonly fetchProtected?: typeof fetch;
  readonly authUser?: AuthUserIdentity | null;
  readonly authSession?: AuthSessionView | null;
  readonly isGuest?: boolean;
  readonly isAdmin?: boolean;
  readonly effectivePermissions?: EffectivePermissionsResponse | null;
  readonly effectivePolicyRevision?: number;
  readonly directoryUsers?: readonly DirectoryUserItem[];
  readonly onRefreshEffectivePermissions?: () => Promise<unknown> | void;
  readonly onOrgSnapshotLoaded?: (snapshot: OrgDirectorySnapshot | null) => void;
  readonly foldSameLabelParentChild?: boolean;
  readonly sampleRowsByDataSource?: Readonly<
    Record<string, readonly Readonly<Record<string, unknown>>[]>
  >;
  readonly evaluateLocalSimulation?: (
    member: SimulatorMember,
  ) => SimulatedEffectivePermissions | null;
}

type EditingRuleState =
  | { readonly mode: 'create' }
  | { readonly mode: 'edit'; readonly rule: PermissionRuleV2 }
  | null;

interface RoleEditorModalState {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly role: PermissionRoleDefinition | null;
}

interface ConfirmDialogState {
  readonly title: string;
  readonly message: string;
  readonly impact?: string;
  readonly onConfirm: () => Promise<void>;
}

const EMPTY_ORG_DEPTS: readonly OrgDirectoryDepartmentRecord[] = [];
const EMPTY_ORG_USERS: readonly OrgDirectoryUserRecord[] = [];
const EMPTY_DIRECTORY_USERS: readonly DirectoryUserItem[] = [];

export interface PermissionsSwrCacheEntry {
  readonly generation: number;
  readonly userId: string;
  readonly policyRevision: number;
  readonly policyRevisionSeq?: number;
  readonly configEtag: string | null;
  readonly orgEtag: string | null;
  readonly configData: AdminPermissionsConfigResponse;
  readonly orgSnapshot: OrgDirectorySnapshot | null;
  readonly updatedAt: number;
}

let swrCacheGeneration = 0;
let permissionsSwrCacheByFetch = new WeakMap<
  typeof fetch,
  Map<string, PermissionsSwrCacheEntry>
>();
const boundPurgeWindows = new WeakSet<object>();

export function clearPermissionsSwrCache(): void {
  swrCacheGeneration += 1;
  permissionsSwrCacheByFetch = new WeakMap();
}

function ensurePermissionsPurgeListener(): void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return;
  }
  if (!boundPurgeWindows.has(window)) {
    boundPurgeWindows.add(window);
    window.addEventListener('bi:cache-purge', clearPermissionsSwrCache);
  }
}

ensurePermissionsPurgeListener();

function combineAbortSignals(
  first?: AbortSignal | null,
  second?: AbortSignal | null,
): { readonly signal?: AbortSignal; readonly cleanup?: () => void } {
  if (!first && !second) return {};
  if (!first) return { signal: second ?? undefined };
  if (!second || first === second) return { signal: first };
  if (first.aborted) return { signal: first };
  if (second.aborted) return { signal: second };
  const controller = new AbortController();
  const onFirst = () => controller.abort(normalizeAbortError(first.reason, 'Request aborted'));
  const onSecond = () => controller.abort(normalizeAbortError(second.reason, 'Session aborted'));
  first.addEventListener('abort', onFirst, { once: true });
  second.addEventListener('abort', onSecond, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      first.removeEventListener('abort', onFirst);
      second.removeEventListener('abort', onSecond);
    },
  };
}

function clearPermissionsSwrConfigEtag(
  fetchImpl: typeof fetch | undefined,
  key: string,
): void {
  const existing = readPermissionsSwrCache(fetchImpl, key);
  if (!existing || existing.configEtag === null) {
    return;
  }
  writePermissionsSwrCache(fetchImpl, key, {
    ...existing,
    configEtag: null,
  });
}

function buildPermissionsSwrKey(
  userId: string,
  sessionId?: string | null,
  domainId?: string | null,
  apiBaseUrl?: string | null,
): string {
  const uid = userId.trim();
  if (!uid) {
    return '';
  }
  const normDomain = domainId?.trim() || 'default';
  const normBase = apiBaseUrl?.trim().replace(/\/+$/, '') ?? '';
  return `${normDomain}::${normBase}::${uid}::${sessionId ?? 'default'}`;
}

function readPermissionsSwrCache(
  fetchImpl: typeof fetch | undefined,
  key: string,
): PermissionsSwrCacheEntry | null {
  if (!fetchImpl || !key) {
    return null;
  }
  const bucket = permissionsSwrCacheByFetch.get(fetchImpl);
  if (!bucket) {
    return null;
  }
  const entry = bucket.get(key);
  if (!entry || entry.generation !== swrCacheGeneration) {
    return null;
  }
  return entry;
}

function writePermissionsSwrCache(
  fetchImpl: typeof fetch | undefined,
  key: string,
  entry: Omit<PermissionsSwrCacheEntry, 'generation'>,
): void {
  if (!fetchImpl || !key) {
    return;
  }
  ensurePermissionsPurgeListener();
  let bucket = permissionsSwrCacheByFetch.get(fetchImpl);
  if (!bucket) {
    bucket = new Map();
    permissionsSwrCacheByFetch.set(fetchImpl, bucket);
  }
  bucket.set(key, {
    ...entry,
    generation: swrCacheGeneration,
  });
}

function compactSnapshotAvatars(
  snapshot: OrgDirectorySnapshot | null,
): OrgDirectorySnapshot | null {
  if (!snapshot || !Array.isArray(snapshot.users) || snapshot.users.length === 0) {
    return snapshot;
  }
  let mutated = false;
  const nextUsers = snapshot.users.map((user) => {
    const attrs = user.attributes as Record<string, unknown> | undefined;
    const rawAvatar = typeof attrs?.avatarUrl === 'string' ? attrs.avatarUrl : undefined;
    if (!rawAvatar) {
      return user;
    }
    const compact = optimizeFeishuAvatarUrl(rawAvatar, 72);
    if (!compact || compact === rawAvatar) {
      return user;
    }
    mutated = true;
    return {
      ...user,
      attributes: {
        ...attrs,
        avatarUrl: compact,
      },
    };
  });
  return mutated ? { ...snapshot, users: nextUsers } : snapshot;
}

function compactProtectedAdminAvatars(
  admins: readonly ProtectedAdminSummary[],
): readonly ProtectedAdminSummary[] {
  if (!Array.isArray(admins) || admins.length === 0) {
    return admins;
  }
  let mutated = false;
  const next = admins.map((admin) => {
    if (!admin.avatarUrl) {
      return admin;
    }
    const compact = optimizeFeishuAvatarUrl(admin.avatarUrl, 72);
    if (!compact || compact === admin.avatarUrl) {
      return admin;
    }
    mutated = true;
    return { ...admin, avatarUrl: compact };
  });
  return mutated ? next : admins;
}

function PermissionsSubViewFallback({ label }: { readonly label: string }) {
  return (
    <div
      className={styles.loadingWrap}
      role="status"
      aria-live="polite"
      data-testid="permissions-subview-fallback"
    >
      <Loader2 size={18} strokeWidth={1.75} className={styles.spinner} aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

const FALLBACK_BUILTIN_ROLE: PermissionRoleDefinition = {
  id: DEFAULT_FALLBACK_ROLE_ID,
  name: '成员',
  description: '',
  isBuiltin: true,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
};

const FALLBACK_BUILTIN_ADMIN_ROLE: PermissionRoleDefinition = {
  id: PLATFORM_ADMIN_ROLE_ID,
  name: '管理员',
  description: '',
  isBuiltin: true,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
};

function ensureBuiltinRoles(
  rawRoles: readonly PermissionRoleDefinition[] | undefined,
): PermissionRoleDefinition[] {
  const list = rawRoles && rawRoles.length > 0 ? [...rawRoles] : [];
  const hasDefault = list.some((r) => r.id === DEFAULT_FALLBACK_ROLE_ID);
  const hasAdmin = list.some((r) => r.id === PLATFORM_ADMIN_ROLE_ID);
  return [
    ...(hasDefault ? [] : [FALLBACK_BUILTIN_ROLE]),
    ...(hasAdmin ? [] : [FALLBACK_BUILTIN_ADMIN_ROLE]),
    ...list,
  ];
}

const CLOSED_ROLE_EDITOR_MODAL: RoleEditorModalState = {
  open: false,
  mode: 'create',
  role: null,
};

function extractMutationErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof QueryHttpError && error.body && typeof error.body === 'object') {
    const body = error.body as { message?: unknown; error?: unknown };
    if (typeof body.message === 'string' && body.message.trim().length > 0) {
      return body.message;
    }
    if (typeof body.error === 'string' && body.error.trim().length > 0) {
      return body.error;
    }
  }
  return fallback;
}

const PERMISSIONS_FULL_BLEED_HEADER: AppShellHeaderConfig = {
  fullBleed: true,
  priority: 0,
};

export function AppPermissionsPage(props: AppPermissionsPageProps) {
  const { mounted: hasEnclosingAppQueryProvider } = useShellQueryContext();
  const appShell = useOptionalAppShell();
  const usingRuntimeFetchProtected =
    Boolean(appShell?.runtime.fetchProtected) &&
    (!props.fetchProtected || props.fetchProtected === appShell?.runtime.fetchProtected);
  const resolvedFetch =
    props.fetchProtected ?? appShell?.runtime.fetchProtected ?? appShell?.runtime.fetchImpl;
  const resolvedApiBaseUrl = usingRuntimeFetchProtected
    ? undefined
    : (props.apiBaseUrl ?? appShell?.runtime.apiBaseUrl);
  const resolvedDomainId = props.domainId ?? appShell?.plugin.domainId ?? 'default';
  const resolvedAuthUser =
    props.authUser !== undefined ? props.authUser : (appShell?.runtime.user ?? null);

  const fallbackRuntime = useMemo<ShellQueryRuntime>(
    () => ({
      plugin: { domainId: resolvedDomainId },
      user: resolvedAuthUser,
      fetchProtected: usingRuntimeFetchProtected ? resolvedFetch : undefined,
      fetchImpl: usingRuntimeFetchProtected ? undefined : resolvedFetch,
      apiBaseUrl: resolvedApiBaseUrl,
      registerCachePurgeHook: appShell?.runtime.registerCachePurgeHook,
      syncPolicyRevision: appShell?.runtime.syncPolicyRevision,
      getSessionAbortSignal: appShell?.runtime.getSessionAbortSignal,
    }),
    [
      appShell?.runtime.getSessionAbortSignal,
      appShell?.runtime.registerCachePurgeHook,
      appShell?.runtime.syncPolicyRevision,
      resolvedApiBaseUrl,
      resolvedAuthUser,
      resolvedDomainId,
      resolvedFetch,
      usingRuntimeFetchProtected,
    ],
  );

  // Always ensure an enclosing AppQueryProvider exists (a raw QueryClientProvider lacks
  // cache purge hooks, user-switch scrubbing, and bi:policy-revision SWR invalidation).
  if (!hasEnclosingAppQueryProvider) {
    return (
      <AppQueryProvider runtime={fallbackRuntime}>
        <AppPermissionsPageInner {...props} />
      </AppQueryProvider>
    );
  }

  return <AppPermissionsPageInner {...props} />;
}

function AppPermissionsPageInner({
  domainId: domainIdProp,
  activeTab: activeTabProp,
  defaultTab = 'allowlist',
  onActiveTabChange,
  showBuiltInTabs,
  locale: localeProp,
  privacyMask: privacyMaskProp,
  maskName: maskNameProp,
  maskEmail: maskEmailProp,
  copy: copyProp,
  pageLabelFallbacks,
  dataSourceLabelFallbacks,
  apiBaseUrl: apiBaseUrlProp,
  fetchProtected: fetchProtectedProp,
  authUser: authUserProp,
  authSession: authSessionProp,
  isGuest: isGuestProp,
  isAdmin: isAdminProp,
  effectivePermissions: effectivePermissionsProp,
  effectivePolicyRevision = 0,
  directoryUsers = EMPTY_DIRECTORY_USERS,
  onRefreshEffectivePermissions,
  onOrgSnapshotLoaded,
  foldSameLabelParentChild,
  sampleRowsByDataSource,
  evaluateLocalSimulation,
}: AppPermissionsPageProps) {
  const appShell = useOptionalAppShell();
  useAppShellHeader(PERMISSIONS_FULL_BLEED_HEADER);
  const locale: Locale = localeProp ?? appShell?.runtime.locale ?? 'zh';
  const privacyMask = privacyMaskProp ?? Boolean(appShell?.runtime.privacyMask);
  const tp = copyProp ?? getDefaultPermissionsPageCopy(locale);
  const maskName = useCallback(
    (name: string) =>
      maskNameProp ? maskNameProp(name) : privacyMask ? maskSensitiveName(name) : name,
    [maskNameProp, privacyMask],
  );
  const maskEmail = useCallback(
    (email: string) =>
      maskEmailProp ? maskEmailProp(email) : maskSensitiveEmail(email, privacyMask),
    [maskEmailProp, privacyMask],
  );

  const usingRuntimeFetchProtected =
    Boolean(appShell?.runtime.fetchProtected) &&
    (!fetchProtectedProp || fetchProtectedProp === appShell?.runtime.fetchProtected);
  const fetchProtected =
    fetchProtectedProp ?? appShell?.runtime.fetchProtected ?? appShell?.runtime.fetchImpl;
  const apiBaseUrl = usingRuntimeFetchProtected
    ? undefined
    : (apiBaseUrlProp ?? appShell?.runtime.apiBaseUrl);
  const swrDomainId = domainIdProp ?? appShell?.plugin.domainId ?? 'default';
  const swrApiBaseUrl = apiBaseUrlProp ?? appShell?.runtime.apiBaseUrl ?? '';
  const authUser = authUserProp !== undefined ? authUserProp : (appShell?.runtime.user ?? null);
  const authSession =
    authSessionProp !== undefined ? authSessionProp : (appShell?.runtime.session ?? null);
  const isGuest = isGuestProp ?? Boolean(appShell?.runtime.isGuest);

  const [internalTab, setInternalTab] = useState<PermissionsTabId>(defaultTab);
  const permissionsTab: PermissionsTabId = activeTabProp ?? internalTab;
  const shouldRenderBuiltInTabs = showBuiltInTabs ?? activeTabProp === undefined;

  const handleSelectTab = useCallback(
    (next: PermissionsTabId) => {
      if (activeTabProp === undefined) {
        setInternalTab(next);
      }
      onActiveTabChange?.(next);
    },
    [activeTabProp, onActiveTabChange],
  );

  const { toast } = useToastStack();
  const isZh = locale === 'zh';

  const isConfirmedAdmin =
    isAdminProp !== undefined
      ? !isGuest && isAdminProp
      : !isGuest && Boolean(authUser?.roles.includes('platform_admin'));

  const { getPurgeEpoch, getPolicyRevisionSeq } = useShellQueryContext();
  const pageQueryRuntime = useMemo<ShellQueryRuntime>(
    () => ({
      plugin: { domainId: swrDomainId },
      user: authUser,
      fetchProtected: usingRuntimeFetchProtected ? fetchProtected : undefined,
      fetchImpl: usingRuntimeFetchProtected ? undefined : fetchProtected,
      apiBaseUrl,
      registerCachePurgeHook: appShell?.runtime.registerCachePurgeHook,
      syncPolicyRevision: appShell?.runtime.syncPolicyRevision,
      getSessionAbortSignal: appShell?.runtime.getSessionAbortSignal,
    }),
    [
      apiBaseUrl,
      appShell?.runtime.getSessionAbortSignal,
      appShell?.runtime.registerCachePurgeHook,
      appShell?.runtime.syncPolicyRevision,
      authUser,
      fetchProtected,
      swrDomainId,
      usingRuntimeFetchProtected,
    ],
  );

  useEffect(() => {
    const unregister = appShell?.runtime.registerCachePurgeHook?.(() => {
      clearPermissionsSwrCache();
    });
    return () => {
      unregister?.();
    };
  }, [appShell?.runtime]);

  const effectivePermissionsQuery = usePlatformQuery<EffectivePermissionsResponse>({
    queryKey: platformQueryKeys.permissions.effective(swrDomainId, authUser?.userId ?? null),
    path: '/api/permissions/effective',
    runtime: pageQueryRuntime,
    enabled:
      !isConfirmedAdmin &&
      effectivePermissionsProp === undefined &&
      typeof fetchProtected === 'function' &&
      typeof window !== 'undefined',
    retry: false,
  });

  const fetchedEffectivePerms =
    effectivePermissionsQuery.data && Array.isArray(effectivePermissionsQuery.data.allowedPages)
      ? effectivePermissionsQuery.data
      : null;

  const resolvedEffectivePerms =
    effectivePermissionsProp !== undefined ? effectivePermissionsProp : fetchedEffectivePerms;

  const swrUserId = authUser?.userId ?? '';
  const swrCacheKey = buildPermissionsSwrKey(
    swrUserId,
    authSession?.sessionId,
    swrDomainId,
    swrApiBaseUrl,
  );
  const effectivePolicyRevisionRef = useRef<number>(effectivePolicyRevision);
  effectivePolicyRevisionRef.current = effectivePolicyRevision;
  const initialSwrEntry = useMemo(
    () =>
      isConfirmedAdmin && typeof fetchProtected === 'function'
        ? readPermissionsSwrCache(fetchProtected, swrCacheKey)
        : null,
    [fetchProtected, isConfirmedAdmin, swrCacheKey],
  );

  const [loading, setLoading] = useState<boolean>(() => isConfirmedAdmin && !initialSwrEntry);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<DomainPermissionsCatalog | null>(
    () => initialSwrEntry?.configData.catalog ?? null,
  );
  const [orgSnapshot, setOrgSnapshot] = useState<OrgDirectorySnapshot | null>(
    () => initialSwrEntry?.orgSnapshot ?? null,
  );
  const [policyRevision, setPolicyRevision] = useState<number>(
    () => initialSwrEntry?.policyRevision ?? 0,
  );
  const policyRevisionRef = useRef<number>(initialSwrEntry?.policyRevision ?? 0);
  const [protectedAdmins, setProtectedAdmins] = useState<readonly ProtectedAdminSummary[]>(() =>
    initialSwrEntry && Array.isArray(initialSwrEntry.configData.protectedAdmins)
      ? compactProtectedAdminAvatars(initialSwrEntry.configData.protectedAdmins)
      : [],
  );
  const [envAdminSubjectIds, setEnvAdminSubjectIds] = useState<readonly string[]>(() =>
    initialSwrEntry && Array.isArray(initialSwrEntry.configData.envAdminSubjectIds)
      ? initialSwrEntry.configData.envAdminSubjectIds
      : [],
  );
  const [envAdminEmails, setEnvAdminEmails] = useState<readonly string[]>(() =>
    initialSwrEntry && Array.isArray(initialSwrEntry.configData.envAdminEmails)
      ? initialSwrEntry.configData.envAdminEmails
      : [],
  );
  const [currentAdminUserId, setCurrentAdminUserId] = useState<string>(
    () => initialSwrEntry?.configData.currentAdminUserId ?? authUser?.userId ?? '',
  );

  const [allowlistDraft, setAllowlistDraft] = useState<LoginAllowlistConfig>(() =>
    initialSwrEntry?.configData.config.loginAllowlist
      ? { ...initialSwrEntry.configData.config.loginAllowlist, mode: 'allowlist' }
      : {
          mode: 'allowlist',
          allowedUserIds: [],
          allowedEmails: [],
          allowedDeptIds: [],
        },
  );
  const [savingAllowlist, setSavingAllowlist] = useState(false);
  const savingAllowlistRef = useRef(false);
  const [loginAuthModalOpen, setLoginAuthModalOpen] = useState(false);
  const [savingRoleUserId, setSavingRoleUserId] = useState<string | null>(null);
  const [batchSavingRoles, setBatchSavingRoles] = useState(false);
  const savingRolesRef = useRef(false);
  const reconcileAttemptedRef = useRef(false);

  const [roles, setRoles] = useState<readonly PermissionRoleDefinition[]>(() =>
    ensureBuiltinRoles(initialSwrEntry?.configData.config.roles),
  );
  const [userRoleAssignments, setUserRoleAssignments] = useState<UserRoleAssignmentsMap>(
    () => initialSwrEntry?.configData.config.userRoleAssignments ?? {},
  );
  const [roleEditorModal, setRoleEditorModal] = useState<RoleEditorModalState>(
    CLOSED_ROLE_EDITOR_MODAL,
  );
  const [deletingRoleId, setDeletingRoleId] = useState<string | null>(null);
  const deletingRoleRef = useRef(false);

  const [rules, setRules] = useState<readonly PermissionRuleV2[]>(() =>
    Array.isArray(initialSwrEntry?.configData.config.rules)
      ? initialSwrEntry.configData.config.rules
      : [],
  );
  const [editingRuleState, setEditingRuleState] = useState<EditingRuleState>(null);
  const [togglingRuleId, setTogglingRuleId] = useState<string | null>(null);
  const togglingRuleRef = useRef(false);
  const [deletingRuleId, setDeletingRuleId] = useState<string | null>(null);
  const deletingRuleRef = useRef(false);

  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const [confirmingDialog, setConfirmingDialog] = useState(false);
  const confirmingDialogRef = useRef(false);

  const refreshEffectivePermissions = useCallback(async () => {
    await onRefreshEffectivePermissions?.();
  }, [onRefreshEffectivePermissions]);

  useEffect(() => {
    if (permissionsTab !== 'rules') {
      setEditingRuleState(null);
    }
  }, [permissionsTab]);

  const applyConfigSnapshot = useCallback(
    (
      config: AdminPermissionsConfigResponse['config'],
      revisionNum?: number,
      options?: { readonly force?: boolean; readonly preserveEtag?: boolean },
    ) => {
      const nextRevision =
        typeof revisionNum === 'number'
          ? revisionNum
          : typeof config.revision === 'number'
            ? config.revision
            : undefined;
      if (
        !options?.force &&
        nextRevision !== undefined &&
        nextRevision < policyRevisionRef.current
      ) {
        return;
      }
      setAllowlistDraft({ ...config.loginAllowlist, mode: 'allowlist' });
      setRoles(ensureBuiltinRoles(config.roles));
      setUserRoleAssignments(config.userRoleAssignments ?? {});
      setRules(Array.isArray(config.rules) ? config.rules : []);
      if (nextRevision !== undefined) {
        policyRevisionRef.current = nextRevision;
        setPolicyRevision(nextRevision);
      }
      if (!options?.preserveEtag && typeof fetchProtected === 'function') {
        const existing = readPermissionsSwrCache(fetchProtected, swrCacheKey);
        if (existing) {
          const updatedRev = nextRevision ?? existing.policyRevision;
          writePermissionsSwrCache(fetchProtected, swrCacheKey, {
            ...existing,
            policyRevision: updatedRev,
            configEtag: null,
            configData: {
              ...existing.configData,
              policyRevision: updatedRev,
              config,
            },
            updatedAt: Date.now(),
          });
        }
      }
    },
    [fetchProtected, swrCacheKey],
  );

  const orgSnapshotRef = useRef<OrgDirectorySnapshot | null>(orgSnapshot);
  orgSnapshotRef.current = orgSnapshot;
  const catalogRef = useRef<DomainPermissionsCatalog | null>(catalog);
  catalogRef.current = catalog;
  const lastOrgErrorToastAtRef = useRef<number>(0);
  const swrScopeIdentity = `${swrDomainId}::${swrCacheKey}`;
  const prevSwrScopeIdentityRef = useRef<string>(swrScopeIdentity);

  useEffect(() => {
    if (prevSwrScopeIdentityRef.current === swrScopeIdentity) {
      return;
    }
    prevSwrScopeIdentityRef.current = swrScopeIdentity;
    const cachedForScope =
      isConfirmedAdmin && typeof fetchProtected === 'function'
        ? readPermissionsSwrCache(fetchProtected, swrCacheKey)
        : null;
    reconcileAttemptedRef.current = false;
    policyRevisionRef.current = cachedForScope?.policyRevision ?? 0;
    setPolicyRevision(cachedForScope?.policyRevision ?? 0);
    setCatalog(cachedForScope?.configData.catalog ?? null);
    setOrgSnapshot(cachedForScope?.orgSnapshot ?? null);
    setProtectedAdmins(
      cachedForScope && Array.isArray(cachedForScope.configData.protectedAdmins)
        ? compactProtectedAdminAvatars(cachedForScope.configData.protectedAdmins)
        : [],
    );
    setEnvAdminSubjectIds(
      cachedForScope && Array.isArray(cachedForScope.configData.envAdminSubjectIds)
        ? cachedForScope.configData.envAdminSubjectIds
        : [],
    );
    setEnvAdminEmails(
      cachedForScope && Array.isArray(cachedForScope.configData.envAdminEmails)
        ? cachedForScope.configData.envAdminEmails
        : [],
    );
    setCurrentAdminUserId(cachedForScope?.configData.currentAdminUserId ?? authUser?.userId ?? '');
    setAllowlistDraft(
      cachedForScope?.configData.config.loginAllowlist
        ? { ...cachedForScope.configData.config.loginAllowlist, mode: 'allowlist' }
        : { mode: 'allowlist', allowedUserIds: [], allowedEmails: [], allowedDeptIds: [] },
    );
    setRoles(ensureBuiltinRoles(cachedForScope?.configData.config.roles));
    setUserRoleAssignments(cachedForScope?.configData.config.userRoleAssignments ?? {});
    setRules(
      Array.isArray(cachedForScope?.configData.config.rules)
        ? cachedForScope.configData.config.rules
        : [],
    );
    setLoadError(null);
    setLoading(isConfirmedAdmin && !cachedForScope);
  }, [authUser?.userId, fetchProtected, isConfirmedAdmin, swrCacheKey, swrScopeIdentity]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    const onPolicyRevision = () => {
      clearPermissionsSwrConfigEtag(fetchProtected, swrCacheKey);
    };
    window.addEventListener('bi:policy-revision', onPolicyRevision);
    return () => {
      window.removeEventListener('bi:policy-revision', onPolicyRevision);
    };
  }, [fetchProtected, swrCacheKey]);

  const canFetchAdminData =
    isConfirmedAdmin && typeof fetchProtected === 'function' && typeof window !== 'undefined';

  const adminConfigQuery = usePlatformQuery<AdminPermissionsConfigResponse>({
    queryKey: platformQueryKeys.permissions.adminConfig(swrDomainId),
    runtime: pageQueryRuntime,
    enabled: canFetchAdminData,
    staleTime: 0,
    gcTime: swrUserId ? undefined : 0,
    retry: false,
    queryFn: async ({ signal }) => {
      if (typeof fetchProtected !== 'function') {
        throw new Error('fetchProtected is not available');
      }
      const startGeneration = swrCacheGeneration;
      const requestPolicyRevSeq = getPolicyRevisionSeq();
      const cached = readPermissionsSwrCache(fetchProtected, swrCacheKey);
      const canSendConfigEtag =
        Boolean(cached?.configEtag) &&
        cached!.policyRevision >= effectivePolicyRevisionRef.current &&
        (cached!.policyRevisionSeq ?? 0) === requestPolicyRevSeq;
      const sessionSignal = pageQueryRuntime.getSessionAbortSignal?.() ?? null;
      const { signal: combinedSignal, cleanup: cleanupSignal } = combineAbortSignals(
        signal,
        sessionSignal,
      );
      const configUrl = resolvePlatformUrl(
        pageQueryRuntime,
        '/api/admin/permissions/config',
      );
      if (combinedSignal?.aborted) {
        cleanupSignal?.();
        throw normalizeAbortError(
          combinedSignal.reason,
          'Permissions config request aborted',
        );
      }
      let configRes: Response;
      try {
        configRes = await fetchProtected(configUrl, {
          ...(canSendConfigEtag ? { headers: { 'If-None-Match': cached!.configEtag! } } : {}),
          credentials: 'include',
          signal: combinedSignal,
        });
      } catch (err) {
        cleanupSignal?.();
        if (combinedSignal?.aborted) {
          throw normalizeAbortError(
            combinedSignal.reason ?? err,
            'Permissions config request aborted',
          );
        }
        throw err;
      }
      if (combinedSignal?.aborted) {
        cleanupSignal?.();
        throw normalizeAbortError(
          combinedSignal.reason,
          'Permissions config request aborted',
        );
      }
      try {

      const latestCached = readPermissionsSwrCache(fetchProtected, swrCacheKey);
      const currentLiveRev = Math.max(
        policyRevisionRef.current,
        latestCached?.policyRevision ?? 0,
      );

      if (configRes.status === 304 && cached) {
        return cached.policyRevision >= currentLiveRev
          ? cached.configData
          : (latestCached?.configData ?? cached.configData);
      }
      if (!configRes.ok) {
        throw new QueryHttpError({
          status: configRes.status,
          statusText: configRes.statusText,
          url: configUrl,
        });
      }

      const data = (await configRes.json()) as AdminPermissionsConfigResponse;
      if (combinedSignal?.aborted) {
        throw normalizeAbortError(
          combinedSignal.reason,
          'Permissions config request aborted',
        );
      }
      const incomingPolicyRev =
        typeof data.policyRevision === 'number'
          ? data.policyRevision
          : typeof data.config.revision === 'number'
            ? data.config.revision
            : 0;
      if (swrCacheGeneration === startGeneration && incomingPolicyRev >= currentLiveRev) {
        writePermissionsSwrCache(fetchProtected, swrCacheKey, {
          userId: swrUserId,
          policyRevision: incomingPolicyRev,
          policyRevisionSeq: requestPolicyRevSeq,
          configEtag: configRes.headers?.get?.('etag') ?? null,
          orgEtag: latestCached?.orgEtag ?? cached?.orgEtag ?? null,
          configData: data,
          orgSnapshot: latestCached?.orgSnapshot ?? cached?.orgSnapshot ?? orgSnapshotRef.current,
          updatedAt: Date.now(),
        });
      }
      return data;
      } finally {
        cleanupSignal?.();
      }
    },
  });

  const orgDirectoryQuery = usePlatformQuery<OrgDirectorySnapshot | null>({
    queryKey: platformQueryKeys.orgDirectory.snapshot(swrDomainId),
    runtime: pageQueryRuntime,
    enabled: canFetchAdminData,
    staleTime: 0,
    gcTime: swrUserId ? undefined : 0,
    retry: false,
    queryFn: async ({ signal }) => {
      if (typeof fetchProtected !== 'function') {
        return null;
      }
      const startGeneration = swrCacheGeneration;
      const cached = readPermissionsSwrCache(fetchProtected, swrCacheKey);
      const sessionSignal = pageQueryRuntime.getSessionAbortSignal?.() ?? null;
      const { signal: combinedSignal, cleanup: cleanupSignal } = combineAbortSignals(
        signal,
        sessionSignal,
      );
      const orgUrl = resolvePlatformUrl(pageQueryRuntime, '/api/org/directory');
      if (combinedSignal?.aborted) {
        cleanupSignal?.();
        throw normalizeAbortError(
          combinedSignal.reason,
          'Org directory request aborted',
        );
      }
      try {
      let orgRes: Response;
      try {
        orgRes = await fetchProtected(orgUrl, {
          ...(cached?.orgEtag ? { headers: { 'If-None-Match': cached.orgEtag } } : {}),
          credentials: 'include',
          signal: combinedSignal,
        });
      } catch (err) {
        if (combinedSignal?.aborted) {
          throw normalizeAbortError(
            combinedSignal.reason ?? err,
            'Org directory request aborted',
          );
        }
        throw err;
      }
      if (combinedSignal?.aborted) {
        throw normalizeAbortError(
          combinedSignal.reason,
          'Org directory request aborted',
        );
      }
      if (orgRes.status === 304 && cached) {
        return cached.orgSnapshot;
      }
      if (!orgRes.ok) {
        throw new QueryHttpError({
          status: orgRes.status,
          statusText: orgRes.statusText,
          url: orgUrl,
        });
      }

      const orgData = (await orgRes.json()) as OrgDirectoryResponse;
      if (combinedSignal?.aborted) {
        throw normalizeAbortError(
          combinedSignal.reason,
          'Org directory request aborted',
        );
      }
      let nextSnapshot = compactSnapshotAvatars(orgData?.snapshot ?? null);
      let resolvedOrgEtag = orgRes.headers?.get?.('etag') ?? null;

      if (
        nextSnapshot &&
        nextSnapshot.cursor === null &&
        nextSnapshot.departments.length === 0 &&
        nextSnapshot.users.length === 0 &&
        !reconcileAttemptedRef.current
      ) {
        reconcileAttemptedRef.current = true;
        const reconcileRes = await fetchProtected(
          resolvePlatformUrl(pageQueryRuntime, '/api/org/sync/reconcile'),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            credentials: 'include',
            signal: combinedSignal,
          },
        ).catch(() => null);
        if (reconcileRes && reconcileRes.ok && !combinedSignal?.aborted) {
          const refreshedOrgRes = await fetchProtected(orgUrl, {
            credentials: 'include',
            signal: combinedSignal,
          }).catch(() => null);
          if (refreshedOrgRes && refreshedOrgRes.ok && !combinedSignal?.aborted) {
            const refreshedData = (await refreshedOrgRes.json()) as OrgDirectoryResponse;
            nextSnapshot = compactSnapshotAvatars(refreshedData?.snapshot ?? nextSnapshot);
            resolvedOrgEtag = refreshedOrgRes.headers?.get?.('etag') ?? resolvedOrgEtag;
          }
        }
      }

      if (swrCacheGeneration === startGeneration && !combinedSignal?.aborted) {
        const latestCached = readPermissionsSwrCache(fetchProtected, swrCacheKey);
        if (latestCached) {
          writePermissionsSwrCache(fetchProtected, swrCacheKey, {
            ...latestCached,
            orgEtag: resolvedOrgEtag,
            orgSnapshot: nextSnapshot,
            updatedAt: Date.now(),
          });
        }
      }
      return nextSnapshot;
      } finally {
        cleanupSignal?.();
      }
    },
  });

  useEffect(() => {
    if (!canFetchAdminData) {
      setLoading(false);
      return;
    }
    if (adminConfigQuery.data) {
      const data = adminConfigQuery.data;
      const incomingPolicyRev =
        typeof data.policyRevision === 'number'
          ? data.policyRevision
          : typeof data.config.revision === 'number'
            ? data.config.revision
            : 0;
      const hasRenderedCatalog = catalogRef.current !== null;
      if (!hasRenderedCatalog || incomingPolicyRev >= policyRevisionRef.current) {
        setCatalog(data.catalog);
        setProtectedAdmins(
          Array.isArray(data.protectedAdmins)
            ? compactProtectedAdminAvatars(data.protectedAdmins)
            : [],
        );
        setEnvAdminSubjectIds(
          Array.isArray(data.envAdminSubjectIds) ? data.envAdminSubjectIds : [],
        );
        setEnvAdminEmails(Array.isArray(data.envAdminEmails) ? data.envAdminEmails : []);
        setCurrentAdminUserId(data.currentAdminUserId || authUser?.userId || '');
        applyConfigSnapshot(data.config, data.policyRevision, {
          force: !hasRenderedCatalog,
          preserveEtag: true,
        });
      }
      setLoadError(null);
      setLoading(false);
    } else if (adminConfigQuery.isError) {
      if (!catalogRef.current) {
        setLoadError(tp.loadError);
      }
      setLoading(false);
    }
  }, [
    adminConfigQuery.data,
    adminConfigQuery.dataUpdatedAt,
    adminConfigQuery.isError,
    applyConfigSnapshot,
    authUser?.userId,
    canFetchAdminData,
    tp.loadError,
  ]);

  useEffect(() => {
    if (!canFetchAdminData) {
      return;
    }
    if (orgDirectoryQuery.data !== undefined) {
      setOrgSnapshot(orgDirectoryQuery.data);
      onOrgSnapshotLoaded?.(orgDirectoryQuery.data);
    } else if (
      orgDirectoryQuery.isError &&
      orgDirectoryQuery.errorUpdatedAt > lastOrgErrorToastAtRef.current
    ) {
      lastOrgErrorToastAtRef.current = orgDirectoryQuery.errorUpdatedAt;
      if (!orgSnapshotRef.current) {
        setOrgSnapshot(null);
        toast({
          type: 'error',
          title: isZh
            ? '组织目录加载失败，部分成员或部门可能暂不可见'
            : 'Failed to load org directory',
        });
      }
    }
  }, [
    canFetchAdminData,
    isZh,
    onOrgSnapshotLoaded,
    orgDirectoryQuery.data,
    orgDirectoryQuery.dataUpdatedAt,
    orgDirectoryQuery.errorUpdatedAt,
    orgDirectoryQuery.isError,
    toast,
  ]);

  const loadConfig = useCallback(
    async (options?: { readonly forceBlocking?: boolean }) => {
      if (!canFetchAdminData) {
        setLoading(false);
        return;
      }
      if (options?.forceBlocking) {
        clearPermissionsSwrConfigEtag(fetchProtected, swrCacheKey);
        setLoading(true);
        setLoadError(null);
      }
      const [configResult] = await Promise.all([
        adminConfigQuery.refetch(),
        orgDirectoryQuery.refetch(),
      ]);
      if (configResult.isError && !catalogRef.current) {
        setLoadError(tp.loadError);
      }
      setLoading(false);
    },
    [
      adminConfigQuery,
      canFetchAdminData,
      fetchProtected,
      orgDirectoryQuery,
      swrCacheKey,
      tp.loadError,
    ],
  );

  const allowlistMutation = usePlatformMutation<
    AdminPermissionsUpdateResponse,
    Error,
    LoginAllowlistConfig
  >({
    mutationKind: 'permissions.mutateAllowlist',
    domainId: swrDomainId,
    runtime: pageQueryRuntime,
    invalidateKeys: [platformQueryKeys.orgDirectory.snapshot(swrDomainId)],
    mutationFn: async (normalizedPayload) => {
      const startEpoch = getPurgeEpoch();
      const data = await fetchPlatformJson<AdminPermissionsUpdateResponse>(
        pageQueryRuntime,
        '/api/admin/permissions/login-allowlist',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(normalizedPayload),
        },
      );
      if (
        getPurgeEpoch() === startEpoch &&
        !pageQueryRuntime.getSessionAbortSignal?.()?.aborted
      ) {
        applyConfigSnapshot(data.config, data.policyRevision);
      }
      return data;
    },
  });

  const roleMutation = usePlatformMutation<
    AdminPermissionsRoleMutationResponse,
    Error,
    { readonly path: string; readonly method: 'POST' | 'PUT' | 'DELETE'; readonly body?: unknown }
  >({
    mutationKind: 'permissions.mutateRole',
    domainId: swrDomainId,
    runtime: pageQueryRuntime,
    mutationFn: async ({ path, method, body }) => {
      const startEpoch = getPurgeEpoch();
      const data = await fetchPlatformJson<AdminPermissionsRoleMutationResponse>(
        pageQueryRuntime,
        path,
        {
          method,
          ...(body !== undefined
            ? {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              }
            : {}),
        },
      );
      if (
        getPurgeEpoch() === startEpoch &&
        !pageQueryRuntime.getSessionAbortSignal?.()?.aborted
      ) {
        applyConfigSnapshot(data.config, data.policyRevision);
      }
      return data;
    },
  });

  const userRolesMutation = usePlatformMutation<
    AdminPermissionsRoleMutationResponse,
    Error,
    | { readonly userId: string; readonly roleIds: readonly string[] }
    | { readonly assignments: Readonly<Record<string, readonly string[]>> }
  >({
    mutationKind: 'permissions.assignUserRoles',
    domainId: swrDomainId,
    runtime: pageQueryRuntime,
    mutationFn: async (payload) => {
      const startEpoch = getPurgeEpoch();
      const data = await fetchPlatformJson<AdminPermissionsRoleMutationResponse>(
        pageQueryRuntime,
        '/api/admin/permissions/user-roles',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (
        getPurgeEpoch() === startEpoch &&
        !pageQueryRuntime.getSessionAbortSignal?.()?.aborted
      ) {
        applyConfigSnapshot(data.config, data.policyRevision);
      }
      return data;
    },
  });

  const ruleMutation = usePlatformMutation<
    AdminPermissionsRuleMutationResponse,
    Error,
    { readonly path: string; readonly method: 'POST' | 'PUT' | 'DELETE'; readonly body?: unknown }
  >({
    mutationKind: 'permissions.mutateRule',
    domainId: swrDomainId,
    runtime: pageQueryRuntime,
    mutationFn: async ({ path, method, body }) => {
      const startEpoch = getPurgeEpoch();
      const data = await fetchPlatformJson<AdminPermissionsRuleMutationResponse>(
        pageQueryRuntime,
        path,
        {
          method,
          ...(body !== undefined
            ? {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              }
            : {}),
        },
      );
      if (
        getPurgeEpoch() === startEpoch &&
        !pageQueryRuntime.getSessionAbortSignal?.()?.aborted
      ) {
        applyConfigSnapshot(data.config, data.policyRevision);
      }
      return data;
    },
  });

  const superAdminMatcher = useMemo(
    () => buildSuperAdminMatcher(protectedAdmins, envAdminSubjectIds, envAdminEmails),
    [protectedAdmins, envAdminSubjectIds, envAdminEmails],
  );

  const fallbackDirectoryUsers =
    orgSnapshot && orgSnapshot.users.length > 0 ? EMPTY_DIRECTORY_USERS : directoryUsers;

  const unifiedMembers = useMemo(
    () => buildUnifiedPermissionMembers(orgSnapshot, fallbackDirectoryUsers),
    [orgSnapshot, fallbackDirectoryUsers],
  );

  const superAdminKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const tok of superAdminMatcher.subjectTokenSet) {
      set.add(tok);
    }
    for (const member of unifiedMembers) {
      if (!isSuperAdminMember(member, superAdminMatcher)) continue;
      for (const raw of [member.userId, ...member.candidateKeys]) {
        for (const expanded of expandLookupKeys(raw)) {
          set.add(expanded.toLowerCase());
        }
      }
    }
    return set;
  }, [superAdminMatcher, unifiedMembers]);

  const nonSuperAdminUnifiedMembers = useMemo(
    () => unifiedMembers.filter((m) => !isSuperAdminMember(m, superAdminMatcher)),
    [unifiedMembers, superAdminMatcher],
  );

  const nonSuperAdminUserRoleAssignments = useMemo(() => {
    const out: Record<string, readonly string[]> = {};
    for (const [rawUserId, roleIds] of Object.entries(userRoleAssignments)) {
      const expanded = expandLookupKeys(rawUserId);
      const isAdminKey = expanded.some((k) => superAdminKeySet.has(k.toLowerCase()));
      if (!isAdminKey) {
        out[rawUserId] = roleIds;
      }
    }
    return out;
  }, [userRoleAssignments, superAdminKeySet]);

  const visibleRoles = useMemo(
    () =>
      roles.filter(
        (role) =>
          role.id === PLATFORM_ADMIN_ROLE_ID ||
          role.id === DEFAULT_FALLBACK_ROLE_ID ||
          !isSuperAdminRoleDefinition(role),
      ),
    [roles],
  );

  const ruleScopeRoles = useMemo(
    () => visibleRoles.filter((role) => role.id !== PLATFORM_ADMIN_ROLE_ID),
    [visibleRoles],
  );

  const roleMemberCounts = useMemo(
    () =>
      countMembersPerRole(
        nonSuperAdminUserRoleAssignments,
        nonSuperAdminUnifiedMembers,
        visibleRoles,
      ),
    [nonSuperAdminUserRoleAssignments, nonSuperAdminUnifiedMembers, visibleRoles],
  );

  const authorizedFlatTable = useMemo(
    () =>
      buildAuthorizedFlatTableModel(
        orgSnapshot,
        allowlistDraft,
        {
          protectedAdmins,
          envAdminSubjectIds,
          envAdminEmails,
        },
        nonSuperAdminUserRoleAssignments,
      ),
    [
      orgSnapshot,
      allowlistDraft,
      protectedAdmins,
      envAdminSubjectIds,
      envAdminEmails,
      nonSuperAdminUserRoleAssignments,
    ],
  );

  const authorizedNonSuperAdminMembers = useMemo<UnifiedPermissionMember[]>(
    () =>
      authorizedFlatTable.members
        .filter((m) => !m.isSuperAdmin)
        .map((m) => {
          const attrs = (m.rawUser.attributes ?? {}) as OrgUserAttributes;
          const email =
            typeof attrs.email === 'string' && attrs.email.trim()
              ? attrs.email.trim()
              : undefined;
          return {
            userId: m.userId,
            displayName: m.displayName,
            email,
            deptId: m.rawUser.primaryDeptId || m.rawUser.deptIds?.[0],
            deptIds: m.rawUser.deptIds,
            ancestorDeptIds: m.rawUser.ancestorDeptIds,
            deptLabel: m.deptPath,
            avatarUrl: m.avatarUrl,
            jobTitle: m.jobTitle || undefined,
            candidateKeys: m.candidateIds,
          };
        }),
    [authorizedFlatTable.members],
  );

  const persistAllowlist = useCallback(
    async (nextAllowlist: LoginAllowlistConfig, successToast?: string): Promise<boolean> => {
      if (typeof fetchProtected !== 'function' || savingAllowlistRef.current) return false;
      savingAllowlistRef.current = true;
      setSavingAllowlist(true);
      const normalizedPayload: LoginAllowlistConfig = {
        ...nextAllowlist,
        mode: 'allowlist',
      };
      try {
        await allowlistMutation.mutateAsync(normalizedPayload);
        await refreshEffectivePermissions();
        toast({ type: 'success', title: successToast ?? tp.savedToast });
        return true;
      } catch {
        toast({ type: 'error', title: tp.saveFailedToast });
        return false;
      } finally {
        savingAllowlistRef.current = false;
        setSavingAllowlist(false);
      }
    },
    [
      allowlistMutation,
      fetchProtected,
      refreshEffectivePermissions,
      toast,
      tp.saveFailedToast,
      tp.savedToast,
    ],
  );

  const handleRemoveAuthorizedDept = useCallback(
    async (dept: AuthorizedDeptChipItem) => {
      const nextDeptIds = removeDeptFromAllowlist(allowlistDraft.allowedDeptIds, dept.rawDept);
      await persistAllowlist({
        ...allowlistDraft,
        mode: 'allowlist',
        allowedDeptIds: nextDeptIds,
      });
    },
    [allowlistDraft, persistAllowlist],
  );

  const handleRemoveDirectMember = useCallback(
    async (member: AuthorizedFlatMemberRow) => {
      const nextAllowlist = removeDirectMembersFromAllowlist(allowlistDraft, [member]);
      await persistAllowlist(nextAllowlist);
    },
    [allowlistDraft, persistAllowlist],
  );

  const handleBatchRemoveDirectMembers = useCallback(
    async (eligibleMembers: readonly AuthorizedFlatMemberRow[]) => {
      if (eligibleMembers.length === 0) return;
      const nextAllowlist = removeDirectMembersFromAllowlist(allowlistDraft, eligibleMembers);
      await persistAllowlist(nextAllowlist, tp.allowlist.batchRemoveSuccessToast);
    },
    [allowlistDraft, persistAllowlist, tp.allowlist.batchRemoveSuccessToast],
  );

  const handleSubmitRoleEditor = useCallback(
    async (input: {
      readonly name: string;
      readonly description?: string;
    }): Promise<{ readonly ok: boolean; readonly error?: string }> => {
      if (typeof fetchProtected !== 'function') {
        return { ok: false, error: tp.saveFailedToast };
      }
      const isEdit = roleEditorModal.mode === 'edit' && roleEditorModal.role !== null;
      const path = isEdit
        ? `/api/admin/permissions/roles/${encodeURIComponent(roleEditorModal.role!.id)}`
        : '/api/admin/permissions/roles';
      try {
        await roleMutation.mutateAsync({
          path,
          method: isEdit ? 'PUT' : 'POST',
          body: input,
        });
        await refreshEffectivePermissions();
        toast({
          type: 'success',
          title: isEdit ? tp.rolesTab.updateSuccessToast : tp.rolesTab.createSuccessToast,
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: extractMutationErrorMessage(err, tp.saveFailedToast) };
      }
    },
    [
      fetchProtected,
      refreshEffectivePermissions,
      roleEditorModal,
      roleMutation,
      toast,
      tp.rolesTab.createSuccessToast,
      tp.rolesTab.updateSuccessToast,
      tp.saveFailedToast,
    ],
  );

  const handleSaveMemberRoles = useCallback(
    async (
      userId: string,
      roleIds: readonly string[],
    ): Promise<{ readonly ok: boolean; readonly error?: string }> => {
      if (typeof fetchProtected !== 'function' || savingRolesRef.current) {
        return { ok: false, error: tp.allowlist.memberRolesSaveFailedToast };
      }
      savingRolesRef.current = true;
      setSavingRoleUserId(userId);
      try {
        await userRolesMutation.mutateAsync({ userId, roleIds });
        await refreshEffectivePermissions();
        toast({ type: 'success', title: tp.allowlist.memberRolesSavedToast });
        return { ok: true };
      } catch (err) {
        const msg = extractMutationErrorMessage(err, tp.allowlist.memberRolesSaveFailedToast);
        toast({ type: 'error', title: msg });
        return { ok: false, error: msg };
      } finally {
        savingRolesRef.current = false;
        setSavingRoleUserId(null);
      }
    },
    [
      fetchProtected,
      refreshEffectivePermissions,
      toast,
      tp.allowlist.memberRolesSaveFailedToast,
      tp.allowlist.memberRolesSavedToast,
      userRolesMutation,
    ],
  );

  const handleBatchSaveRoles = useCallback(
    async (
      eligibleMembers: readonly AuthorizedFlatMemberRow[],
      roleIds: readonly string[],
    ): Promise<{ readonly ok: boolean; readonly error?: string }> => {
      if (typeof fetchProtected !== 'function' || savingRolesRef.current) {
        return { ok: false, error: tp.allowlist.memberRolesSaveFailedToast };
      }
      const assignments = buildBatchRoleAssignmentsPayload(eligibleMembers, roleIds);
      if (Object.keys(assignments).length === 0) {
        return { ok: false, error: tp.allowlist.memberRolesSaveFailedToast };
      }
      savingRolesRef.current = true;
      setBatchSavingRoles(true);
      try {
        await userRolesMutation.mutateAsync({ assignments });
        await refreshEffectivePermissions();
        toast({ type: 'success', title: tp.allowlist.batchRolesSavedToast });
        return { ok: true };
      } catch (err) {
        const msg = extractMutationErrorMessage(err, tp.allowlist.memberRolesSaveFailedToast);
        toast({ type: 'error', title: msg });
        return { ok: false, error: msg };
      } finally {
        savingRolesRef.current = false;
        setBatchSavingRoles(false);
      }
    },
    [
      fetchProtected,
      refreshEffectivePermissions,
      toast,
      tp.allowlist.batchRolesSavedToast,
      tp.allowlist.memberRolesSaveFailedToast,
      userRolesMutation,
    ],
  );

  const handleDeleteRole = useCallback(
    async (role: PermissionRoleDefinition) => {
      if (
        role.isBuiltin ||
        role.id === DEFAULT_FALLBACK_ROLE_ID ||
        role.id === PLATFORM_ADMIN_ROLE_ID
      ) {
        return;
      }
      if (typeof fetchProtected !== 'function' || deletingRoleRef.current) return;
      deletingRoleRef.current = true;
      setDeletingRoleId(role.id);
      try {
        await roleMutation.mutateAsync({
          path: `/api/admin/permissions/roles/${encodeURIComponent(role.id)}`,
          method: 'DELETE',
        });
        await refreshEffectivePermissions();
        toast({ type: 'success', title: tp.rolesTab.deleteSuccessToast });
      } catch (err) {
        toast({
          type: 'error',
          title: extractMutationErrorMessage(err, tp.rolesTab.deleteFailedToast),
        });
      } finally {
        deletingRoleRef.current = false;
        setDeletingRoleId(null);
      }
    },
    [
      fetchProtected,
      refreshEffectivePermissions,
      roleMutation,
      toast,
      tp.rolesTab.deleteFailedToast,
      tp.rolesTab.deleteSuccessToast,
    ],
  );

  const handleSaveUnifiedRule = useCallback(
    async (
      input: PermissionRuleV2Input,
      ruleId?: string,
    ): Promise<{ readonly ok: boolean; readonly error?: string }> => {
      if (typeof fetchProtected !== 'function') {
        return { ok: false, error: tp.saveFailedToast };
      }
      const isEdit = Boolean(ruleId);
      const path = isEdit
        ? `/api/admin/permissions/rules/${encodeURIComponent(ruleId!)}`
        : '/api/admin/permissions/rules';
      try {
        await ruleMutation.mutateAsync({
          path,
          method: isEdit ? 'PUT' : 'POST',
          body: input,
        });
        await refreshEffectivePermissions();
        toast({
          type: 'success',
          title: isEdit ? tp.rules.updatedToast : tp.rules.createdToast,
        });
        setEditingRuleState(null);
        return { ok: true };
      } catch (err) {
        const msg = extractMutationErrorMessage(err, tp.saveFailedToast);
        toast({ type: 'error', title: msg });
        return { ok: false, error: msg };
      }
    },
    [
      fetchProtected,
      refreshEffectivePermissions,
      ruleMutation,
      toast,
      tp.rules.createdToast,
      tp.rules.updatedToast,
      tp.saveFailedToast,
    ],
  );

  const handleToggleRuleEnabled = useCallback(
    async (rule: PermissionRuleV2, nextEnabled: boolean) => {
      if (typeof fetchProtected !== 'function' || togglingRuleRef.current) return;
      togglingRuleRef.current = true;
      setTogglingRuleId(rule.id);
      const payload: PermissionRuleV2Input = {
        id: rule.id,
        name: rule.name,
        ...(rule.description !== undefined ? { description: rule.description } : {}),
        enabled: nextEnabled,
        scope: rule.scope,
        ...(rule.globalVariants !== undefined ? { globalVariants: rule.globalVariants } : {}),
        pageConfigs: rule.pageConfigs,
        dataSourcePolicies: rule.dataSourcePolicies,
      };
      try {
        await ruleMutation.mutateAsync({
          path: `/api/admin/permissions/rules/${encodeURIComponent(rule.id)}`,
          method: 'PUT',
          body: payload,
        });
        await refreshEffectivePermissions();
        toast({ type: 'success', title: tp.rules.toggledToast });
      } catch (err) {
        toast({
          type: 'error',
          title: extractMutationErrorMessage(err, tp.saveFailedToast),
        });
      } finally {
        togglingRuleRef.current = false;
        setTogglingRuleId(null);
      }
    },
    [
      fetchProtected,
      refreshEffectivePermissions,
      ruleMutation,
      toast,
      tp.rules.toggledToast,
      tp.saveFailedToast,
    ],
  );

  const handleDeleteUnifiedRule = useCallback(
    async (rule: PermissionRuleV2) => {
      if (typeof fetchProtected !== 'function' || deletingRuleRef.current) return;
      deletingRuleRef.current = true;
      setDeletingRuleId(rule.id);
      try {
        await ruleMutation.mutateAsync({
          path: `/api/admin/permissions/rules/${encodeURIComponent(rule.id)}`,
          method: 'DELETE',
        });
        await refreshEffectivePermissions();
        toast({ type: 'success', title: tp.rules.deletedToast });
      } catch (err) {
        toast({
          type: 'error',
          title: extractMutationErrorMessage(err, tp.rules.deleteFailedToast),
        });
      } finally {
        deletingRuleRef.current = false;
        setDeletingRuleId(null);
      }
    },
    [
      fetchProtected,
      refreshEffectivePermissions,
      ruleMutation,
      toast,
      tp.rules.deleteFailedToast,
      tp.rules.deletedToast,
    ],
  );

  const executeConfirmDialog = useCallback(async () => {
    if (!confirmDialog || confirmingDialogRef.current) return;
    confirmingDialogRef.current = true;
    setConfirmingDialog(true);
    try {
      await confirmDialog.onConfirm();
    } finally {
      confirmingDialogRef.current = false;
      setConfirmingDialog(false);
      setConfirmDialog(null);
    }
  }, [confirmDialog]);

  const requestRemoveDirectMember = useCallback(
    (member: AuthorizedFlatMemberRow) => {
      if (member.isSuperAdmin || !member.canRemoveDirect) return;
      const display = maskName(member.displayName);
      setConfirmDialog({
        title: tp.confirmDialog.removeMemberTitle,
        message: isZh
          ? `确定移除成员「${display}」的直接登录授权吗？`
          : `Remove direct login access for "${display}"?`,
        impact: tp.confirmDialog.removeMemberImpact,
        onConfirm: () => handleRemoveDirectMember(member),
      });
    },
    [
      handleRemoveDirectMember,
      isZh,
      maskName,
      tp.confirmDialog.removeMemberImpact,
      tp.confirmDialog.removeMemberTitle,
    ],
  );

  const requestBatchRemoveDirectMembers = useCallback(
    (eligibleMembers: readonly AuthorizedFlatMemberRow[], skippedCount: number) => {
      if (eligibleMembers.length === 0) return;
      const count = eligibleMembers.length;
      const skippedNote =
        skippedCount > 0
          ? isZh
            ? `（已自动跳过 ${skippedCount} 名超管或部门继承成员）`
            : ` (${skippedCount} locked or dept-inherited skipped)`
          : '';
      setConfirmDialog({
        title: tp.confirmDialog.batchRemoveMembersTitle,
        message: isZh
          ? `确定批量移除所选 ${count} 名成员的直接登录授权吗？${skippedNote}`
          : `Remove direct login access for ${count} selected members?${skippedNote}`,
        impact: tp.confirmDialog.batchRemoveMembersImpact,
        onConfirm: () => handleBatchRemoveDirectMembers(eligibleMembers),
      });
    },
    [
      handleBatchRemoveDirectMembers,
      isZh,
      tp.confirmDialog.batchRemoveMembersImpact,
      tp.confirmDialog.batchRemoveMembersTitle,
    ],
  );

  const requestRemoveAuthorizedDept = useCallback(
    (dept: AuthorizedDeptChipItem) => {
      const deptLabel = dept.fullPath || dept.name;
      setConfirmDialog({
        title: tp.confirmDialog.removeDeptTitle,
        message: isZh
          ? `确定移除部门「${deptLabel}」的登录授权吗？`
          : `Remove login access for department "${deptLabel}"?`,
        impact: tp.confirmDialog.removeDeptImpact,
        onConfirm: () => handleRemoveAuthorizedDept(dept),
      });
    },
    [
      handleRemoveAuthorizedDept,
      isZh,
      tp.confirmDialog.removeDeptImpact,
      tp.confirmDialog.removeDeptTitle,
    ],
  );

  const requestDeleteRole = useCallback(
    (role: PermissionRoleDefinition) => {
      if (
        role.isBuiltin ||
        role.id === DEFAULT_FALLBACK_ROLE_ID ||
        role.id === PLATFORM_ADMIN_ROLE_ID
      ) {
        return;
      }
      const memberCount = roleMemberCounts.get(role.id) ?? 0;
      setConfirmDialog({
        title: tp.confirmDialog.deleteRoleTitle,
        message: isZh
          ? `确定删除角色「${role.name}」吗？（当前已分配 ${memberCount} 名成员）`
          : `Delete role "${role.name}"? (${memberCount} assigned members)`,
        impact: tp.confirmDialog.deleteRoleImpact,
        onConfirm: () => handleDeleteRole(role),
      });
    },
    [
      handleDeleteRole,
      isZh,
      roleMemberCounts,
      tp.confirmDialog.deleteRoleImpact,
      tp.confirmDialog.deleteRoleTitle,
    ],
  );

  const requestDeleteUnifiedRule = useCallback(
    (rule: PermissionRuleV2) => {
      setConfirmDialog({
        title: tp.confirmDialog.deleteRuleTitle,
        message: isZh
          ? `确定删除权限规则「${rule.name}」吗？`
          : `Delete permission rule "${rule.name}"?`,
        impact: tp.confirmDialog.deleteRuleImpact,
        onConfirm: () => handleDeleteUnifiedRule(rule),
      });
    },
    [
      handleDeleteUnifiedRule,
      isZh,
      tp.confirmDialog.deleteRuleImpact,
      tp.confirmDialog.deleteRuleTitle,
    ],
  );

  const wrapWithI18n = (children: React.ReactNode) => (
    <PermissionsI18nProvider
      locale={locale}
      privacyMask={privacyMask}
      maskName={maskName}
      maskEmail={maskEmail}
      copy={tp}
      pageLabelFallbacks={pageLabelFallbacks}
    >
      {children}
    </PermissionsI18nProvider>
  );

  if (!isConfirmedAdmin) {
    const navItems = appShell?.plugin.navigation.items ?? [];
    const resolvePageName = (pageId: string): string => {
      if (pageId === '*') {
        return isZh ? '全部业务页面' : 'All workspace pages';
      }
      const navHit = navItems.find((item) => item.id === pageId || item.menuCode === pageId);
      if (navHit) {
        return navHit.label[locale];
      }
      return pageLabelFallbacks?.[pageId] ?? pageId;
    };

    const formatRoleDisplay = (roleId: string): string => {
      if (roleId === PLATFORM_ADMIN_ROLE_ID) return isZh ? '管理员' : 'Administrator';
      if (roleId === 'platform_user') return isZh ? '普通成员' : 'Member';
      if (roleId === DEFAULT_FALLBACK_ROLE_ID) return isZh ? '默认成员' : 'Default Member';
      return roleId;
    };

    const allowedPagesList = resolvedEffectivePerms?.allowedPages ?? [];
    const roleLabels = (authUser?.roles ?? [])
      .filter((r) => r.trim().length > 0)
      .map(formatRoleDisplay);
    const departmentDisplay = authUser?.departmentName ?? authUser?.departmentId ?? '';
    const defaultLanding = resolvedEffectivePerms?.defaultLandingRoute;
    const allowedDataSourceKeys = Object.entries(resolvedEffectivePerms?.dataSources ?? {})
      .filter(([, perm]) => perm?.allowed)
      .map(([key]) => key);
    const labeledDataSources = allowedDataSourceKeys
      .map((dsKey) => dataSourceLabelFallbacks?.[dsKey])
      .filter((label): label is string => Boolean(label));

    return wrapWithI18n(
      <ScrollArea axis="vertical" className={styles.pageScroll}>
        <div
          className={styles.nonAdminWrap}
          data-testid="permissions-non-admin-notice"
          role="region"
          aria-label={isZh ? '权限配置访问说明' : 'Permission Settings Access Notice'}
        >
          <div className={styles.nonAdminCard}>
            <div className={styles.nonAdminHeader}>
              <span className={styles.nonAdminIcon} aria-hidden="true">
                <Lock size={18} strokeWidth={1.75} />
              </span>
              <div className={styles.nonAdminHeadingGroup}>
                <h2 className={styles.nonAdminTitle}>
                  {isZh ? '仅管理员可管理权限配置' : 'Administrator Access Required'}
                </h2>
                <p className={styles.nonAdminDesc}>
                  {isZh
                    ? '您当前为非管理员账号，仅平台管理员可编辑登录授权、角色及数据权限规则。以下为您当前生效的只读权限摘要。'
                    : 'Only administrators can edit login access, roles, and permission rules. Below is a read-only summary of your current active access.'}
                </p>
              </div>
            </div>

            <dl className={styles.nonAdminSummaryList} data-testid="permissions-non-admin-summary">
              {authUser?.displayName ? (
                <div className={styles.nonAdminSummaryRow}>
                  <dt className={styles.nonAdminSummaryLabel}>
                    {isZh ? '当前账号' : 'Account'}
                  </dt>
                  <dd className={styles.nonAdminSummaryValue}>
                    {maskName(authUser.displayName)}
                  </dd>
                </div>
              ) : null}

              {departmentDisplay ? (
                <div className={styles.nonAdminSummaryRow}>
                  <dt className={styles.nonAdminSummaryLabel}>
                    {isZh ? '所属部门' : 'Department'}
                  </dt>
                  <dd className={styles.nonAdminSummaryValue}>{departmentDisplay}</dd>
                </div>
              ) : null}

              {roleLabels.length > 0 ? (
                <div className={styles.nonAdminSummaryRow}>
                  <dt className={styles.nonAdminSummaryLabel}>
                    {isZh ? '当前角色' : 'Active Roles'}
                  </dt>
                  <dd className={styles.nonAdminBadgeRow}>
                    {roleLabels.map((roleId) => (
                      <Badge key={roleId} size="sm" tone="neutral">
                        {roleId}
                      </Badge>
                    ))}
                  </dd>
                </div>
              ) : null}

              {allowedPagesList.length > 0 ? (
                <div className={styles.nonAdminSummaryRow}>
                  <dt className={styles.nonAdminSummaryLabel}>
                    {isZh ? '可访问页面' : 'Accessible Pages'}
                  </dt>
                  <dd className={styles.nonAdminBadgeRow}>
                    {allowedPagesList.map((pageId) => (
                      <Badge key={pageId} size="sm" tone="info">
                        {resolvePageName(pageId)}
                      </Badge>
                    ))}
                  </dd>
                </div>
              ) : null}

              {defaultLanding ? (
                <div className={styles.nonAdminSummaryRow}>
                  <dt className={styles.nonAdminSummaryLabel}>
                    {isZh ? '默认工作台' : 'Default Workbench'}
                  </dt>
                  <dd className={styles.nonAdminSummaryValue}>
                    {resolvePageName(defaultLanding)}
                  </dd>
                </div>
              ) : null}

              {allowedDataSourceKeys.length > 0 ? (
                <div className={styles.nonAdminSummaryRow}>
                  <dt className={styles.nonAdminSummaryLabel}>
                    {isZh ? '数据访问范围' : 'Data Access'}
                  </dt>
                  <dd className={styles.nonAdminBadgeRow}>
                    {labeledDataSources.length > 0 ? (
                      labeledDataSources.map((dsLabel) => (
                        <Badge key={dsLabel} size="sm" tone="success">
                          {dsLabel}
                        </Badge>
                      ))
                    ) : (
                      <Badge size="sm" tone="success">
                        {isZh
                          ? `已授权 ${allowedDataSourceKeys.length} 项业务数据源`
                          : `${allowedDataSourceKeys.length} authorized data source(s)`}
                      </Badge>
                    )}
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>
        </div>
      </ScrollArea>,
    );
  }

  if (loading) {
    return wrapWithI18n(
      <div className={styles.loadingWrap} role="status" aria-live="polite">
        <Loader2 size={18} strokeWidth={1.75} className={styles.spinner} aria-hidden="true" />
        <span>{tp.loading}</span>
      </div>,
    );
  }

  if (loadError || !catalog) {
    return wrapWithI18n(
      <div className={styles.page}>
        <EmptyState
          icon={<ShieldCheck size={22} strokeWidth={1.75} />}
          title={loadError ?? tp.loadError}
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadConfig({ forceBlocking: true })}
            >
              {tp.retry}
            </Button>
          }
        />
      </div>,
    );
  }

  const tabItems: readonly { readonly id: PermissionsTabId; readonly label: string }[] = [
    { id: 'allowlist', label: tp.tabs.allowlist },
    { id: 'roles', label: tp.tabs.roles },
    { id: 'rules', label: tp.tabs.rules },
    { id: 'preview', label: tp.tabs.preview },
  ];

  return wrapWithI18n(
    <div
      className={styles.pageFullBleed}
      data-testid="permissions-page"
      data-active-tab={permissionsTab}
      data-full-bleed="true"
    >
      {shouldRenderBuiltInTabs && (
        <div
          className={styles.builtInTabBar}
          role="tablist"
          aria-label={tp.title}
          data-testid="permissions-builtin-tabs"
        >
          {tabItems.map((tab) => {
            const active = permissionsTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active ? 'true' : undefined}
                data-testid={`permissions-tab-${tab.id}`}
                className={styles.builtInTabBtn}
                onClick={() => handleSelectTab(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      )}

      {permissionsTab === 'allowlist' && (
        <AuthorizedMembersTable
          model={authorizedFlatTable}
          roles={visibleRoles}
          userRoleAssignments={nonSuperAdminUserRoleAssignments}
          currentAdminUserId={currentAdminUserId || authUser?.userId}
          savingAllowlist={savingAllowlist}
          savingRoleUserId={savingRoleUserId}
          batchSavingRoles={batchSavingRoles}
          onOpenAddLoginAuth={() => setLoginAuthModalOpen(true)}
          onRequestRemoveDept={requestRemoveAuthorizedDept}
          onRequestRemoveMember={requestRemoveDirectMember}
          onRequestBatchRemoveMembers={requestBatchRemoveDirectMembers}
          onSaveMemberRoles={handleSaveMemberRoles}
          onBatchSaveRoles={handleBatchSaveRoles}
        />
      )}

      {permissionsTab === 'roles' && (
        <RolesManagementPanel
          roles={visibleRoles}
          userRoleAssignments={nonSuperAdminUserRoleAssignments}
          members={nonSuperAdminUnifiedMembers}
          authorizedMembers={authorizedNonSuperAdminMembers}
          protectedAdmins={protectedAdmins}
          deletingRoleId={deletingRoleId}
          onCreateRole={() =>
            setRoleEditorModal({ open: true, mode: 'create', role: null })
          }
          onEditRole={(role) =>
            setRoleEditorModal({ open: true, mode: 'edit', role })
          }
          onDeleteRole={(role) => requestDeleteRole(role)}
        />
      )}

      {permissionsTab === 'rules' &&
        (editingRuleState !== null ? (
          <ScrollArea axis="vertical" className={styles.pageScroll}>
            <div className={styles.editorFullWidth} data-testid="rule-studio-fullwidth">
              <Suspense fallback={<PermissionsSubViewFallback label={tp.loading} />}>
                <RuleStudioEditor
                  key={
                    editingRuleState.mode === 'edit'
                      ? `edit-${editingRuleState.rule.id}-${editingRuleState.rule.updatedAt}`
                      : 'create-new'
                  }
                  mode={editingRuleState.mode}
                  initialRule={
                    editingRuleState.mode === 'edit' ? editingRuleState.rule : undefined
                  }
                  catalog={catalog}
                  roles={ruleScopeRoles}
                  userRoleAssignments={nonSuperAdminUserRoleAssignments}
                  members={nonSuperAdminUnifiedMembers}
                  allMembers={unifiedMembers}
                  authorizedMembers={authorizedNonSuperAdminMembers}
                  orgSnapshot={orgSnapshot}
                  foldSameLabelParentChild={foldSameLabelParentChild}
                  onCancel={() => setEditingRuleState(null)}
                  onSave={handleSaveUnifiedRule}
                />
              </Suspense>
            </div>
          </ScrollArea>
        ) : (
          <div className={styles.tabPane} data-testid="permissions-rules-pane">
            <div className={styles.topChrome}>
              <div className={styles.toolbarRow} data-testid="permissions-rules-toolbar">
                <div className={styles.headerMeta}>
                  <h3 className={styles.sectionTitle}>{tp.tabs.rules}</h3>
                  <Badge size="sm" tone="neutral" data-testid="rules-count-badge">
                    {isZh ? `${rules.length} 条规则` : `${rules.length} rules`}
                  </Badge>
                </div>

                <Button
                  variant="primary"
                  size="sm"
                  data-testid="rules-new-rule-btn"
                  onClick={() => setEditingRuleState({ mode: 'create' })}
                >
                  <Plus size={15} strokeWidth={2} aria-hidden="true" />
                  <span>{tp.rules.newRuleBtn}</span>
                </Button>
              </div>
            </div>

            <ScrollArea axis="vertical" className={styles.pageScroll}>
              <div
                className={styles.ruleList}
                data-testid="unified-rules-list"
                data-density="compact"
              >
                {rules.length === 0 ? (
                  <div className={styles.emptyRulesWrap} data-testid="unified-rules-empty">
                    <EmptyState
                      icon={<SlidersHorizontal size={20} strokeWidth={1.65} />}
                      title={tp.rules.emptyRulesTitle}
                      description={tp.rules.emptyRulesDesc}
                      action={
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => setEditingRuleState({ mode: 'create' })}
                        >
                          <Plus size={14} strokeWidth={2} aria-hidden="true" />
                          <span>{tp.rules.newRuleBtn}</span>
                        </Button>
                      }
                    />
                  </div>
                ) : (
                  <>
                    <div className={styles.ruleListHeader} data-testid="unified-rules-header">
                      <span>{tp.rules.colName}</span>
                      <span>{tp.rules.colScope}</span>
                      <span>{tp.rules.colSummary}</span>
                      <span aria-hidden="true" />
                    </div>

                    {rules.map((rule) => {
                      const isDeleting = deletingRuleId === rule.id;
                      const isToggling = togglingRuleId === rule.id;
                      const scopeChips = formatScopeBadgeItems(rule.scope, {
                        roles: ruleScopeRoles,
                        members: unifiedMembers,
                        catalog,
                        orgSnapshot,
                        isZh,
                        maskName,
                      });
                      const scopeTitle = scopeChips.map((c) => c.text).join(' ');
                      const summary = summarizeRulePermissions(rule, catalog);

                      const pagesBadgeText = `${summary.grantedPagesCount}/${summary.totalConfigurablePagesCount} ${tp.rules.pagesBadgeUnit}`;
                      const dataSourcesBadgeText =
                        summary.allowedDataSourcesCount > 0
                          ? `${summary.allowedDataSourcesCount}/${summary.totalDataSourcesCount} ${tp.rules.dataSourcesBadgeUnit}`
                          : tp.rules.deniedBadge;

                      return (
                        <div
                          key={rule.id}
                          className={styles.ruleRow}
                          data-disabled={!rule.enabled ? 'true' : undefined}
                          data-testid={`unified-rule-row-${rule.id}`}
                        >
                          <div className={styles.ruleNameCell}>
                            <span className={styles.ruleName} title={rule.name}>
                              {rule.name}
                            </span>
                          </div>

                          <div
                            className={styles.ruleScopeCell}
                            data-testid={`unified-rule-scope-${rule.id}`}
                            title={scopeTitle || undefined}
                          >
                            {scopeChips.length === 0 ? (
                              <span className={styles.emptyScopeNote}>
                                {tp.rules.emptyScopeSummary}
                              </span>
                            ) : (
                              scopeChips.map((chip) => {
                                if (chip.kind === 'combinator') {
                                  return (
                                    <span key={chip.key} className={styles.scopeCombinatorChip}>
                                      {chip.text}
                                    </span>
                                  );
                                }
                                if (chip.kind === 'paren') {
                                  return (
                                    <span key={chip.key} className={styles.scopeParen}>
                                      {chip.text}
                                    </span>
                                  );
                                }
                                return (
                                  <span
                                    key={chip.key}
                                    className={styles.scopeCondChip}
                                    data-negated={chip.operator === 'not_in' ? 'true' : undefined}
                                  >
                                    {chip.text}
                                  </span>
                                );
                              })
                            )}
                          </div>

                          <div
                            className={styles.ruleSummaryCell}
                            data-testid={`unified-rule-summary-${rule.id}`}
                          >
                            <Badge
                              size="sm"
                              tone={summary.grantedPagesCount > 0 ? 'info' : 'neutral'}
                              data-testid={`unified-rule-summary-pages-${rule.id}`}
                            >
                              {pagesBadgeText}
                            </Badge>
                            <Badge
                              size="sm"
                              tone={summary.allowedDataSourcesCount > 0 ? 'success' : 'neutral'}
                              data-testid={`unified-rule-summary-datasources-${rule.id}`}
                            >
                              {dataSourcesBadgeText}
                            </Badge>
                          </div>

                          <div className={styles.ruleActionsCell}>
                            <Switch
                              data-testid={`toggle-rule-enabled-${rule.id}`}
                              aria-label={
                                rule.enabled ? tp.rules.enabledLabel : tp.rules.disabledLabel
                              }
                              checked={rule.enabled}
                              disabled={isToggling || isDeleting}
                              onCheckedChange={(checked) =>
                                void handleToggleRuleEnabled(rule, checked)
                              }
                            />

                            <IconButton
                              variant="ghost"
                              size="sm"
                              data-testid={`edit-rule-btn-${rule.id}`}
                              aria-label={tp.rules.editRuleBtn}
                              title={tp.rules.editRuleBtn}
                              disabled={isDeleting}
                              onClick={() =>
                                setEditingRuleState({ mode: 'edit', rule })
                              }
                            >
                              <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
                            </IconButton>

                            <IconButton
                              variant="danger"
                              size="sm"
                              loading={isDeleting}
                              data-testid={`delete-rule-btn-${rule.id}`}
                              aria-label={isDeleting ? tp.rules.deleting : tp.rules.deleteRuleBtn}
                              title={tp.rules.deleteRuleBtn}
                              disabled={deletingRuleId !== null && !isDeleting}
                              onClick={() => requestDeleteUnifiedRule(rule)}
                            >
                              <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                            </IconButton>
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}
              </div>
            </ScrollArea>
          </div>
        ))}

      {permissionsTab === 'preview' && (
        <div className={styles.previewPane} data-testid="permissions-preview-pane">
          <Suspense fallback={<PermissionsSubViewFallback label={tp.loading} />}>
            <EffectivePermissionsSimulator
              focusSection="all"
              catalog={catalog}
              orgSnapshot={orgSnapshot}
              directoryUsers={fallbackDirectoryUsers}
              loginAllowlist={allowlistDraft}
              protectedAdmins={protectedAdmins}
              envAdminSubjectIds={envAdminSubjectIds}
              envAdminEmails={envAdminEmails}
              userRoleAssignments={nonSuperAdminUserRoleAssignments}
              policyRevision={policyRevision}
              fetchProtected={fetchProtected}
              apiBaseUrl={apiBaseUrl}
              pageLabelFallbacks={pageLabelFallbacks}
              sampleRowsByDataSource={sampleRowsByDataSource}
              evaluateLocalSimulation={evaluateLocalSimulation}
            />
          </Suspense>
        </div>
      )}

      {loginAuthModalOpen && (
        <Suspense fallback={null}>
          <LoginAuthOrgModal
            open={loginAuthModalOpen}
            departments={orgSnapshot?.departments ?? EMPTY_ORG_DEPTS}
            users={orgSnapshot?.users ?? EMPTY_ORG_USERS}
            initialSelectedDeptIds={allowlistDraft.allowedDeptIds}
            initialSelectedUserIds={allowlistDraft.allowedUserIds}
            protectedAdmins={protectedAdmins}
            envAdminSubjectIds={envAdminSubjectIds}
            envAdminEmails={envAdminEmails}
            fetchProtected={fetchProtected}
            apiBaseUrl={apiBaseUrl}
            onClose={() => setLoginAuthModalOpen(false)}
            onConfirm={async ({ deptIds, userIds }) =>
              persistAllowlist({
                ...allowlistDraft,
                mode: 'allowlist',
                allowedDeptIds: deptIds,
                allowedUserIds: userIds,
              })
            }
          />
        </Suspense>
      )}

      <RoleEditorModal
        open={roleEditorModal.open}
        mode={roleEditorModal.mode}
        role={roleEditorModal.role}
        onClose={() => setRoleEditorModal(CLOSED_ROLE_EDITOR_MODAL)}
        onSubmit={handleSubmitRoleEditor}
      />

      <PermissionsConfirmDialog
        open={confirmDialog !== null}
        title={confirmDialog?.title ?? ''}
        message={confirmDialog?.message ?? ''}
        impact={confirmDialog?.impact}
        confirming={confirmingDialog}
        onCancel={() => {
          if (!confirmingDialogRef.current) {
            setConfirmDialog(null);
          }
        }}
        onConfirm={executeConfirmDialog}
      />
    </div>,
  );
}

export { AppPermissionsPage as PermissionsPage };
export default AppPermissionsPage;
