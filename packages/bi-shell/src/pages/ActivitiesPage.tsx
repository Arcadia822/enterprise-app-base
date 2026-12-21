import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCheck,
  CheckCircle2,
  Clock,
  Info,
  RefreshCw,
} from 'lucide-react';
import type { Locale } from '@local-bi/contracts';
import { Avatar } from '@local-bi/ui-kit/arc/avatar/avatar.tsx';
import { Badge, type BadgeTone } from '@local-bi/ui-kit/arc/badge/badge.tsx';
import { Button } from '@local-bi/ui-kit/arc/button/button.tsx';
import { EmptyState } from '@local-bi/ui-kit/arc/empty-state/empty-state.tsx';
import { NavTabs, type NavTabItem } from '@local-bi/ui-kit/arc/nav-tabs';
import { InboxListItem, InboxPageLayout } from '../components/workbench/ShellPageLayouts.tsx';
import styles from './ActivitiesPage.module.css';

export type ActivityTone = 'info' | 'warning' | 'danger' | 'success' | 'neutral';

export interface ActivityBadge {
  readonly label: string;
  readonly tone?: ActivityTone;
}

export interface ActivityPropertyItem {
  readonly key: string;
  readonly label: string;
  readonly value: ReactNode;
}

export interface ActivityFeedItem {
  readonly id: string;
  readonly title: string;
  readonly summary?: string;
  readonly description?: string;
  /** ISO timestamp (e.g. '2026-12-21T08:30:00Z') or display time label. */
  readonly timestamp: string;
  /** Optional YYYY-MM-DD date grouping key; derived from ISO `timestamp` when omitted. */
  readonly dateKey?: string;
  readonly read?: boolean;
  readonly tone?: ActivityTone;
  readonly categoryId?: string;
  readonly categoryLabel?: string;
  readonly actorName?: string;
  readonly actorAvatarUrl?: string;
  readonly badges?: readonly ActivityBadge[];
  readonly properties?: readonly ActivityPropertyItem[];
  readonly route?: string;
  readonly href?: string;
  readonly actionLabel?: string;
  readonly icon?: ReactNode;
}

export interface ActivityCategoryFilterOption {
  readonly id: string;
  readonly label: string;
  readonly count?: number;
}

export interface AppActivitiesPageProps {
  readonly locale: Locale;
  readonly items: readonly ActivityFeedItem[];
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly onRetry?: () => void;
  /** Explicit category options; auto-derived from `items` when omitted. */
  readonly categories?: readonly ActivityCategoryFilterOption[];
  /** Controlled active category (`'all'` shows every category). */
  readonly activeCategory?: string;
  readonly onCategoryChange?: (categoryId: string) => void;
  /** Controlled unread-only toggle. */
  readonly unreadOnly?: boolean;
  readonly onUnreadOnlyChange?: (next: boolean) => void;
  /** Controlled selected activity item ID. */
  readonly selectedId?: string | null;
  readonly onSelectItem?: (item: ActivityFeedItem) => void;
  /** Called when an unread item is marked read (on selection or explicit button click). */
  readonly onMarkRead?: (id: string) => void | Promise<void>;
  /** Called when clicking "全部标为已读" / "Mark all read". */
  readonly onMarkAllRead?: () => void | Promise<void>;
  /** Navigation handler for `item.route` or safe relative `item.href`. */
  readonly onNavigate?: (routeOrPath: string, item: ActivityFeedItem) => void;
  /** Optional custom detail renderer for domain-specific previews. */
  readonly renderDetail?: (item: ActivityFeedItem) => ReactNode;
  readonly headerActions?: ReactNode;
  readonly emptyTitle?: string;
  readonly emptyDescription?: string;
  readonly testId?: string;
}

