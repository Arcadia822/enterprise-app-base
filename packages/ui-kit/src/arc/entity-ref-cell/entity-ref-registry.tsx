"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { EntityRefType } from "../../lib/table-schema";

export interface EntityRefLookupInput {
  readonly entityType: EntityRefType;
  readonly entityId: string;
  readonly label?: string;
  readonly avatarUrl?: string;
  readonly subtitle?: string;
  readonly orgPath?: string;
  readonly row?: Readonly<Record<string, unknown>>;
  readonly sourceContext?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface EntityRefHoverCardStat {
  readonly label: string;
  readonly value: string | number;
}

export interface EntityRefHoverCardData {
  readonly title: string;
  readonly subtitle?: string;
  readonly avatarUrl?: string;
  readonly description?: string;
  readonly badge?: string;
  readonly stats?: readonly EntityRefHoverCardStat[];
  readonly meta?: ReactNode;
  /** Optional custom ReactNode replacing the default hover card body. */
  readonly content?: ReactNode;
}

export interface ResolvedEntityRefData {
  /** Optional canonical entity type returned by the host registry (e.g. 'department' for 'org'). */
  readonly entityType?: EntityRefType;
  readonly entityId?: string;
  readonly label?: string;
  readonly avatarUrl?: string;
  readonly subtitle?: string;
  /** Canonical org breadcrumb/path used for tooltips and hover preview cards. */
  readonly path?: string;
  /** Explicit navigability override; omitted delegates to `onNavigate` / `EntityRelationProvider`. */
  readonly navigable?: boolean;
  readonly href?: string;
  readonly onNavigate?: () => void;
  readonly hoverCard?: EntityRefHoverCardData | null;
  readonly tooltip?: string;
  readonly ariaLabel?: string;
  /** Whether this entity is privacy-sensitive when global masking is enabled (defaults to true). */
  readonly sensitive?: boolean;
}

/**
 * Presentation-only props passed to a custom single-line entity renderer.
 * Navigation interactivity (`<button>` / `<a>`) is owned solely by the outer `EntityRefCell` shell
 * so custom renderers never produce nested interactive DOM elements.
 * When `masked` is `true`, `entityId`, `hoverSubtitle`, `orgPath`, `row`, `meta`, and `resolved`
 * are scrubbed so cleartext PII cannot leak into custom renderers.
 */
export interface EntityRefCustomRendererProps {
  readonly entityType: EntityRefType;
  readonly entityId: string;
  readonly label: string;
  readonly avatarUrl?: string;
  readonly hoverSubtitle?: string;
  readonly orgPath?: string;
  readonly row?: Readonly<Record<string, unknown>>;
  readonly sourceContext?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly resolved?: ResolvedEntityRefData | null;
  readonly navigable: boolean;
  readonly masked: boolean;
  readonly fallback: string;
  readonly className?: string;
  readonly testId?: string;
}

export type EntityRefCustomRenderer = (
  props: EntityRefCustomRendererProps,
) => ReactNode;

export interface EntityRefRegistry {
  /**
   * Resolve presentation metadata (avatar URL, canonical org path, hover preview card data,
   * and navigation target) for an entity reference without leaking domain logic into ui-kit.
   */
  readonly resolveEntity?: (
    input: EntityRefLookupInput,
  ) => ResolvedEntityRefData | null | undefined;
  /** Optional fallback navigation handler invoked when no per-cell or per-entity handler is set. */
  readonly onNavigate?: (
    input: EntityRefLookupInput,
    resolved?: ResolvedEntityRefData | null,
  ) => void;
  /** Optional hover preview card renderer when `resolveEntity().hoverCard` is not supplied. */
  readonly renderHoverCard?: (
    input: EntityRefLookupInput,
    resolved?: ResolvedEntityRefData | null,
  ) => ReactNode | null | undefined;
  /** Optional custom single-line renderers keyed by `entityType`. */
  readonly customRenderers?: Readonly<Record<string, EntityRefCustomRenderer>>;
  /** Global privacy mask flag (combined monotonically with EntityRelationProvider and cell props). */
  readonly isPrivacyMasked?: boolean;
  /** Optional display masker invoked when the cell is privacy-masked. */
  readonly maskDisplayValue?: (value: string, entityType: EntityRefType) => string;
  /** Optional type normalizer (e.g. mapping `'org'` <-> `'department'` for host resolvers). */
  readonly normalizeEntityType?: (entityType: EntityRefType) => EntityRefType;
}

export const EntityRefRegistryContext = createContext<EntityRefRegistry | null>(null);

export interface EntityRefRegistryProviderProps {
  readonly registry: EntityRefRegistry | null;
  readonly children: ReactNode;
}

export function EntityRefRegistryProvider({
  registry,
  children,
}: EntityRefRegistryProviderProps) {
  return (
    <EntityRefRegistryContext.Provider value={registry}>
      {children}
    </EntityRefRegistryContext.Provider>
  );
}

export function useEntityRefRegistry(): EntityRefRegistry | null {
  return useContext(EntityRefRegistryContext);
}
