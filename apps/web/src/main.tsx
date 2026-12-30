import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/geist';
import '@local-bi/app-shell/shell.css';
import { registerDefaultDuckDbBundles } from '@local-bi/analytics-core';
import {
  AppShell,
  ErrorBoundary,
  createRootErrorHandlers,
  initWebRum,
  installChunkRecovery,
  normalizeShellPath,
  setShellBasePath,
} from '@local-bi/app-shell/shell';
import { activeDomainId, resolveDomainPlugin } from './domain-registry.ts';
import { LOCAL_DUCKDB_BUNDLES } from './duckdb-bundles.ts';

registerDefaultDuckDbBundles(LOCAL_DUCKDB_BUNDLES);

const runtimeBasePath = (() => {
  if (typeof window === 'undefined') return '';
  const match = /^(\/preview\/[^/]+)(?:\/|$)/.exec(window.location.pathname || '');
  return match?.[1] ?? '';
})();
setShellBasePath(runtimeBasePath);
initWebRum({
  endpoint: runtimeBasePath ? `${runtimeBasePath}/api/telemetry/rum` : '/api/telemetry/rum',
  getRoute: () =>
    typeof window !== 'undefined' ? normalizeShellPath(window.location.pathname) : '/',
});

const activeDomain =
  (typeof import.meta.env.VITE_BI_DOMAIN === 'string'
    ? import.meta.env.VITE_BI_DOMAIN.trim()
    : '') || activeDomainId;
const plugin = resolveDomainPlugin(activeDomain);

const rawHeartbeatMs = Number(import.meta.env.VITE_HEARTBEAT_INTERVAL_MS);
const heartbeatIntervalMs =
  Number.isFinite(rawHeartbeatMs) && rawHeartbeatMs > 0 ? rawHeartbeatMs : undefined;

const rawFeishuH5SdkUrl =
  typeof import.meta.env.VITE_FEISHU_H5_SDK_URL === 'string'
    ? import.meta.env.VITE_FEISHU_H5_SDK_URL.trim()
    : '';
const rawFeishuH5TimeoutMs = Number(import.meta.env.VITE_FEISHU_H5_SSO_TIMEOUT_MS);
const feishuH5Sso =
  rawFeishuH5SdkUrl || (Number.isFinite(rawFeishuH5TimeoutMs) && rawFeishuH5TimeoutMs > 0)
    ? {
        ...(rawFeishuH5SdkUrl ? { sdkUrl: rawFeishuH5SdkUrl } : {}),
        ...(Number.isFinite(rawFeishuH5TimeoutMs) && rawFeishuH5TimeoutMs > 0
          ? { timeoutMs: rawFeishuH5TimeoutMs }
          : {}),
      }
    : undefined;

installChunkRecovery({ reason: 'vite:preloadError' });

const authConfig =
  heartbeatIntervalMs !== undefined || feishuH5Sso !== undefined || runtimeBasePath
    ? {
        ...(runtimeBasePath ? { apiBaseUrl: runtimeBasePath } : {}),
        ...(heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs } : {}),
        ...(feishuH5Sso !== undefined ? { feishuH5Sso } : {}),
      }
    : undefined;

const root = createRoot(document.getElementById('root')!, createRootErrorHandlers());
root.render(
  <StrictMode>
    <ErrorBoundary
      variant="root"
      defaultLocale={plugin.brand.defaultLocale}
      storagePrefix={plugin.storagePrefix}
    >
      <AppShell plugin={plugin} auth={authConfig} />
    </ErrorBoundary>
  </StrictMode>,
);