const ISO_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})/;
const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function resolveSafeActivityHref(rawHref: string | undefined): {
  readonly kind: 'relative' | 'external';
  readonly url: string;
} | null {
  if (!rawHref || typeof rawHref !== 'string') return null;
  const trimmed = rawHref.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return { kind: 'relative', url: trimmed };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { kind: 'external', url: parsed.toString() };
    }
  } catch {
    return null;
  }
  return null;
}

function extractDateKey(item: ActivityFeedItem): string {
  if (item.dateKey && ISO_DATE_PREFIX_RE.test(item.dateKey.trim())) {
    return item.dateKey.trim().slice(0, 10);
  }
  const match = ISO_DATE_PREFIX_RE.exec(item.timestamp.trim());
  if (match?.[1]) {
    return match[1];
  }
  const parsed = Date.parse(item.timestamp);
  if (!Number.isNaN(parsed)) {
    const d = new Date(parsed);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  return 'recent';
}

function formatDateGroupHeading(dateKey: string, locale: Locale): string {
  const isZh = locale === 'zh';
  if (!ISO_DATE_PREFIX_RE.test(dateKey)) {
    return isZh ? '最近动态' : 'Recent';
  }
  const year = Number(dateKey.slice(0, 4));
  const month = Number(dateKey.slice(5, 7));
  const day = Number(dateKey.slice(8, 10));
  const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  if (isZh) {
    const wdLabel = WEEKDAYS_ZH[wd] ?? '';
    return wdLabel ? `${month}月${day}日 · ${wdLabel}` : `${month}月${day}日`;
  }
  const monthLabel = MONTHS_EN[month - 1] ?? String(month);
  const wdLabel = WEEKDAYS_EN[wd] ?? '';
  return wdLabel ? `${monthLabel} ${day} · ${wdLabel}` : `${monthLabel} ${day}`;
}

function formatCompactTime(rawTimestamp: string): string {
  const trimmed = rawTimestamp.trim();
  if (!trimmed) return '';
  const timeMatch = /T(\d{2}:\d{2})/.exec(trimmed);
  if (timeMatch?.[1]) {
    return timeMatch[1];
  }
  const dateMatch = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (dateMatch?.[1]) {
    return `${dateMatch[1].slice(5, 7)}/${dateMatch[1].slice(8, 10)}`;
  }
  return trimmed;
}

function formatFullTimestamp(rawTimestamp: string, locale: Locale): string {
  const trimmed = rawTimestamp.trim();
  if (!trimmed) return '—';
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return trimmed;
  }
  try {
    return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(parsed));
  } catch {
    return trimmed;
  }
}

function toBadgeTone(tone?: ActivityTone): BadgeTone {
  if (tone === 'success') return 'success';
  if (tone === 'warning') return 'warning';
  if (tone === 'danger') return 'danger';
  if (tone === 'info') return 'info';
  return 'neutral';
}

function ActivityToneGlyph({ tone }: { readonly tone?: ActivityTone }) {
  switch (tone) {
    case 'danger':
      return <AlertCircle size={13} strokeWidth={1.85} aria-hidden="true" />;
    case 'warning':
      return <AlertTriangle size={13} strokeWidth={1.85} aria-hidden="true" />;
    case 'success':
      return <CheckCircle2 size={13} strokeWidth={1.85} aria-hidden="true" />;
    case 'info':
      return <Info size={13} strokeWidth={1.85} aria-hidden="true" />;
    default:
      return <Activity size={13} strokeWidth={1.85} aria-hidden="true" />;
  }
}

function getToneLabel(tone: ActivityTone | undefined, locale: Locale): string {
  const isZh = locale === 'zh';
  switch (tone) {
    case 'danger':
      return isZh ? '紧急' : 'Critical';
    case 'warning':
      return isZh ? '提醒' : 'Warning';
    case 'success':
      return isZh ? '已完成' : 'Completed';
    case 'info':
      return isZh ? '通知' : 'Update';
    default:
      return isZh ? '动态' : 'Activity';
  }
}

