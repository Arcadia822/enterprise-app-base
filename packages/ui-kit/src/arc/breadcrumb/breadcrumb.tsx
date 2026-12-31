"use client";

import type { MouseEvent } from "react";
import { ChevronRight } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { ArcLink } from "../lib/arc-provider";
import { motionTokens, useEffectiveReducedMotion } from "../../motion.ts";
import styles from "./breadcrumb.module.css";

export interface BreadcrumbItem {
  label: string;
  href?: string;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
}

export interface BreadcrumbProps {
  items: BreadcrumbItem[];
  ariaLabel?: string;
  className?: string;
}

export function Breadcrumb({ items, ariaLabel = "Breadcrumb", className }: BreadcrumbProps) {
  const reduced = useEffectiveReducedMotion();
  const still = { duration: 0 };
  const path = items.map((item) => item.label).join("/");
  return (
    <nav aria-label={ariaLabel} className={className}>
      <ol className={styles.list}>
        <AnimatePresence mode="popLayout" initial={false}>
          {items.map((item, index) => {
            const current = index === items.length - 1;
            return (
              <motion.li
                key={`${item.label}-${index}`}
                layout={reduced ? false : "position"}
                layoutDependency={path}
                initial={reduced ? false : { opacity: 0, x: -8, filter: `blur(${motionTokens.blur.subtle}px)` }}
                animate={{ opacity: 1, x: 0, filter: "blur(0px)" }}
                exit={reduced ? { opacity: 0, transition: still } : { opacity: 0, x: -4, filter: `blur(${motionTokens.blur.subtle}px)`, transition: { duration: motionTokens.duration.instant, ease: [...motionTokens.ease.standard] } }}
                transition={reduced ? still : { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter], layout: motionTokens.spring.smooth }}
              >
                {index > 0 && <ChevronRight width={14} height={14} aria-hidden="true" />}
                {!current && item.href ? (
                  <ArcLink href={item.href} data-label={item.label} onClick={item.onClick}>{item.label}</ArcLink>
                ) : !current && item.onClick ? (
                  <button type="button" data-label={item.label} onClick={item.onClick}>{item.label}</button>
                ) : (
                  <span aria-current={current ? "page" : undefined} data-label={item.label}>{item.label}</span>
                )}
              </motion.li>
            );
          })}
        </AnimatePresence>
      </ol>
    </nav>
  );
}

export default Breadcrumb;
