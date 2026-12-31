"use client";

import { useLayoutEffect, useRef } from "react";
import type { CSSProperties, HTMLAttributes } from "react";
import { AnimatePresence, animate, motion, useIsPresent, useMotionValue, type HTMLMotionProps, type Transition } from "motion/react";
import { motionTokens, useEffectiveReducedMotion } from "../../motion.ts";
import styles from "./status-dot.module.css";

export type StatusDotStatus = "online" | "busy" | "away" | "degraded" | "offline";
export type StatusDotTone = "success" | "info" | "warning" | "danger" | "neutral";
export type StatusDotShape = "dot" | "ring" | "bar" | "moon" | "diamond";
export type StatusDotSize = "sm" | "md" | "lg";

export type StatusDotLabels = Partial<Record<StatusDotStatus, string>>;

export interface StatusDotProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  status: StatusDotStatus | (string & {});
  label?: string;
  labels?: StatusDotLabels;
  showLabel?: boolean;
  tone?: StatusDotTone;
  shape?: StatusDotShape;
  pulse?: boolean;
  size?: StatusDotSize;
  color?: string;
  announce?: boolean;
}

const presets: Record<StatusDotStatus, { label: string; tone: StatusDotTone; shape: StatusDotShape; pulse: boolean }> = {
  online: { label: "Online", tone: "success", shape: "dot", pulse: true },
  busy: { label: "Busy", tone: "danger", shape: "bar", pulse: false },
  away: { label: "Away", tone: "warning", shape: "moon", pulse: false },
  degraded: { label: "Degraded", tone: "warning", shape: "diamond", pulse: false },
  offline: { label: "Offline", tone: "neutral", shape: "ring", pulse: false },
};

function Swap(props: HTMLMotionProps<"span">) {
  const present = useIsPresent();
  return <motion.span {...props} aria-hidden={present ? undefined : true} />;
}

function Label({ text, reduced }: { text: string; reduced: boolean }) {
  const measure = useRef<HTMLSpanElement>(null);
  const measured = useRef<string | null>(null);
  const width = useMotionValue<number | "auto">("auto");
  useLayoutEffect(() => {
    const node = measure.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const current = node.textContent;
      const next = Math.ceil(entry.borderBoxSize?.[0]?.inlineSize ?? node.offsetWidth);
      if (next && !reduced && measured.current !== null && measured.current !== current) animate(width, next, motionTokens.spring.morph);
      else width.jump(next || "auto");
      measured.current = next ? current : null;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [reduced, width]);
  const enter: Transition = { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] };
  return (
    <motion.span className={styles.label} style={{ width }}>
      <span ref={measure} className={styles.measure} aria-hidden="true">{text}</span>
      <AnimatePresence mode="popLayout" initial={false}>
        <Swap
          key={text}
          className={styles.text}
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: "0.35em", filter: `blur(${motionTokens.blur.subtle}px)` }}
          animate={{ opacity: 1, y: "0em", filter: "blur(0px)" }}
          exit={reduced ? { opacity: 0, transition: { duration: motionTokens.duration.instant } } : { opacity: 0, y: "-0.35em", filter: `blur(${motionTokens.blur.subtle}px)`, transition: { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.standard] } }}
          transition={reduced ? { duration: motionTokens.duration.instant } : enter}
        >
          {text}
        </Swap>
      </AnimatePresence>
    </motion.span>
  );
}

const title = (value: string) => (value ? value.charAt(0).toUpperCase() + value.slice(1).replace(/[-_]+/g, " ") : value);

export function StatusDot({
  status,
  label,
  labels,
  showLabel = true,
  tone,
  shape,
  pulse,
  size = "md",
  color,
  announce = false,
  className,
  style,
  ...props
}: StatusDotProps) {
  const reduced = useEffectiveReducedMotion();
  const preset = presets[status as StatusDotStatus];
  const text = label ?? labels?.[status as StatusDotStatus] ?? preset?.label ?? title(status);
  const resolvedTone = tone ?? preset?.tone ?? "neutral";
  const resolvedShape = shape ?? preset?.shape ?? "dot";
  const live = pulse ?? preset?.pulse ?? false;
  const classes = [styles.root, styles[size], className].filter(Boolean).join(" ");
  return (
    <span
      {...props}
      className={classes}
      style={color ? ({ ...style, "--sd-color": color } as CSSProperties) : style}
      data-status={status}
      data-tone={resolvedTone}
      data-shape={resolvedShape}
      data-live={live || undefined}
      role={announce ? "status" : props.role}
      aria-live={announce ? "polite" : props["aria-live"]}
    >
      <span className={styles.mark} aria-hidden="true">
        <span className={styles.halo} />
        <span className={styles.dot}><span className={styles.bar} /><span className={styles.moon} /></span>
      </span>
      {showLabel ? <Label text={text} reduced={reduced} /> : <span className={styles.hidden}>{text}</span>}
    </span>
  );
}

export default StatusDot;