export function AppActivitiesPage({
  locale,
  items,
  loading = false,
  error = null,
  onRetry,
  categories,
  activeCategory: activeCategoryProp,
  onCategoryChange,
  unreadOnly: unreadOnlyProp,
  onUnreadOnlyChange,
  selectedId: selectedIdProp,
  onSelectItem,
  onMarkRead,
  onMarkAllRead,
  onNavigate,
  renderDetail,
  headerActions,
  emptyTitle,
  emptyDescription,
  testId = 'app-activities-page',
}: AppActivitiesPageProps) {
  const isZh = locale === 'zh';

  const [internalCategory, setInternalCategory] = useState<string>('all');
  const [internalUnreadOnly, setInternalUnreadOnly] = useState<boolean>(false);
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(
    () => items[0]?.id ?? null,
  );
  const [localReadIds, setLocalReadIds] = useState<ReadonlySet<string>>(() => new Set());
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const activeCategory = activeCategoryProp ?? internalCategory;
  const unreadOnly = unreadOnlyProp ?? internalUnreadOnly;

  const setActiveCategory = useCallback(
    (next: string) => {
      if (activeCategoryProp === undefined) {
        setInternalCategory(next);
      }
      onCategoryChange?.(next);
    },
    [activeCategoryProp, onCategoryChange],
  );

  const setUnreadOnly = useCallback(
    (next: boolean) => {
      if (unreadOnlyProp === undefined) {
        setInternalUnreadOnly(next);
      }
      onUnreadOnlyChange?.(next);
    },
    [onUnreadOnlyChange, unreadOnlyProp],
  );

  const isItemRead = useCallback(
    (item: ActivityFeedItem): boolean => item.read === true || localReadIds.has(item.id),
    [localReadIds],
  );

  const unreadCount = useMemo(
    () => items.filter((item) => !isItemRead(item)).length,
    [isItemRead, items],
  );

  const resolvedCategories = useMemo<readonly ActivityCategoryFilterOption[]>(() => {
    if (categories && categories.length > 0) {
      return categories;
    }
    const counts = new Map<string, { label: string; count: number }>();
    for (const item of items) {
      const catId = (item.categoryId ?? item.categoryLabel ?? '').trim();
      if (!catId) continue;
      const existing = counts.get(catId);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(catId, {
          label: item.categoryLabel?.trim() || catId,
          count: 1,
        });
      }
    }
    return Array.from(counts.entries()).map(([id, entry]) => ({
      id,
      label: entry.label,
      count: entry.count,
    }));
  }, [categories, items]);

  const categoryTabItems = useMemo<readonly NavTabItem<string>[]>(() => {
    const allTab: NavTabItem<string> = {
      value: 'all',
      label: isZh ? '全部' : 'All',
      count: items.length,
      testId: `${testId}-cat-all`,
    };
    return [
      allTab,
      ...resolvedCategories.map((cat) => ({
        value: cat.id,
        label: cat.label,
        count: cat.count,
        testId: `${testId}-cat-${cat.id}`,
      })),
    ];
  }, [isZh, items.length, resolvedCategories, testId]);

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (unreadOnly && isItemRead(item)) {
        return false;
      }
      if (activeCategory !== 'all') {
        const itemCat = (item.categoryId ?? item.categoryLabel ?? '').trim();
        if (itemCat !== activeCategory) {
          return false;
        }
      }
      return true;
    });
  }, [activeCategory, isItemRead, items, unreadOnly]);

  const groupedItems = useMemo(() => {
    const groups: Array<{ readonly dateKey: string; readonly items: ActivityFeedItem[] }> = [];
    const byKey = new Map<string, ActivityFeedItem[]>();
    for (const item of filteredItems) {
      const key = extractDateKey(item);
      let bucket = byKey.get(key);
      if (!bucket) {
        bucket = [];
        byKey.set(key, bucket);
        groups.push({ dateKey: key, items: bucket });
      }
      bucket.push(item);
    }
    return groups;
  }, [filteredItems]);

  const effectiveSelectedId = selectedIdProp !== undefined ? selectedIdProp : internalSelectedId;
  const selectedItem = useMemo(() => {
    if (filteredItems.length === 0) return null;
    if (effectiveSelectedId) {
      const exact = filteredItems.find((item) => item.id === effectiveSelectedId);
      if (exact) return exact;
    }
    return filteredItems[0] ?? null;
  }, [effectiveSelectedId, filteredItems]);

  useEffect(() => {
    if (selectedIdProp !== undefined) return;
    if (filteredItems.length === 0) {
      if (internalSelectedId !== null) setInternalSelectedId(null);
      return;
    }
    if (!internalSelectedId || !filteredItems.some((item) => item.id === internalSelectedId)) {
      setInternalSelectedId(filteredItems[0]!.id);
    }
  }, [filteredItems, internalSelectedId, selectedIdProp]);

  const handleMarkItemRead = useCallback(
    (item: ActivityFeedItem) => {
      if (isItemRead(item)) return;
      if (!onMarkRead) {
        setLocalReadIds((prev) => {
          const next = new Set(prev);
          next.add(item.id);
          return next;
        });
      } else {
        void onMarkRead(item.id);
      }
    },
    [isItemRead, onMarkRead],
  );

  const handleMarkAllRead = useCallback(() => {
    if (unreadCount === 0) return;
    if (!onMarkAllRead) {
      setLocalReadIds((prev) => {
        const next = new Set(prev);
        for (const item of items) {
          next.add(item.id);
        }
        return next;
      });
    } else {
      void onMarkAllRead();
    }
  }, [items, onMarkAllRead, unreadCount]);

  const handleSelectRow = useCallback(
    (item: ActivityFeedItem) => {
      if (selectedIdProp === undefined) {
        setInternalSelectedId(item.id);
      }
      onSelectItem?.(item);
      handleMarkItemRead(item);
    },
    [handleMarkItemRead, onSelectItem, selectedIdProp],
  );

  const handleOpenLink = useCallback(
    (item: ActivityFeedItem) => {
      if (item.route) {
        onNavigate?.(item.route, item);
        return;
      }
      const safeHref = resolveSafeActivityHref(item.href);
      if (!safeHref) return;
      if (safeHref.kind === 'relative') {
        onNavigate?.(safeHref.url, item);
      } else if (typeof window !== 'undefined') {
        window.open(safeHref.url, '_blank', 'noopener,noreferrer');
      }
    },
    [onNavigate],
  );

  const handleListKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      if (filteredItems.length === 0) return;
      event.preventDefault();
      const currentIdx = selectedItem
        ? filteredItems.findIndex((item) => item.id === selectedItem.id)
        : -1;
      const nextIdx =
        event.key === 'ArrowDown'
          ? currentIdx < 0
            ? 0
            : Math.min(filteredItems.length - 1, currentIdx + 1)
          : currentIdx <= 0
            ? 0
            : currentIdx - 1;
      const nextItem = filteredItems[nextIdx];
      if (!nextItem) return;
      handleSelectRow(nextItem);
      const node = rowRefs.current.get(nextItem.id);
      node?.focus?.();
      node?.scrollIntoView?.({ block: 'nearest' });
    },
    [filteredItems, handleSelectRow, selectedItem],
  );

  const hasActiveFilter = activeCategory !== 'all' || unreadOnly;

  const toolbarTabs = (
    <div className={styles.filterControls} data-testid={`${testId}-filters`}>
      {resolvedCategories.length > 0 ? (
        <NavTabs
          items={categoryTabItems}
          value={activeCategory}
          onValueChange={setActiveCategory}
          ariaLabel={isZh ? '动态分类筛选' : 'Filter activities by category'}
          size="sm"
        />
      ) : null}
      <button
        type="button"
        className={styles.unreadFilterBtn}
        data-active={unreadOnly ? 'true' : undefined}
        data-testid={`${testId}-unread-filter`}
        aria-pressed={unreadOnly}
        onClick={() => setUnreadOnly(!unreadOnly)}
      >
        <span className={styles.unreadFilterDot} aria-hidden="true" />
        <span>{isZh ? '仅看未读' : 'Unread only'}</span>
        {unreadCount > 0 ? (
          <span className={styles.unreadFilterCount}>{unreadCount}</span>
        ) : null}
      </button>
    </div>
  );

  const toolbarActions = (
    <div className={styles.toolbarActionsRow}>
      {headerActions}
      {unreadCount > 0 ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={`${testId}-mark-all-read`}
          onClick={handleMarkAllRead}
        >
          <CheckCheck size={14} strokeWidth={1.8} aria-hidden="true" />
          <span>{isZh ? '全部标为已读' : 'Mark all read'}</span>
        </Button>
      ) : null}
    </div>
  );

  const listHeader = (
    <div className={styles.listSummaryBar} data-testid={`${testId}-summary-bar`}>
      <span className={styles.summaryUnread} data-testid={`${testId}-unread-count`}>
        {unreadCount > 0 ? <span className={styles.unreadDot} aria-hidden="true" /> : null}
        <span>
          {unreadCount > 0
            ? isZh
              ? `${unreadCount} 条未读 · 共 ${filteredItems.length} 条`
              : `${unreadCount} unread · ${filteredItems.length} shown`
            : isZh
              ? `共 ${filteredItems.length} 条动态`
              : `${filteredItems.length} activities`}
        </span>
      </span>
      {unreadCount > 0 ? (
        <button
          type="button"
          className={styles.inlineMarkAllBtn}
          data-testid={`${testId}-list-mark-all-read`}
          onClick={handleMarkAllRead}
        >
          <CheckCheck size={13} strokeWidth={1.85} aria-hidden="true" />
          <span>{isZh ? '全部已读' : 'Mark all read'}</span>
        </button>
      ) : null}
    </div>
  );

  const listNode = loading && items.length === 0 ? (
    <div className={styles.emptyWrap} role="status" aria-live="polite" data-testid={`${testId}-loading`}>
      <EmptyState
        icon={<Clock size={20} strokeWidth={1.6} />}
        title={isZh ? '正在加载动态…' : 'Loading activities…'}
      />
    </div>
  ) : error && items.length === 0 ? (
    <div className={styles.emptyWrap} role="alert" data-testid={`${testId}-error`}>
      <EmptyState
        icon={<AlertTriangle size={20} strokeWidth={1.6} />}
        title={isZh ? '动态加载失败' : 'Failed to load activities'}
        description={error}
        action={
          onRetry ? (
            <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
              <RefreshCw size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>{isZh ? '重试' : 'Retry'}</span>
            </Button>
          ) : undefined
        }
      />
    </div>
  ) : filteredItems.length === 0 ? (
    <div className={styles.emptyWrap} data-testid={`${testId}-empty`}>
      <EmptyState
        icon={<Activity size={20} strokeWidth={1.6} />}
        title={
          emptyTitle ??
          (hasActiveFilter
            ? isZh
              ? '暂无符合筛选条件的动态'
              : 'No matching activities'
            : isZh
              ? '暂无动态记录'
              : 'No activities yet')
        }
        description={
          emptyDescription ??
          (hasActiveFilter
            ? isZh
              ? '尝试切换分类或查看全部动态。'
              : 'Try changing the category or clearing the unread filter.'
            : isZh
              ? '新的业务进展与通知将在此实时呈现。'
              : 'New operational updates and notifications will appear here.')
        }
        action={
          hasActiveFilter ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid={`${testId}-reset-filters`}
              onClick={() => {
                setActiveCategory('all');
                setUnreadOnly(false);
              }}
            >
              {isZh ? '重置筛选' : 'Reset filters'}
            </Button>
          ) : undefined
        }
      />
    </div>
  ) : (
    <div
      role="listbox"
      aria-label={isZh ? '动态列表' : 'Activity feed'}
      data-testid={`${testId}-list`}
      onKeyDown={handleListKeyDown}
    >
      {groupedItems.map((group) => (
        <div key={group.dateKey} className={styles.dateGroup} role="presentation">
          <div className={styles.dateHeader} role="presentation">
            <span>{formatDateGroupHeading(group.dateKey, locale)}</span>
            <span className={styles.dateCount}>
              {isZh ? `${group.items.length} 条` : String(group.items.length)}
            </span>
          </div>

          {group.items.map((item) => {
            const selected = selectedItem?.id === item.id;
            const unread = !isItemRead(item);
            const badges = (item.badges ?? []).slice(0, 2);
            const summaryLine = item.summary ?? item.description ?? '';

            return (
              <InboxListItem
                key={item.id}
                ref={(node) => {
                  if (node) rowRefs.current.set(item.id, node);
                  else rowRefs.current.delete(item.id);
                }}
                role="option"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                selected={selected}
                data-unread={unread ? 'true' : 'false'}
                data-tone={item.tone ?? 'neutral'}
                data-testid={`${testId}-item-${item.id}`}
                className={styles.feedRow}
                onClick={() => handleSelectRow(item)}
              >
                {item.actorName ? (
                  <Avatar
                    name={item.actorName}
                    src={item.actorAvatarUrl}
                    size="sm"
                    className={styles.rowAvatar}
                  />
                ) : (
                  <span
                    className={styles.rowIconBadge}
                    data-tone={item.tone ?? 'neutral'}
                    aria-hidden="true"
                  >
                    {item.icon ?? <ActivityToneGlyph tone={item.tone} />}
                  </span>
                )}

                <div className={styles.rowBody}>
                  <div className={styles.rowTop}>
                    <span className={styles.rowTitle}>{item.title}</span>
                    <span className={styles.rowRight}>
                      <span className={styles.rowTime}>{formatCompactTime(item.timestamp)}</span>
                      {unread ? (
                        <span
                          className={styles.unreadDot}
                          data-testid={`${testId}-unread-dot-${item.id}`}
                          aria-hidden="true"
                        />
                      ) : null}
                    </span>
                  </div>

                  <div className={styles.rowBottom}>
                    <span className={styles.rowSummary}>
                      {summaryLine || (item.actorName ? item.actorName : item.categoryLabel ?? '')}
                    </span>
                    {badges.length > 0 || item.categoryLabel ? (
                      <span className={styles.rowBadges}>
                        {badges.length > 0 ? (
                          badges.map((badge, idx) => (
                            <Badge key={`${badge.label}-${idx}`} size="sm" tone={toBadgeTone(badge.tone)}>
                              {badge.label}
                            </Badge>
                          ))
                        ) : item.categoryLabel ? (
                          <Badge size="sm" tone={toBadgeTone(item.tone)}>
                            {item.categoryLabel}
                          </Badge>
                        ) : null}
                      </span>
                    ) : null}
                  </div>
                </div>
              </InboxListItem>
            );
          })}
        </div>
      ))}
    </div>
  );

  const selectedSafeLink = selectedItem
    ? selectedItem.route || resolveSafeActivityHref(selectedItem.href) !== null
    : false;
  const selectedUnread = selectedItem ? !isItemRead(selectedItem) : false;

  const detailNode = !selectedItem ? (
    <div className={styles.emptyDetailWrap} data-testid={`${testId}-detail-empty`}>
      <EmptyState
        icon={<Activity size={22} strokeWidth={1.6} />}
        title={isZh ? '选择一条动态查看详情' : 'Select an activity to view details'}
        description={
          isZh
            ? '点击左侧列表中的任意动态查看完整信息与关联入口。'
            : 'Choose an item on the left to inspect its details and jump to the related record.'
        }
      />
    </div>
  ) : renderDetail ? (
    renderDetail(selectedItem)
  ) : (
    <article className={styles.detailBody} data-testid={`${testId}-detail`}>
      <header className={styles.detailHeader}>
        <div className={styles.detailHeaderMain}>
          <div className={styles.detailBadges}>
            <Badge size="sm" tone={toBadgeTone(selectedItem.tone)}>
              {selectedItem.categoryLabel || getToneLabel(selectedItem.tone, locale)}
            </Badge>
            {(selectedItem.badges ?? []).map((badge, idx) => (
              <Badge key={`${badge.label}-${idx}`} size="sm" tone={toBadgeTone(badge.tone)}>
                {badge.label}
              </Badge>
            ))}
          </div>

          <h2 className={styles.detailTitle}>{selectedItem.title}</h2>

          <p className={styles.detailMeta}>
            {[
              formatFullTimestamp(selectedItem.timestamp, locale),
              selectedItem.actorName,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>

        <div className={styles.detailActions}>
          {selectedUnread ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid={`${testId}-mark-read-btn`}
              onClick={() => handleMarkItemRead(selectedItem)}
            >
              <Check size={14} strokeWidth={1.85} aria-hidden="true" />
              <span>{isZh ? '标为已读' : 'Mark read'}</span>
            </Button>
          ) : null}
          {selectedSafeLink ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid={`${testId}-deep-link-btn`}
              onClick={() => handleOpenLink(selectedItem)}
            >
              <span>{selectedItem.actionLabel ?? (isZh ? '查看详情' : 'Open record')}</span>
              <ArrowUpRight size={14} strokeWidth={1.85} aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </header>

      {selectedItem.description || selectedItem.summary ? (
        <p className={styles.detailDescription}>
          {selectedItem.description ?? selectedItem.summary}
        </p>
      ) : null}

      <dl className={styles.propertySheet}>
        <dt className={styles.propertyTerm}>{isZh ? '时间' : 'Timestamp'}</dt>
        <dd className={styles.propertyVal}>
          {formatFullTimestamp(selectedItem.timestamp, locale)}
        </dd>

        {selectedItem.actorName ? (
          <>
            <dt className={styles.propertyTerm}>{isZh ? '经办人' : 'Actor'}</dt>
            <dd className={styles.propertyVal}>
              <Avatar
                name={selectedItem.actorName}
                src={selectedItem.actorAvatarUrl}
                size="sm"
                className={styles.detailAvatar}
              />
              <span>{selectedItem.actorName}</span>
            </dd>
          </>
        ) : null}

        {selectedItem.categoryLabel ? (
          <>
            <dt className={styles.propertyTerm}>{isZh ? '分类' : 'Category'}</dt>
            <dd className={styles.propertyVal}>{selectedItem.categoryLabel}</dd>
          </>
        ) : null}

        <dt className={styles.propertyTerm}>{isZh ? '状态' : 'Status'}</dt>
        <dd className={styles.propertyVal}>
          {selectedUnread ? (isZh ? '未读' : 'Unread') : isZh ? '已读' : 'Read'}
        </dd>

        {(selectedItem.properties ?? []).map((prop) => (
          <Fragment key={prop.key}>
            <dt className={styles.propertyTerm}>{prop.label}</dt>
            <dd className={styles.propertyVal}>{prop.value}</dd>
          </Fragment>
        ))}
      </dl>
    </article>
  );

  return (
    <InboxPageLayout
      testId={testId}
      variant="flush"
      listWidth="wide"
      tabs={toolbarTabs}
      actions={toolbarActions}
      listHeader={listHeader}
      list={listNode}
      detail={detailNode}
      listAriaLabel={isZh ? '动态列表' : 'Activity list'}
      detailAriaLabel={isZh ? '动态详情' : 'Activity details'}
      detailTestId={`${testId}-detail-pane`}
    />
  );
}

export { AppActivitiesPage as ActivitiesPage };
export default AppActivitiesPage;
