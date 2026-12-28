import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  createI18nRegistry,
  isSupportedLocale,
  type BoundI18nTranslator,
  type ComposedMessages,
  type ExactLocaleShape,
  type I18nNamespace,
  type I18nRegistry,
  type I18nRegistryOptions,
  type LocaleMessages,
  type MessageParamValue,
  type MessageTree,
  type NamespaceMessagesOf,
  type NamespaceNamesOf,
  type SupportedLocale,
} from './index.ts';

type AnyNamespaceList = readonly I18nNamespace<string, MessageTree>[];

const EMPTY_REGISTRY = createI18nRegistry([] as const);

export interface BaseI18nContextValue {
  readonly locale: SupportedLocale;
  readonly setLocale: (next: SupportedLocale) => void;
  readonly toggleLocale: () => void;
  readonly registry: I18nRegistry<AnyNamespaceList>;
  readonly messages: Readonly<Record<string, MessageTree>>;
  readonly t: Readonly<Record<string, MessageTree>>;
  readonly tr: (
    path: string,
    params?: Readonly<Record<string, MessageParamValue>>,
    fallback?: string,
  ) => string;
  readonly getNamespace: <TMessages extends MessageTree = MessageTree>(
    name: string,
  ) => ExactLocaleShape<TMessages>;
}

const BaseI18nContext = createContext<BaseI18nContextValue | null>(null);

export interface BaseI18nProviderProps<TList extends AnyNamespaceList = AnyNamespaceList> {
  /** Namespaces to register when a prebuilt `registry` is not passed. */
  readonly namespaces?: TList;
  /** Prebuilt immutable registry created via `createI18nRegistry`. Takes precedence over `namespaces`. */
  readonly registry?: I18nRegistry<TList>;
  /** Registry options used when building a registry from `namespaces`. */
  readonly registryOptions?: I18nRegistryOptions;
  /** Controlled active locale. When omitted, `BaseI18nProvider` manages locale state internally. */
  readonly locale?: SupportedLocale;
  /** Initial locale for uncontrolled mode. Defaults to `'zh'`. */
  readonly defaultLocale?: SupportedLocale;
  /** Callback fired whenever `setLocale` or `toggleLocale` requests a locale change. */
  readonly onLocaleChange?: (next: SupportedLocale) => void;
  /** When `true` (default), updates `document.documentElement.lang` in browser environments. */
  readonly syncDocumentLang?: boolean;
  readonly children: ReactNode;
}

function toDocumentLang(locale: SupportedLocale): string {
  return locale === 'zh' ? 'zh-CN' : 'en';
}

/**
 * React 19 context provider for `@local-bi/i18n`.
 * Supports controlled or uncontrolled locale management and synchronizes
 * `document.documentElement.lang` safely when running in a browser.
 */
