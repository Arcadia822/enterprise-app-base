import { useCallback, useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import type { Locale, StatusPageRuntimeConfig } from '@local-bi/contracts';
import { Badge } from '@local-bi/ui-kit/arc/badge/badge.tsx';
import { Button } from '@local-bi/ui-kit/arc/button/button.tsx';
import { UptimeStatus } from '@local-bi/ui-kit/arc/blocks/uptime-status/uptime-status.tsx';
import { LocalizedTimestamp } from '@local-bi/ui-kit/arc/localized-timestamp';
import { ScreenShellMark } from '@local-bi/ui-kit/arc/screen-shell/screen-shell.tsx';
import { ScrollArea } from '@local-bi/ui-kit/arc/scroll-area';
import type { ColorScheme } from '@local-bi/ui-kit/theme/factory-themes';
import {
  createDefaultRuntimeConfig,
  loadRuntimeStatusConfig,
  type StatusConfigSource,
} from './config.ts';
import { probeAllTargets, type StatusProbeSnapshot } from './probe.ts';
import styles from './StatusPageApp.module.css';

export interface StatusPageAppProps {
  readonly initialConfig?: StatusPageRuntimeConfig;
  readonly initialConfigSource?: StatusConfigSource;
  readonly initialSnapshot?: StatusProbeSnapshot | null;
  readonly defaultLocale?: Locale;
  readonly defaultScheme?: ColorScheme;
  readonly fetchImpl?: typeof fetch;
  readonly configUrl?: string;
  readonly apiBaseUrl?: string;
  readonly skipInitialProbe?: boolean;
}

function detectInitialScheme(defaultScheme?: ColorScheme): ColorScheme {
  if (defaultScheme) return defaultScheme;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function StatusPageApp({
  initialConfig,
  initialConfigSource = 'default',
  initialSnapshot = null,
  defaultLocale,
  defaultScheme,
  fetchImpl,
  configUrl,
  apiBaseUrl,
  skipInitialProbe = false,
}: StatusPageAppProps) {
  const [config, setConfig] = useState<StatusPageRuntimeConfig>(
    () => initialConfig ?? createDefaultRuntimeConfig(apiBaseUrl),
  );
  const [configSource, setConfigSource] = useState<StatusConfigSource>(initialConfigSource);
  const [configReady, setConfigReady] = useState(Boolean(initialConfig));
  const [snapshot, setSnapshot] = useState<StatusProbeSnapshot | null>(initialSnapshot);
  const [loading, setLoading] = useState(false);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [locale, setLocale] = useState<Locale>(
    () => defaultLocale ?? initialConfig?.defaultLocale ?? 'zh',
  );
  const [scheme, setScheme] = useState<ColorScheme>(() => detectInitialScheme(defaultScheme));

  const zh = locale === 'zh';

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.setAttribute('data-theme', scheme);
    document.documentElement.setAttribute('data-palette', scheme === 'dark' ? 'midnight' : 'paper');
    document.documentElement.lang = zh ? 'zh-CN' : 'en';
  }, [scheme, zh]);

  useEffect(() => {
    if (initialConfig) return;
    const controller = new AbortController();
    void loadRuntimeStatusConfig({
      configUrl,
      apiBaseUrl,
      fetchImpl,
      signal: controller.signal,
    }).then((resolved) => {
      if (controller.signal.aborted) return;
      setConfig(resolved.config);
      setConfigSource(resolved.source);
      if (!defaultLocale && resolved.config.defaultLocale) {
        setLocale(resolved.config.defaultLocale);
      }
      setConfigReady(true);
    });
    return () => controller.abort();
  }, [apiBaseUrl, configUrl, defaultLocale, fetchImpl, initialConfig]);

  const runProbe = useCallback(
    async (activeConfig: StatusPageRuntimeConfig, signal?: AbortSignal) => {
      setLoading(true);
      try {
        const result = await probeAllTargets(activeConfig, {
          fetchImpl,
          signal,
        });
        if (!signal?.aborted) {
          setSnapshot(result);
        }
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return;
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [fetchImpl],
  );

  useEffect(() => {
    if (!configReady) return;
    if (skipInitialProbe && refreshSeq === 0) return;
    const controller = new AbortController();
    let nextTimer: ReturnType<typeof setTimeout> | null = null;
    const intervalMs = config.refreshIntervalMs ?? 0;

    const executeCycle = async () => {
      await runProbe(config, controller.signal);
      if (!controller.signal.aborted && !skipInitialProbe && intervalMs > 0) {
        nextTimer = setTimeout(() => {
          void executeCycle();
        }, intervalMs);
      }
    };

    void executeCycle();

    return () => {
      controller.abort();
      if (nextTimer !== null) {
        clearTimeout(nextTimer);
      }
    };
  }, [config, configReady, refreshSeq, runProbe, skipInitialProbe]);

  const brandName = config.brandName ?? 'Platform';
  const brandTitleZh = config.titleZh ?? `${brandName} 服务状态`;
  const brandTitleEn = config.titleEn ?? `${brandName} Status`;
  const nextScheme: ColorScheme = scheme === 'dark' ? 'light' : 'dark';

  const services =
    snapshot?.services ??
    config.targets.map((target) => ({
      id: target.id,
      nameZh: target.nameZh,
      nameEn: target.nameEn,
      detailZh: target.detailZh ?? target.url,
      detailEn: target.detailEn ?? target.url,
      status: 'unknown' as const,
    }));

  const liveDetailZh = snapshot
    ? snapshot.reachableTargets === snapshot.totalTargets
      ? `${config.subtitleZh ?? '模块可用性实时监测'} · 探针正常 (${snapshot.reachableTargets}/${snapshot.totalTargets})`
      : `${config.subtitleZh ?? '模块可用性实时监测'} · 部分探针不可达 (${snapshot.reachableTargets}/${snapshot.totalTargets})`
    : config.subtitleZh ?? '正在探测模块可用性…';

  const liveDetailEn = snapshot
    ? snapshot.reachableTargets === snapshot.totalTargets
      ? `${config.subtitleEn ?? 'Live module availability monitor'} · Probes reachable (${snapshot.reachableTargets}/${snapshot.totalTargets})`
      : `${config.subtitleEn ?? 'Live module availability monitor'} · Targets unreachable (${snapshot.reachableTargets}/${snapshot.totalTargets})`
    : config.subtitleEn ?? 'Checking module availability…';

  const sourceLabel =
    configSource === 'window'
      ? zh
        ? '运行时注入配置'
        : 'Runtime injected config'
      : configSource === 'manifest'
        ? zh
          ? '运行时清单配置'
          : 'Runtime manifest'
        : configSource === 'env_api'
          ? zh
            ? '环境 API 配置'
            : 'Environment API'
          : zh
            ? '默认探针配置'
            : 'Default probe config';

  return (
    <ScrollArea axis="vertical" className={styles.page} viewportClassName={styles.pageViewport}>
      <div className={styles.inner} data-testid="standalone-status-page">
        <header className={styles.topBar}>
          <div className={styles.brandCluster}>
            <ScreenShellMark name={brandName} size={24} />
            <span className={styles.brandName}>{brandName}</span>
            <span className={styles.brandSep} aria-hidden="true">
              /
            </span>
            <span className={styles.pageTag}>Status</span>
          </div>

          <div className={styles.actions}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={zh ? 'Switch to English' : '切换至简体中文'}
              onClick={() => setLocale((prev) => (prev === 'zh' ? 'en' : 'zh'))}
            >
              {zh ? 'EN' : '中文'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={styles.iconBtn}
              aria-label={
                nextScheme === 'dark'
                  ? zh
                    ? '切换至深色模式'
                    : 'Switch to dark mode'
                  : zh
                    ? '切换至浅色模式'
                    : 'Switch to light mode'
              }
              onClick={() => setScheme(nextScheme)}
            >
              {scheme === 'dark' ? (
                <Sun size={15} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Moon size={15} strokeWidth={1.75} aria-hidden="true" />
              )}
            </Button>
          </div>
        </header>

        <main className={styles.main}>
          <UptimeStatus
            locale={locale}
            brandTitleZh={brandTitleZh}
            brandTitleEn={brandTitleEn}
            services={services}
            liveStatus={snapshot?.overallStatus ?? 'unknown'}
            lastCheckedAt={snapshot?.checkedAt ?? null}
            liveDetailZh={liveDetailZh}
            liveDetailEn={liveDetailEn}
            onRefresh={() => setRefreshSeq((n) => n + 1)}
            refreshing={loading}
          />
        </main>

        <footer className={styles.footer} data-testid="standalone-status-footer">
          <div className={styles.footerMeta}>
            <Badge size="sm" tone="neutral">
              {sourceLabel}
            </Badge>
            <span>
              {zh
                ? `监测目标：${config.targets.length} 项`
                : `Monitored targets: ${config.targets.length}`}
            </span>
          </div>
          {snapshot?.checkedAt && (
            <span className={styles.footerTimestamp}>
              {zh ? '最近探测：' : 'Last checked: '}
              <LocalizedTimestamp
                value={snapshot.checkedAt}
                locale={locale}
                variant="short-datetime-seconds"
                includeOffset
              />
            </span>
          )}
        </footer>
      </div>
    </ScrollArea>
  );
}

export default StatusPageApp;
