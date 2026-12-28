import {
  createElement,
  useContext,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from 'react';
import { MotionConfig, MotionConfigContext, type Transition } from 'motion/react';
import { motionTokens } from './arc/motion-tokens.ts';

export { motionTokens };

const REDUCED_MOTION_MEDIA_QUERY = '(prefers-reduced-motion: reduce)';
const REDUCE_MOTION_ATTRIBUTE = 'data-reduce-motion';

type CubicBezierTuple = readonly [number, number, number, number];

function freezeBezier(curve: CubicBezierTuple): [number, number, number, number] {
  return Object.freeze([curve[0], curve[1], curve[2], curve[3]]) as unknown as [
    number,
    number,
    number,
    number,
  ];
}

export const MOTION_TRANSITIONS = Object.freeze({
  instant: Object.freeze({
    duration: motionTokens.duration.instant,
    ease: freezeBezier(motionTokens.ease.standard),
  }),
  fast: Object.freeze({
    duration: motionTokens.duration.fast,
    ease: freezeBezier(motionTokens.ease.standard),
  }),
  enter: Object.freeze({
    duration: motionTokens.duration.standard,
    ease: freezeBezier(motionTokens.ease.enter),
  }),
  exit: Object.freeze({
    duration: motionTokens.duration.exit,
    ease: freezeBezier(motionTokens.ease.exit),
  }),
  considered: Object.freeze({
    duration: motionTokens.duration.considered,
    ease: freezeBezier(motionTokens.ease.enter),
  }),
  snappySpring: Object.freeze({ ...motionTokens.spring.snappy }),
  smoothSpring: Object.freeze({ ...motionTokens.spring.smooth }),
  morphSpring: Object.freeze({ ...motionTokens.spring.morph }),
  none: Object.freeze({ duration: 0 }),
} as const satisfies Record<string, Transition>);

export type MotionTransitionName = keyof typeof MOTION_TRANSITIONS;

export const MOTION_PRESETS = Object.freeze({
  fadeIn: Object.freeze({
    initial: Object.freeze({ opacity: 0 }),
    animate: Object.freeze({ opacity: 1 }),
    exit: Object.freeze({ opacity: 0 }),
  }),
  slideUpSubtle: Object.freeze({
    initial: Object.freeze({ opacity: 0, y: 6 }),
    animate: Object.freeze({ opacity: 1, y: 0 }),
    exit: Object.freeze({ opacity: 0, y: -4 }),
  }),
  scalePopover: Object.freeze({
    initial: Object.freeze({ opacity: 0, scale: 0.98 }),
    animate: Object.freeze({ opacity: 1, scale: 1 }),
    exit: Object.freeze({ opacity: 0, scale: 0.98 }),
  }),
} as const);

export type MotionPresetName = keyof typeof MOTION_PRESETS;

function readOsReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return Boolean(window.matchMedia(REDUCED_MOTION_MEDIA_QUERY)?.matches);
  } catch {
    return false;
  }
}

function readDocumentReduceMotion(): boolean {
  if (typeof document === 'undefined' || !document.documentElement) {
    return false;
  }
  return document.documentElement.getAttribute(REDUCE_MOTION_ATTRIBUTE) === 'true';
}

function getExternalReducedMotionSnapshot(): boolean {
  return readOsReducedMotion() || readDocumentReduceMotion();
}

function getExternalReducedMotionServerSnapshot(): boolean {
  return false;
}

// Single shared ref-counted subscription for OS media query + :root[data-reduce-motion]
// so hundreds of mounted consumers share one MediaQueryList listener and one MutationObserver.
const storeListeners = new Set<() => void>();
let teardownExternalSources: (() => void) | null = null;

function notifyStoreListeners(): void {
  for (const listener of storeListeners) {
    listener();
  }
}