export function BaseI18nProvider<TList extends AnyNamespaceList = AnyNamespaceList>({
  namespaces,
  registry: registryProp,
  registryOptions,
  locale: controlledLocale,
  defaultLocale = 'zh',
  onLocaleChange,
  syncDocumentLang = true,
  children,
}: BaseI18nProviderProps<TList>) {
  const initialLocale: SupportedLocale = isSupportedLocale(defaultLocale) ? defaultLocale : 'zh';
  const [uncontrolledLocale, setUncontrolledLocale] = useState<SupportedLocale>(initialLocale);
  const isControlled = controlledLocale !== undefined;
  const activeLocale: SupportedLocale =
    isControlled && isSupportedLocale(controlledLocale) ? controlledLocale : uncontrolledLocale;

  const activeLocaleRef = useRef(activeLocale);
  const onLocaleChangeRef = useRef(onLocaleChange);

  useEffect(() => {
    activeLocaleRef.current = activeLocale;
  }, [activeLocale]);

  useEffect(() => {
    onLocaleChangeRef.current = onLocaleChange;
  }, [onLocaleChange]);

  const registry = useMemo<I18nRegistry<AnyNamespaceList>>(() => {
    if (registryProp) {
      return registryProp as unknown as I18nRegistry<AnyNamespaceList>;
    }
    if (!namespaces || namespaces.length === 0) {
      return EMPTY_REGISTRY as unknown as I18nRegistry<AnyNamespaceList>;
    }
    return createI18nRegistry(
      namespaces,
      registryOptions,
    ) as unknown as I18nRegistry<AnyNamespaceList>;
  }, [namespaces, registryOptions, registryProp]);

  const setLocale = useCallback(
    (next: SupportedLocale) => {
      if (!isSupportedLocale(next)) {
        return;
      }
      if (next === activeLocaleRef.current) {
        return;
      }
      if (!isControlled) {
        activeLocaleRef.current = next;
        setUncontrolledLocale(next);
      }
      onLocaleChangeRef.current?.(next);
    },
    [isControlled],
  );

  const toggleLocale = useCallback(() => {
    const next: SupportedLocale = activeLocaleRef.current === 'zh' ? 'en' : 'zh';
    setLocale(next);
  }, [setLocale]);

  useEffect(() => {
    if (!syncDocumentLang) {
      return;
    }
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = toDocumentLang(activeLocale);
    }
  }, [activeLocale, syncDocumentLang]);

  const value = useMemo<BaseI18nContextValue>(() => {
    const messages = registry.getDictionary(activeLocale) as Readonly<Record<string, MessageTree>>;
    return {
      locale: activeLocale,
      setLocale,
      toggleLocale,
      registry,
      messages,
      t: messages,
      tr: (path, params, fallback) => registry.tDynamic(activeLocale, path, params, fallback),
      getNamespace: <TMessages extends MessageTree = MessageTree>(name: string) =>
        registry.getNamespace(name, activeLocale) as unknown as ExactLocaleShape<TMessages>,
    };
  }, [activeLocale, registry, setLocale, toggleLocale]);

  return <BaseI18nContext.Provider value={value}>{children}</BaseI18nContext.Provider>;
}

/**
 * Returns the nearest `BaseI18nContextValue`, or `null` if outside a `BaseI18nProvider`.
 */
export function useOptionalBaseI18n(): BaseI18nContextValue | null {
  return useContext(BaseI18nContext);
}

/**
 * Returns the active `BaseI18nContextValue`. Throws if called outside a `BaseI18nProvider`.
 */
export function useBaseI18n(): BaseI18nContextValue {
  const ctx = useContext(BaseI18nContext);
  if (!ctx) {
    throw new Error('useBaseI18n must be used within a BaseI18nProvider.');
  }
  return ctx;
}

/**
 * Reads a single translation namespace for the current locale from `BaseI18nProvider`.
 *
 * Accepts either:
 * - A registered namespace name string (throws if not registered in the provider), OR
 * - A standalone `I18nNamespace` object (uses provider override if registered under the
 *   same name, otherwise resolves `namespace[locale]` directly for lazy/feature splits).
 */
export function useNamespace<TMessages extends MessageTree = MessageTree>(
  name: string,
): ExactLocaleShape<TMessages>;
export function useNamespace<TName extends string, TMessages extends MessageTree>(
  namespace: I18nNamespace<TName, TMessages>,
): ExactLocaleShape<TMessages>;
export function useNamespace<TName extends string, TMessages extends MessageTree>(
  nameOrNamespace: string | I18nNamespace<TName, TMessages>,
): ExactLocaleShape<TMessages> {
  const ctx = useBaseI18n();
  if (typeof nameOrNamespace === 'string') {
    return ctx.getNamespace<TMessages>(nameOrNamespace);
  }
  if (ctx.registry.hasNamespace(nameOrNamespace.name)) {
    return ctx.getNamespace<TMessages>(nameOrNamespace.name);
  }
  return (
    ctx.locale === 'en' ? nameOrNamespace.en : nameOrNamespace.zh
  ) as ExactLocaleShape<TMessages>;
}

