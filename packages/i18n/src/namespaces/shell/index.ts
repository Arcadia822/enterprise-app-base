import { composeNamespaces, defineNamespace, type ExactLocaleShape } from '../../index.ts';
import {
  SHELL_MESSAGES_EN,
  shellAuthEn,
  shellCommonEn,
  shellDisplayMenuEn,
  shellFilterBarEn,
  shellPermissionsEn,
  shellSettingsEn,
  shellStatusEn,
} from './en.ts';
import {
  SHELL_MESSAGES_ZH,
  shellAuthZh,
  shellCommonZh,
  shellDisplayMenuZh,
  shellFilterBarZh,
  shellPermissionsZh,
  shellSettingsZh,
  shellStatusZh,
} from './zh.ts';

export const shellCommonNamespace = defineNamespace({
  name: 'common',
  zh: shellCommonZh,
  en: shellCommonEn,
});

export const shellAuthNamespace = defineNamespace({
  name: 'auth',
  zh: shellAuthZh,
  en: shellAuthEn,
});

export const shellSettingsNamespace = defineNamespace({
  name: 'settings',
  zh: shellSettingsZh,
  en: shellSettingsEn,
});

export const shellPermissionsNamespace = defineNamespace({
  name: 'permissions',
  zh: shellPermissionsZh,
  en: shellPermissionsEn,
});

export const shellFilterBarNamespace = defineNamespace({
  name: 'filterBar',
  zh: shellFilterBarZh,
  en: shellFilterBarEn,
});

export const shellDisplayMenuNamespace = defineNamespace({
  name: 'displayMenu',
  zh: shellDisplayMenuZh,
  en: shellDisplayMenuEn,
});

export const shellStatusNamespace = defineNamespace({
  name: 'status',
  zh: shellStatusZh,
  en: shellStatusEn,
});

export const SHELL_NAMESPACES = Object.freeze([
  shellCommonNamespace,
  shellAuthNamespace,
  shellSettingsNamespace,
  shellPermissionsNamespace,
  shellFilterBarNamespace,
  shellDisplayMenuNamespace,
  shellStatusNamespace,
] as const);

export const SHELL_MESSAGES = composeNamespaces(SHELL_NAMESPACES);

export type ShellMessages = ExactLocaleShape<typeof SHELL_MESSAGES.zh>;
export type ShellNamespaceName = (typeof SHELL_NAMESPACES)[number]['name'];

export {
  SHELL_MESSAGES_EN,
  SHELL_MESSAGES_ZH,
  shellAuthEn,
  shellAuthZh,
  shellCommonEn,
  shellCommonZh,
  shellDisplayMenuEn,
  shellDisplayMenuZh,
  shellFilterBarEn,
  shellFilterBarZh,
  shellPermissionsEn,
  shellPermissionsZh,
  shellSettingsEn,
  shellSettingsZh,
  shellStatusEn,
  shellStatusZh,
};