function attachExternalSources(): () => void {
  const cleanups: Array<() => void> = [];

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      const mq = window.matchMedia(REDUCED_MOTION_MEDIA_QUERY);
      if (mq) {
        const handleMediaChange = () => {
          notifyStoreListeners();
        };
        if (typeof mq.addEventListener === 'function') {
          mq.addEventListener('change', handleMediaChange);
          cleanups.push(() => {
            if (typeof mq.removeEventListener === 'function') {
              mq.removeEventListener('change', handleMediaChange);
            }
          });
        } else if (typeof mq.addListener === 'function') {
          mq.addListener(handleMediaChange);
          cleanups.push(() => {
            if (typeof mq.removeListener === 'function') {
              mq.removeListener(handleMediaChange);
            }
          });
        }
      }
    } catch {
      // Ignore non-standard or stubbed matchMedia failures.
    }
  }

  if (
    typeof document !== 'undefined' &&
    document.documentElement &&
    typeof MutationObserver !== 'undefined'
  ) {
    try {
      const observer = new MutationObserver(() => {
        notifyStoreListeners();
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [REDUCE_MOTION_ATTRIBUTE],
      });
      cleanups.push(() => {
        observer.disconnect();
      });
    } catch {
      // Ignore synthetic DOM environments where MutationObserver cannot observe fake nodes.
    }
  }

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}

function subscribeExternalReducedMotion(listener: () => void): () => void {
  if (storeListeners.size === 0) {
    teardownExternalSources = attachExternalSources();
  }
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
    if (storeListeners.size === 0 && teardownExternalSources) {
      const teardown = teardownExternalSources;
      teardownExternalSources = null;
      teardown();
    }
  };
}

/**
 * Unified reduced-motion hook honoring ALL THREE sources simultaneously:
 * 1. OS media query `(prefers-reduced-motion: reduce)`
 * 2. `<MotionConfig reducedMotion="always">` ancestor (via `MotionConfigContext`)
 * 3. Document attribute `:root[data-reduce-motion="true"]` (AppShell user preference)
 *
 * Uses `useSyncExternalStore` with `getServerSnapshot = () => false` to prevent
 * SSR/hydration mismatches while sharing one ref-counted media listener + observer.
 * Because `MotionConfigContext` defaults to `reducedMotion="never"` when no provider
 * is mounted, OS media query and `:root[data-reduce-motion="true"]` remain fail-safe
 * honored even under `"never"` or without an enclosing `<MotionConfig>`.
 */
export function useEffectiveReducedMotion(): boolean {
  const { reducedMotion: configReducedMotion } = useContext(MotionConfigContext);
  const externalReduced = useSyncExternalStore(
    subscribeExternalReducedMotion,
    getExternalReducedMotionSnapshot,
    getExternalReducedMotionServerSnapshot,
  );
  return externalReduced || configReducedMotion === 'always';
}

/**
 * Returns `MOTION_TRANSITIONS.none` when reduced motion is active via any source,
 * otherwise returns the provided `transition` unchanged.
 */
export function useSafeTransition(transition: Transition): Transition {
  const reduced = useEffectiveReducedMotion();
  return reduced ? MOTION_TRANSITIONS.none : transition;
}

export interface MotionRootProps {
  readonly reduceMotion?: boolean;
  readonly children?: ReactNode;
}

/**
 * Root wrapper binding an application's user reduce-motion preference to
 * `<MotionConfig reducedMotion={reduceMotion ? 'always' : 'user'}>`, while
 * monotonically preserving an ancestor `<MotionConfig reducedMotion="always">`.
 */
export function MotionRoot({ reduceMotion = false, children }: MotionRootProps): ReactElement {
  const { reducedMotion: parentReducedMotion } = useContext(MotionConfigContext);
  const resolvedReducedMotion =
    reduceMotion || parentReducedMotion === 'always' ? 'always' : 'user';
  return createElement(
    MotionConfig,
    { reducedMotion: resolvedReducedMotion },
    children,
  );
}
