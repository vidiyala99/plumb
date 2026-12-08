// The one empty state for a page with no data (owner 22:51): what is missing, one line on what fills it, and the
// way to fill it. Usage: <EmptyState title="No incidents yet">Incidents open when a connected channel drops.</EmptyState>
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import "./EmptyState.css";

export default function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <section className="empty-src" aria-label={title}>
      <h2>{title}</h2>
      {children ? <p>{children}</p> : null}
      <Link className="btn primary" to="/sources">Connect a source</Link>
    </section>
  );
}
