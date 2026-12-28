import type { Locale } from '@local-bi/contracts';

/** Supported application locales, aligned with `@local-bi/contracts` `Locale`. */
export type SupportedLocale = Locale;

export const SUPPORTED_LOCALES: readonly SupportedLocale[] = Object.freeze(['zh', 'en'] as const);

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return value === 'zh' || value === 'en';
}

export type MessageLeaf = string;

export type MessageTree = {
  readonly [key: string]: MessageLeaf | MessageTree;
};

export type DeepReadonlyDict<T extends MessageTree> = {
  readonly [K in keyof T]: T[K] extends MessageLeaf
    ? T[K]
    : T[K] extends MessageTree
      ? DeepReadonlyDict<T[K]>
      : never;
};

/**
 * Enforces that `en` has the exact same key structure as `zh` at compile time:
 * - Missing keys in `en` fail typecheck.
 * - Structural mismatches (string leaf vs nested branch) fail typecheck.
 * - Extra keys in fresh object literals fail excess property checking.
 */
export type ExactLocaleShape<T extends MessageTree> = {
  readonly [K in keyof T]: T[K] extends string
    ? string
    : T[K] extends MessageTree
      ? ExactLocaleShape<T[K]>
      : never;
};

/**
 * Strict key-parity constraint that also rejects extra keys on non-fresh
 * (`const`-declared) objects passed into `defineNamespace`.
 */
export type ExactLocaleShapeStrict<TShape extends MessageTree, TActual extends MessageTree> = {
  readonly [K in keyof TShape]: TShape[K] extends string
    ? string
    : TShape[K] extends MessageTree
      ? K extends keyof TActual
        ? TActual[K] extends MessageTree
          ? ExactLocaleShapeStrict<TShape[K], TActual[K]>
          : ExactLocaleShape<TShape[K]>
        : ExactLocaleShape<TShape[K]>
      : never;
} & {
  readonly [K in Exclude<keyof TActual, keyof TShape>]: never;
};

export interface I18nNamespace<
  TName extends string = string,
  TMessages extends MessageTree = MessageTree,
> {
  readonly name: TName;
  readonly zh: TMessages;
  readonly en: ExactLocaleShape<TMessages>;
}

/** Alias for domain/feature translation namespace definitions. */
export type TranslationNamespace<
  TName extends string = string,
  TMessages extends MessageTree = MessageTree,
> = I18nNamespace<TName, TMessages>;

/**
 * Extracts all dot-separated leaf message paths from a `MessageTree`.
 * Example: `{ common: { save: 'Save', nav: { home: 'Home' } } }` -> `'common.save' | 'common.nav.home'`.
 */
export type PathKeys<T extends MessageTree, Prefix extends string = ''> = {
  [K in Extract<keyof T, string>]: T[K] extends string
    ? Prefix extends ''
      ? K
      : `${Prefix}.${K}`
    : T[K] extends MessageTree
      ? PathKeys<T[K], Prefix extends '' ? K : `${Prefix}.${K}`>
      : never;
}[Extract<keyof T, string>];

/**
 * Resolves the literal leaf string type at a dot-separated path within `T`.
 */
export type MessageAtPath<
  T extends MessageTree,
  TPath extends string,
> = TPath extends `${infer Head}.${infer Tail}`
  ? Head extends keyof T
    ? T[Head] extends MessageTree
      ? MessageAtPath<T[Head], Tail>
      : never
    : never
  : TPath extends keyof T
    ? T[TPath] extends string
      ? T[TPath]
      : never
    : never;

type StripOpenEscaped<S extends string> = S extends `${infer Before}{{${infer After}`
  ? `${Before}${StripOpenEscaped<After>}`
  : S;

type StripCloseEscaped<S extends string> = S extends `${infer Before}}}${infer After}`
  ? `${Before}${StripCloseEscaped<After>}`
  : S;

type StripEscapedBraces<S extends string> = StripCloseEscaped<StripOpenEscaped<S>>;

type ExtractRawParamNames<S extends string> = S extends `${string}{${infer Param}}${infer Rest}`
  ? Param extends `${string}{${infer Inner}`
    ? ExtractRawParamNames<`{${Inner}}${Rest}`>
    : Param extends ''
      ? ExtractRawParamNames<Rest>
      : Param | ExtractRawParamNames<Rest>
  : never;

/**
 * Extracts placeholder parameter names from a template string literal while
 * ignoring escaped double braces (`{{literal}}`).
 */
export type ExtractParamNames<S extends string> = ExtractRawParamNames<StripEscapedBraces<S>>;

/** Primitive value accepted by `interpolate`. */
export type MessageParamValue = string | number;

/**
 * Typed parameter record inferred from a template string literal `S`:
 * - Template with placeholders (`'Hello {name}'`) -> `Readonly<Record<'name', MessageParamValue>>`
 * - Plain string literal (`'Save'`) -> `Readonly<Record<string, never>> | undefined`
 * - Widened `string` -> `Readonly<Record<string, MessageParamValue>> | undefined`
 */
export type MessageParams<S extends string> = string extends S
  ? Readonly<Record<string, MessageParamValue>> | undefined
  : [ExtractParamNames<S>] extends [never]
    ? Readonly<Record<string, never>> | undefined
    : Readonly<Record<ExtractParamNames<S>, MessageParamValue>>;

/**
 * Tuple of optional/required `[params, fallback]` call arguments derived from
 * a message template `S`. Supports widened `string` leaves cleanly alongside
 * strictly-typed literal templates.
 */
export type MessageCallArgs<S extends string> = string extends S
  ? [params?: Readonly<Record<string, MessageParamValue>>, fallback?: string]
  : [ExtractParamNames<S>] extends [never]
    ? [params?: Readonly<Record<string, never>>, fallback?: string]
    : [params: MessageParams<S>, fallback?: string];

/** Composed dictionary shape produced by `composeNamespaces`. */
export type ComposedMessages<TList extends readonly I18nNamespace<string, MessageTree>[]> = {
  readonly zh: { readonly [N in TList[number] as N['name']]: N['zh'] };
  readonly en: { readonly [N in TList[number] as N['name']]: N['en'] };
};

/**
 * Single-locale merged dictionary view for a list of namespaces.
 * Uses `ExactLocaleShape` so `zh` and `en` expose one unified structural type (`string` leaves)
 * while preserving exact property keys for direct access (`t.dashboard.totalMetric`).
 */
export type LocaleMessages<TList extends readonly I18nNamespace<string, MessageTree>[]> = {
  readonly [N in TList[number] as N['name']]: ExactLocaleShape<N['zh']>;
};
