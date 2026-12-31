"use client";

import { useId, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { motion } from "motion/react";
import type { TargetAndTransition, Variants } from "motion/react";
import { motionTokens, useEffectiveReducedMotion } from "../../motion.ts";
import styles from "./accordion.module.css";

export interface AccordionItem {
  id?: string;
  title: string;
  content: ReactNode;
  disabled?: boolean;
}

export interface AccordionLabels {
  /** Optional accessible label on the accordion root container. */
  regionLabel?: string;
}

export interface AccordionProps {
  items: AccordionItem[];
  defaultOpen?: number;
  /** Controlled open item key (index string or item.id) for single-open mode. */
  value?: string;
  onValueChange?: (value: string) => void;
  /** Allow multiple items to be open at once. Defaults to false. */
  multiple?: boolean;
  /** "lg" suits page-level FAQs: questions at the large text size, answers at body size. */
  size?: "md" | "lg";
  labels?: AccordionLabels;
  className?: string;
}

const panelOpen: TargetAndTransition = { height: "auto", opacity: 1, visibility: "visible" };
const panelClosed: TargetAndTransition = { height: 0, opacity: 0, transitionEnd: { visibility: "hidden" } };
const contentOpen: TargetAndTransition = { y: 0, filter: "blur(0px)", transitionEnd: { filter: "none" } };
const contentClosed: TargetAndTransition = { y: -6, filter: `blur(${motionTokens.blur.subtle}px)` };
const panelMotion: Variants = {
  open: { ...panelOpen, transition: { height: motionTokens.spring.smooth, opacity: { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] } } },
  closed: { ...panelClosed, transition: { height: motionTokens.spring.smooth, opacity: { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.standard] } } },
};
const contentMotion: Variants = {
  open: { ...contentOpen, transition: { y: motionTokens.spring.smooth, filter: { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] } } },
  closed: { ...contentClosed, transition: { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.standard] } },
};
const panelStill: Variants = { open: { ...panelOpen, transition: { duration: 0 } }, closed: { ...panelClosed, transition: { duration: 0 } } };
const contentStill: Variants = { open: { ...contentOpen, transition: { duration: 0 } }, closed: { ...contentClosed, transition: { duration: 0 } } };

export function Accordion({
  items,
  defaultOpen = 0,
  value,
  onValueChange,
  multiple = false,
  size = "md",
  labels,
  className,
}: AccordionProps) {
  const uid = useId();
  const reduced = useEffectiveReducedMotion();
  const triggersRef = useRef<(HTMLButtonElement | null)[]>([]);
  const keyOf = (item: AccordionItem, index: number) => item.id ?? String(index);

  const initialSingle = defaultOpen >= 0 && defaultOpen < items.length ? keyOf(items[defaultOpen]!, defaultOpen) : "";
  const [openSingle, setOpenSingle] = useState(initialSingle);
  const [openMulti, setOpenMulti] = useState<string[]>(() => (initialSingle ? [initialSingle] : []));

  const activeSingle = value !== undefined ? value : openSingle;
  const isOpen = (key: string) => (multiple ? openMulti.includes(key) : activeSingle === key);

  function toggle(key: string) {
    if (multiple) {
      setOpenMulti((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
      return;
    }
    const next = activeSingle === key ? "" : key;
    if (value === undefined) setOpenSingle(next);
    onValueChange?.(next);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const enabled = triggersRef.current.map((btn, i) => (btn && !btn.disabled ? i : -1)).filter((i) => i >= 0);
    if (!enabled.length) return;
    const pos = enabled.indexOf(index);
    let targetIdx: number | undefined;
    if (event.key === "ArrowDown") targetIdx = enabled[(pos + 1) % enabled.length];
    else if (event.key === "ArrowUp") targetIdx = enabled[(pos - 1 + enabled.length) % enabled.length];
    else if (event.key === "Home") targetIdx = enabled[0];
    else if (event.key === "End") targetIdx = enabled[enabled.length - 1];
    if (targetIdx !== undefined) {
      event.preventDefault();
      triggersRef.current[targetIdx]?.focus();
    }
  }

  return (
    <div
      className={[styles.accordion, size === "lg" ? styles.lg : "", className].filter(Boolean).join(" ")}
      aria-label={labels?.regionLabel}
      data-orientation="vertical"
    >
      {items.map((item, index) => {
        const key = keyOf(item, index);
        const open = isOpen(key);
        const triggerId = `${uid}-trigger-${index}`;
        const panelId = `${uid}-panel-${index}`;
        const state = open ? "open" : "closed";
        return (
          <div className={styles.item} key={key} data-state={state}>
            <h3 className={styles.header}>
              <button
                ref={(node) => { triggersRef.current[index] = node; }}
                id={triggerId}
                type="button"
                disabled={item.disabled}
                aria-expanded={open}
                aria-controls={panelId}
                data-state={state}
                className={styles.trigger}
                onClick={() => toggle(key)}
                onKeyDown={(event) => handleKeyDown(event, index)}
              >
                <span>{item.title}</span>
                <motion.span
                  className={styles.icon}
                  initial={false}
                  animate={{ rotate: open ? 180 : 0 }}
                  transition={reduced ? { duration: 0 } : motionTokens.spring.snappy}
                >
                  <ChevronDown width={17} height={17} aria-hidden="true" />
                </motion.span>
              </button>
            </h3>
            <motion.div
              id={panelId}
              role="region"
              aria-labelledby={triggerId}
              data-state={state}
              aria-hidden={!open}
              className={styles.panel}
              initial={false}
              animate={state}
              variants={reduced ? panelStill : panelMotion}
            >
              <motion.div className={styles.panelInner} variants={reduced ? contentStill : contentMotion}>
                {item.content}
              </motion.div>
            </motion.div>
          </div>
        );
      })}
    </div>
  );
}

export default Accordion;
