import {
  interpolate,
  resolveMessagePath,
  type InterpolateOptions,
  type ResolveMessageOptions,
} from './interpolate.ts';
import type {
  ComposedMessages,
  DeepReadonlyDict,
  ExactLocaleShape,
  ExactLocaleShapeStrict,
  ExtractParamNames,
  I18nNamespace,
  LocaleMessages,
  MessageAtPath,
  MessageCallArgs,
  MessageLeaf,
  MessageParams,
  MessageParamValue,
  MessageTree,
  PathKeys,
  SupportedLocale,
  TranslationNamespace,
} from './types.ts';
import { isSupportedLocale, SUPPORTED_LOCALES } from './types.ts';

export {
  interpolate,
  isSupportedLocale,
  resolveMessagePath,
  SUPPORTED_LOCALES,
  type ComposedMessages,
  type DeepReadonlyDict,
  type ExactLocaleShape,
  type ExactLocaleShapeStrict,
  type ExtractParamNames,
  type I18nNamespace,
  type InterpolateOptions,
  type LocaleMessages,
  type MessageAtPath,
  type MessageCallArgs,
  type MessageLeaf,
  type MessageParams,
  type MessageParamValue,
  type MessageTree,
  type PathKeys,
  type ResolveMessageOptions,
  type SupportedLocale,
  type TranslationNamespace,
};

const FORBIDDEN_NAMESPACE_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateNamespaceName(name: string): void {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('Invalid i18n namespace name: expected a non-empty string.');
  }
  if (name !== name.trim()) {
    throw new Error(
      `Invalid i18n namespace name "${name}": leading or trailing whitespace is not allowed.`,
    );
  }
  if (name.includes('.')) {
    throw new Error(
      `Invalid i18n namespace name "${name}": "." is reserved as the path separator.`,
    );
  }
  if (FORBIDDEN_NAMESPACE_NAMES.has(name)) {
    throw new Error(`Invalid i18n namespace name "${name}": reserved object property name.`);
  }
}

/**
 * Defines a strongly-typed translation namespace whose `en` tree must match
 * the exact key structure of `zh` at compile time.
 */
export function defineNamespace<
  const TName extends string,
  const TMessages extends MessageTree,
  const TEn extends ExactLocaleShape<TMessages> = ExactLocaleShape<TMessages>,
>(spec: {
  readonly name: TName;
  readonly zh: TMessages;
  readonly en: TEn & ExactLocaleShapeStrict<TMessages, TEn>;
}): I18nNamespace<TName, TMessages> {
  validateNamespaceName(spec.name);
  if (!isPlainRecord(spec.zh) || !isPlainRecord(spec.en)) {
    throw new Error(`Invalid i18n namespace "${spec.name}": "zh" and "en" must be plain objects.`);
  }
  return Object.freeze({
    name: spec.name,
    zh: spec.zh,
    en: spec.en as ExactLocaleShape<TMessages>,
  });
}

/**
 * Composes N independent namespaces into one strongly-typed `{ zh, en }` dictionary
 * with a runtime duplicate-name guard and full compile-time type preservation for
 * direct object access (`t.dashboard.totalMetric`).
 */
export function composeNamespaces<
  const TList extends readonly I18nNamespace<string, MessageTree>[],
>(namespaces: TList): ComposedMessages<TList> {
  const seen = new Set<string>();
  const zh: Record<string, MessageTree> = {};
  const en: Record<string, MessageTree> = {};

  for (const ns of namespaces) {
    validateNamespaceName(ns.name);
    if (seen.has(ns.name)) {
      throw new Error(`Duplicate i18n namespace: "${ns.name}".`);
    }
    seen.add(ns.name);
    zh[ns.name] = ns.zh;
    en[ns.name] = ns.en;
  }

  return Object.freeze({
    zh: Object.freeze(zh),
    en: Object.freeze(en),
  }) as ComposedMessages<TList>;
}

export interface I18nRegistryOptions {
  /** Optional hook invoked when a dot-path lookup misses. Receives only key & locale (never param values). */
  readonly onMissingKey?: (path: string, locale?: SupportedLocale) => void;
  /** Optional hook invoked when an interpolation parameter is missing. */
  readonly onMissingParam?: (paramName: string) => void;
  /** Suppress dev console warnings for missing keys/params. Defaults to `false`. */
  readonly silent?: boolean;
}

export type NamespaceNamesOf<TList extends readonly I18nNamespace<string, MessageTree>[]> =
  TList[number]['name'];

export type NamespaceMessagesOf<
  TList extends readonly I18nNamespace<string, MessageTree>[],
  TName extends NamespaceNamesOf<TList>,
> = ExactLocaleShape<Extract<TList[number], { readonly name: TName }>['zh']>;

export interface BoundI18nTranslator<TList extends readonly I18nNamespace<string, MessageTree>[]> {
  readonly locale: SupportedLocale;
  readonly messages: LocaleMessages<TList>;
  readonly namespace: <TName extends NamespaceNamesOf<TList>>(
    name: TName,
  ) => NamespaceMessagesOf<TList, TName>;
  readonly tr: <TPath extends PathKeys<ComposedMessages<TList>['zh']>>(
    path: TPath,
    ...args: MessageCallArgs<MessageAtPath<ComposedMessages<TList>['zh'], TPath>>
  ) => string;
  readonly trDynamic: (
    path: string,
    params?: Readonly<Record<string, MessageParamValue>>,
    fallback?: string,
  ) => string;
}

