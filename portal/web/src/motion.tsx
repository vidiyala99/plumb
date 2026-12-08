// The portal's motion vocabulary (briefs/react-style.md). Every piece explains a change: a route, a first paint, an
// expand, a number. Under prefers-reduced-motion nothing moves (no y offsets, instant expand); opacity fades stay.
import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { AnimatePresence, animate, motion, useReducedMotion } from "motion/react";
import { useLocation } from "react-router-dom";

export const EASE = [0.23, 1, 0.32, 1] as const;

// Route change: the new page settles up 6px while the old one fades out fast. Keyed by path only, so a filter or
// page change (search params) never replays it.
export function PageTransition({ children }: { children: ReactNode }) {
  const { pathname } = useLocation(), y = useReducedMotion() ? 0 : 6;
  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div key={pathname}
        initial={{ opacity: 0, y }}
        animate={{ opacity: 1, y: 0, transition: { duration: 0.2, ease: EASE } }}
        exit={{ opacity: 0, transition: { duration: 0.1 } }}>
        {children}
      </motion.div>
    </AnimatePresence>
  );
}

// First paint only: a page's top blocks cascade in once per route per session, never on later renders.
const seen = new Set<string>();
type Tag = "div" | "section" | "p" | "article" | "ol" | "ul" | "li";
type Props = { children?: ReactNode; className?: string; as?: Tag; id?: string; style?: CSSProperties; "aria-labelledby"?: string; "aria-label"?: string };
export function Stagger({ children, as = "div", ...rest }: Props) {
  const { pathname } = useLocation();
  const first = useRef(!seen.has(pathname)).current;
  useEffect(() => { seen.add(pathname); }, [pathname]);
  const M = motion[as] as typeof motion.div;
  return (
    <M {...rest} initial={first ? "hidden" : false} animate="shown"
      variants={{ hidden: {}, shown: { transition: { staggerChildren: 0.04 } } }}>
      {children}
    </M>
  );
}
export function StaggerItem({ children, as = "div", ...rest }: Props) {
  const M = motion[as] as typeof motion.div, y = useReducedMotion() ? 0 : 8;
  return (
    <M {...rest} variants={{ hidden: { opacity: 0, y }, shown: { opacity: 1, y: 0, transition: { duration: 0.32, ease: EASE } } }}>
      {children}
    </M>
  );
}

// Expand and collapse: height 0 <-> auto with opacity; motion retargets if toggled mid-way (interruptible).
export function Expand({ open, children, className }: { open: boolean; children: ReactNode; className?: string }) {
  const k = useReducedMotion() ? 0 : 1; // reduced motion: the panel appears and goes at once, no height change to watch
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div className={className} style={{ overflow: "hidden" }}
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1, transition: { duration: 0.22 * k, ease: EASE } }}
          exit={{ height: 0, opacity: 0, transition: { duration: 0.16 * k, ease: EASE } }}>
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// A number that changes with filters tweens from its old value; the first value and reduced motion show at once.
export function Num({ value, format = (n: number) => String(Math.round(n)) }: { value: number; format?: (n: number) => string }) {
  const ref = useRef<HTMLSpanElement>(null), prev = useRef(value), reduce = useReducedMotion();
  useEffect(() => {
    const el = ref.current, from = prev.current;
    prev.current = value;
    if (!el || reduce || from === value) { if (el) el.textContent = format(value); return; }
    const c = animate(from, value, { duration: 0.3, ease: EASE, onUpdate: (v) => { el.textContent = format(v); } });
    return () => c.stop();
  }, [value]);
  return <span ref={ref}>{format(value)}</span>;
}