export interface DomainI18nProviderProps {
  readonly locale?: SupportedLocale;
  readonly defaultLocale?: SupportedLocale;
  readonly onLocaleChange?: (next: SupportedLocale) => void;
  readonly syncDocumentLang?: boolean;
  readonly children: ReactNode;
}

export interface DomainI18nHookResult<TList extends AnyNamespaceList> {
  readonly locale: SupportedLocale;
  readonly setLocale: (next: SupportedLocale) => void;
  readonly toggleLocale: () => void;
  readonly t: LocaleMessages<TList>;
  readonly messages: LocaleMessages<TList>;
  readonly tr: BoundI18nTranslator<TList>['tr'];
  readonly trDynamic: BoundI18nTranslator<TList>['trDynamic'];
  readonly getNamespace: <TName extends NamespaceNamesOf<TList>>(
    name: TName,
  ) => NamespaceMessagesOf<TList, TName>;
}

export interface DomainI18nBundle<TList extends AnyNamespaceList> {
  readonly registry: I18nRegistry<TList>;
  readonly dictionaries: ComposedMessages<TList>;
  readonly Provider: (props: DomainI18nProviderProps) => ReactNode;
  readonly useI18n: () => DomainI18nHookResult<TList>;
  readonly useNamespace: <TName extends NamespaceNamesOf<TList>>(
    name: TName,
  ) => NamespaceMessagesOf<TList, TName>;
}

/**
 * Factory creating a strongly-typed React Provider and hooks (`useI18n`, `useNamespace`)
 * bound to a domain's composed namespaces.
 *
 * Mounts `BaseI18nProvider` internally so shared shell components calling `useBaseI18n`
 * or `useNamespace` automatically share the same locale state and namespace registry.
 */
export function createDomainI18n<const TList extends AnyNamespaceList>(
  namespaces: TList,
  options?: I18nRegistryOptions,
): DomainI18nBundle<TList> {
  const registry = createI18nRegistry(namespaces, options);
  const DomainMarkerContext = createContext<boolean>(false);

  function DomainI18nProvider({
    locale,
    defaultLocale = 'zh',
    onLocaleChange,
    syncDocumentLang = true,
    children,
  }: DomainI18nProviderProps) {
    return (
      <BaseI18nProvider
        registry={registry}
        locale={locale}
        defaultLocale={defaultLocale}
        onLocaleChange={onLocaleChange}
        syncDocumentLang={syncDocumentLang}
      >
        <DomainMarkerContext.Provider value={true}>{children}</DomainMarkerContext.Provider>
      </BaseI18nProvider>
    );
  }

  function useDomainI18n(): DomainI18nHookResult<TList> {
    const insideDomainProvider = useContext(DomainMarkerContext);
    const base = useOptionalBaseI18n();
    const locale = base?.locale;
    const setLocale = base?.setLocale;
    const toggleLocale = base?.toggleLocale;

    const result = useMemo<DomainI18nHookResult<TList> | null>(() => {
      if (!insideDomainProvider || !locale || !setLocale || !toggleLocale) {
        return null;
      }
      const bound = registry.createTranslator(locale);
      return {
        locale,
        setLocale,
        toggleLocale,
        t: bound.messages,
        messages: bound.messages,
        tr: bound.tr,
        trDynamic: bound.trDynamic,
        getNamespace: bound.namespace,
      };
    }, [insideDomainProvider, locale, setLocale, toggleLocale]);

    if (!result) {
      throw new Error('useI18n must be used within its corresponding domain I18n Provider.');
    }

    return result;
  }

  function useDomainNamespace<TName extends NamespaceNamesOf<TList>>(
    name: TName,
  ): NamespaceMessagesOf<TList, TName> {
    const { getNamespace } = useDomainI18n();
    return getNamespace(name);
  }

  return Object.freeze({
    registry,
    dictionaries: registry.dictionaries,
    Provider: DomainI18nProvider,
    useI18n: useDomainI18n,
    useNamespace: useDomainNamespace,
  });
}
