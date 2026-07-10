"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

export type DocSection = { id: string; label: string; group: string };

export default function DocsShell({
  sections,
  children,
}: {
  sections: DocSection[];
  children: ReactNode;
}) {
  const [active, setActive] = useState(sections[0]?.id ?? "");
  const clicked = useRef<{ id: string; at: number } | null>(null);

  useEffect(() => {
    const els = sections
      .map((s) => document.getElementById(s.id))
      .filter((el): el is HTMLElement => Boolean(el));

    const pick = () => {
      // honor a recent click for a moment so the highlight doesn't fight the scroll
      const c = clicked.current;
      if (c && performance.now() - c.at < 600) return;

      const line = 140; // px from top that counts as "current"
      let current = els[0]?.id ?? "";
      for (const el of els) {
        if (el.getBoundingClientRect().top - line <= 0) current = el.id;
        else break;
      }
      setActive(current);
    };

    pick();
    window.addEventListener("scroll", pick, { passive: true });
    window.addEventListener("resize", pick);
    return () => {
      window.removeEventListener("scroll", pick);
      window.removeEventListener("resize", pick);
    };
  }, [sections]);

  const onNav = (id: string) => {
    clicked.current = { id, at: performance.now() };
    setActive(id);
  };

  // one group per rail: Concepts on the left, Reference on the right
  const groups: string[] = [];
  for (const s of sections) if (!groups.includes(s.group)) groups.push(s.group);
  const [leftGroup, rightGroup] = groups;

  const railGroup = (group: string) => (
    <div className="doc-side-grp">
      <div className="doc-side-h">{group}</div>
      <nav>
        {sections
          .filter((s) => s.group === group)
          .map((s) => (
            <a
              key={s.id}
              href={`#${s.id}`}
              className={active === s.id ? "active" : ""}
              onClick={() => onNav(s.id)}
            >
              {s.label}
            </a>
          ))}
      </nav>
    </div>
  );

  return (
    <div className="doc-wrap doc-layout">
      <aside className="doc-side doc-side-l">{leftGroup && railGroup(leftGroup)}</aside>

      <main className="doc-body">{children}</main>

      <aside className="doc-side doc-side-r">{rightGroup && railGroup(rightGroup)}</aside>
    </div>
  );
}
