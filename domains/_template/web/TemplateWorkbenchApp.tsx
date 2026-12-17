import type { BiShellRuntimeContext } from '@local-bi/contracts';
import { AppShellHost } from '@local-bi/app-shell/shell';

export interface TemplateWorkbenchAppProps {
  readonly runtime: BiShellRuntimeContext;
}

/**
 * Thin declarative @local-bi/app-shell wrapper kept for backwards-compatible callers.
 * The primary `templateWebPlugin` mounts directly onto `AppShell` via `shell.routes` with zero `renderApp` bypass.
 */
export function TemplateWorkbenchApp({ runtime }: TemplateWorkbenchAppProps) {
  return <AppShellHost plugin={runtime.plugin} runtime={runtime} />;
}