export interface I18nRegistry<TList extends readonly I18nNamespace<string, MessageTree>[]> {
  readonly namespaces: TList;
  readonly namespaceNames: readonly NamespaceNamesOf<TList>[];
  readonly dictionaries: ComposedMessages<TList>;
  hasNamespace(name: string): boolean;
  getDictionary(locale: SupportedLocale): LocaleMessages<TList>;
  getNamespace<TName extends NamespaceNamesOf<TList>>(
    name: TName,
    locale: SupportedLocale,
  ): NamespaceMessagesOf<TList, TName>;
  t<TPath extends PathKeys<ComposedMessages<TList>['zh']>>(
    locale: SupportedLocale,
    path: TPath,
    ...args: MessageCallArgs<MessageAtPath<ComposedMessages<TList>['zh'], TPath>>
  ): string;
  tDynamic(
    locale: SupportedLocale,
    path: string,
    params?: Readonly<Record<string, MessageParamValue>>,
    fallback?: string,
  ): string;
  createTranslator(locale: SupportedLocale): BoundI18nTranslator<TList>;
  extend<const TExtra extends readonly I18nNamespace<string, MessageTree>[]>(
    extraNamespaces: TExtra,
  ): I18nRegistry<readonly [...TList, ...TExtra]>;
}

/**
 * Creates an immutable, strongly-typed i18n registry over a list of namespaces.
 * Supports direct dictionary access (`getDictionary(locale).ns.key`), per-namespace
 * lookup (`getNamespace('common', locale)`), and dot-path lookup with `{param}` interpolation.
 */
export function createI18nRegistry<
  const TList extends readonly I18nNamespace<string, MessageTree>[],
>(namespaces: TList, options?: I18nRegistryOptions): I18nRegistry<TList> {
  const frozenNamespaces = Object.freeze([...namespaces]) as unknown as TList;
  const dictionaries = composeNamespaces(frozenNamespaces);
  const nameSet = new Set<string>(frozenNamespaces.map((ns) => ns.name));
  const namespaceNames = Object.freeze(
    frozenNamespaces.map((ns) => ns.name),
  ) as readonly NamespaceNamesOf<TList>[];

  const getDictionary = (locale: SupportedLocale): LocaleMessages<TList> => {
    const safeLocale: SupportedLocale = isSupportedLocale(locale) ? locale : 'zh';
    return dictionaries[safeLocale] as unknown as LocaleMessages<TList>;
  };

  const getNamespace = <TName extends NamespaceNamesOf<TList>>(
    name: TName,
    locale: SupportedLocale,
  ): NamespaceMessagesOf<TList, TName> => {
    if (!nameSet.has(name)) {
      throw new Error(`Unknown i18n namespace: "${name}".`);
    }
    const dict = getDictionary(locale);
    return dict[name] as NamespaceMessagesOf<TList, TName>;
  };

  const tDynamic = (
    locale: SupportedLocale,
    path: string,
    params?: Readonly<Record<string, MessageParamValue>>,
    fallback?: string,
  ): string => {
    const safeLocale: SupportedLocale = isSupportedLocale(locale) ? locale : 'zh';
    const tree = dictionaries[safeLocale] as unknown as MessageTree;
    return resolveMessagePath(tree, path, {
      params,
      fallback,
      locale: safeLocale,
      onMissingKey: options?.onMissingKey,
      onMissingParam: options?.onMissingParam,
      silent: options?.silent,
    });
  };

  const t = ((
    locale: SupportedLocale,
    path: string,
    params?: Readonly<Record<string, MessageParamValue>>,
    fallback?: string,
  ): string => tDynamic(locale, path, params, fallback)) as I18nRegistry<TList>['t'];

  const createTranslator = (locale: SupportedLocale): BoundI18nTranslator<TList> => {
    const safeLocale: SupportedLocale = isSupportedLocale(locale) ? locale : 'zh';
    const messages = getDictionary(safeLocale);
    const tr = ((
      path: string,
      params?: Readonly<Record<string, MessageParamValue>>,
      fallback?: string,
    ): string => tDynamic(safeLocale, path, params, fallback)) as BoundI18nTranslator<TList>['tr'];

    return Object.freeze({
      locale: safeLocale,
      messages,
      namespace: <TName extends NamespaceNamesOf<TList>>(name: TName) =>
        getNamespace(name, safeLocale),
      tr,
      trDynamic: (
        path: string,
        params?: Readonly<Record<string, MessageParamValue>>,
        fallback?: string,
      ) => tDynamic(safeLocale, path, params, fallback),
    });
  };

  const extend = <const TExtra extends readonly I18nNamespace<string, MessageTree>[]>(
    extraNamespaces: TExtra,
  ): I18nRegistry<readonly [...TList, ...TExtra]> => {
    const combined = [...frozenNamespaces, ...extraNamespaces] as unknown as readonly [
      ...TList,
      ...TExtra,
    ];
    return createI18nRegistry(combined, options);
  };

  return Object.freeze({
    namespaces: frozenNamespaces,
    namespaceNames,
    dictionaries,
    hasNamespace: (name: string) => nameSet.has(name),
    getDictionary,
    getNamespace,
    t,
    tDynamic,
    createTranslator,
    extend,
  });
}
