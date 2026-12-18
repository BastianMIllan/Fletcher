"use client";

import { useState, useCallback, useEffect, type SyntheticEvent } from "react";
import type { CcListing, CcPage, CcFilters } from "@/lib/cc-market";
import { CC_CATEGORIES, GRADING_COMPANIES, GRADES, LANGUAGES, ccThumb, memberToCcListing } from "@/lib/cc-market";
import { ripLiveConfig, fetchMemberListings } from "@/lib/rip-live";
import UsdcLogo from "./UsdcLogo";
import CcCardModal from "./CcCardModal";

const money = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });

// Category tab = brand wordmark.
const LOGOS: Record<string, string> = {
  Pokemon: "/logo-pokemon.png",
  "One Piece": "/logo-onepiece.png",
  Sports: "/logo-sports.png",
};

// Source tabs: where the listing lives.
type SrcKey = "all" | "scalpers" | "cc";
const SOURCES: { key: SrcKey; label: string; logo?: string; emoji?: string }[] = [
  { key: "all", label: "All", emoji: "🌐" },
  { key: "scalpers", label: "FLETCHER", logo: "/scalper-logo.png" },
  { key: "cc", label: "Collector Crypt", logo: "/logo-cc.svg" },
];

const EMPTY: CcFilters = {};
const countFilters = (f: CcFilters) =>
  [f.gradingCompany, f.grade, f.language, f.yearMin, f.yearMax].filter(Boolean).length;

function imgFallback(e: SyntheticEvent<HTMLImageElement>, raw: string) {
  const t = e.currentTarget;
  if (raw && t.src !== raw) t.src = raw; // weserv failed → raw Arweave
}

export default function CcMarketGrid({
  initial,
  initialCategory,
  members,
}: {
  initial: CcPage;
  initialCategory: string;
  members: CcListing[];
}) {
  const [category, setCategory] = useState(initialCategory);
  const [src, setSrc] = useState<SrcKey>("all");
  const [listings, setListings] = useState<CcListing[]>(initial.listings);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(initial.totalPages);
  const [total, setTotal] = useState(initial.total);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [sel, setSel] = useState<CcListing | null>(null);
  const [filters, setFilters] = useState<CcFilters>(EMPTY);
  const [timer, setTimer] = useState<ReturnType<typeof setTimeout> | null>(null);
  // Price sort — CLIENT-side over what's loaded (CC's API has no server-side price sort:
  // every orderBy/sortBy variant returns 0 results, probed live 2026-06-10). Member listings
  // are always fully loaded, so their sort is complete.
  const [sort, setSort] = useState<"" | "asc" | "desc">("");

  // FRESH member listings on mount: the server prop is ISR-cached (up to ~2 min stale), which
  // made a just-listed card invisible. The worker read is the live source of truth.
  const [memberLive, setMemberLive] = useState<CcListing[]>(members);
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    void fetchMemberListings(cfg.workerUrl).then((ls) => setMemberLive(ls.map(memberToCcListing)));
  }, [members]);

  const load = useCallback(async (cat: string, pg: number, q: string, flt: CcFilters, append: boolean) => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ category: cat, page: String(pg) });
      if (q) qs.set("search", q);
      if (flt.gradingCompany) qs.set("gradingCompany", flt.gradingCompany);
      if (flt.grade) qs.set("grade", flt.grade);
      if (flt.language) qs.set("language", flt.language);
      if (flt.yearMin) qs.set("yearMin", flt.yearMin);
      if (flt.yearMax) qs.set("yearMax", flt.yearMax);
      const res = await fetch(`/api/cc-market?${qs.toString()}`);
      const data: CcPage = await res.json();
      setListings((prev) => {
        if (!append) return data.listings;
        const seen = new Set(prev.map((l) => l.id));
        return [...prev, ...data.listings.filter((l) => !seen.has(l.id))];
      });
      setTotalPages(data.totalPages);
      setTotal(data.total);
      setPage(pg);
    } catch {
      if (!append) setListings([]);
    } finally {
      setLoading(false);
    }
  }, []);

  const debouncedLoad = (cat: string, q: string, flt: CcFilters, ms: number) => {
    if (timer) clearTimeout(timer);
    setTimer(setTimeout(() => load(cat, 1, q.trim(), flt, false), ms));
  };

  const pickCategory = (cat: string) => {
    if (cat === category) return;
    setCategory(cat);
    setSearch("");
    load(cat, 1, "", filters, false);
  };

  const onSearch = (q: string) => {
    setSearch(q);
    debouncedLoad(category, q, filters, 350);
  };

  const setFilter = (k: keyof CcFilters, v: string) => {
    const next = { ...filters, [k]: v };
    setFilters(next);
    debouncedLoad(category, search, next, 280);
  };

  const clearFilters = () => {
    setFilters(EMPTY);
    load(category, 1, search.trim(), EMPTY, false);
  };

  const active = countFilters(filters);
  // CC and FLETCHER are SEPARATE inventories — CC cards never show under FLETCHER, and vice
  // versa. Members are filtered to the active category (gacha pulls are Pokémon).
  const catMembers = memberLive.filter((m) => m.category === category);
  const pool = src === "cc" ? listings : src === "scalpers" ? catMembers : [...catMembers, ...listings];
  const shown = sort ? [...pool].sort((a, b) => (sort === "asc" ? a.buyUsd - b.buyUsd : b.buyUsd - a.buyUsd)) : pool;
  const countLabel =
    src === "scalpers"
      ? `${catMembers.length} member resale${catMembers.length === 1 ? "" : "s"}`
      : total
        ? `${money(total)} listed`
        : loading
          ? "Loading…"
          : "";

  return (
    <>
      <div className="cc-bar">
        <div className="cc-tabs">
          {CC_CATEGORIES.map((c) => (
            <button
              key={c}
              className={`cc-tab ${category === c ? "active" : ""}`}
              onClick={() => pickCategory(c)}
              aria-label={c}
            >
              {LOGOS[c] ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={LOGOS[c]} alt={c} />
              ) : (
                c
              )}
            </button>
          ))}
        </div>

        <span className="cc-divider" />

        <div className="cc-srcs">
          {SOURCES.map((s) => (
            <button key={s.key} className={`cc-srctab ${src === s.key ? "active" : ""}`} onClick={() => setSrc(s.key)}>
              {s.logo ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img className="cc-srctab-logo" src={s.logo} alt="" />
              ) : (
                <span className="cc-srctab-emoji">{s.emoji}</span>
              )}
              {s.label}
            </button>
          ))}
        </div>

        <span className="cc-count">{countLabel}</span>
      </div>

      <div className="cc-filters">
        <input
          className="cc-search"
          placeholder={`Search ${category}…`}
          value={search}
          onChange={(e) => onSearch(e.target.value)}
        />
        <select className="cc-fsel" value={filters.gradingCompany ?? ""} onChange={(e) => setFilter("gradingCompany", e.target.value)}>
          <option value="">Any grader</option>
          {GRADING_COMPANIES.map((g) => (
            <option key={g} value={g}>
              {g}
            </option>
          ))}
        </select>
        <select className="cc-fsel" value={filters.grade ?? ""} onChange={(e) => setFilter("grade", e.target.value)}>
          <option value="">Any grade</option>
          {GRADES.map((g) => (
            <option key={g.value} value={g.value}>
              {g.label}
            </option>
          ))}
        </select>
        <select className="cc-fsel" value={filters.language ?? ""} onChange={(e) => setFilter("language", e.target.value)}>
          <option value="">Any language</option>
          {LANGUAGES.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
        <select className="cc-fsel" value={sort} onChange={(e) => setSort(e.target.value as "" | "asc" | "desc")}>
          <option value="">Sort: featured</option>
          <option value="asc">Price: low → high</option>
          <option value="desc">Price: high → low</option>
        </select>
        <div className="cc-fyear">
          <input
            className="cc-finput"
            inputMode="numeric"
            placeholder="Year from"
            value={filters.yearMin ?? ""}
            onChange={(e) => setFilter("yearMin", e.target.value.replace(/[^0-9]/g, ""))}
          />
          <span className="cc-fdash">–</span>
          <input
            className="cc-finput"
            inputMode="numeric"
            placeholder="Year to"
            value={filters.yearMax ?? ""}
            onChange={(e) => setFilter("yearMax", e.target.value.replace(/[^0-9]/g, ""))}
          />
        </div>
        {active > 0 && (
          <button className="cc-fclear" onClick={clearFilters}>
            Clear
          </button>
        )}
      </div>

      <div className="pool-grid">
        {shown.map((l) => (
          <div className="gcard mkt-card" key={l.id}>
            <div className="gcard-img">
              {l.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={ccThumb(l.image, 380)}
                  alt={l.name}
                  loading="lazy"
                  decoding="async"
                  onError={(e) => imgFallback(e, l.image)}
                />
              ) : (
                <div className="gcard-ph">🃏</div>
              )}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                className={`cc-src ${l.source === "scalpers" ? "cc-src-ours" : ""}`}
                src={l.source === "scalpers" ? "/scalper-logo.png" : "/logo-cc.svg"}
                alt={l.source === "scalpers" ? "FLETCHER member resale" : "Listed on Collector Crypt"}
                title={l.source === "scalpers" ? "FLETCHER member resale" : "Listed on Collector Crypt"}
              />
            </div>
            <div className="gcard-body">
              <div className="gcard-name" title={l.name}>
                {l.name}
              </div>
              <div className="gcard-meta">
                <div>
                  <span className="gcard-lbl">Buy</span>
                  <span className="gcard-val">
                    <UsdcLogo size={14} />
                    {money(l.buyUsd)}
                  </span>
                </div>
                <div className="gcard-right">
                  <span className="gcard-lbl">Grade</span>
                  <span className="gcard-val">{l.grade}</span>
                </div>
              </div>
              <button className="sc-btn-primary mkt-btn cc-buy" onClick={() => setSel(l)}>
                View
              </button>
            </div>
          </div>
        ))}
      </div>

      {shown.length === 0 && !loading && (
        <div className="sc-panel center" style={{ padding: "48px 20px" }}>
          <div className="dim">
            {src === "scalpers"
              ? "No member listings yet — cards FLETCHER members list from their inventory show up here."
              : `No ${category} listings${search ? ` for “${search}”` : ""} match${active ? " these filters" : ""}.`}
          </div>
        </div>
      )}

      {src !== "scalpers" && page < totalPages && (
        <div className="cc-more">
          <button className="sc-btn" disabled={loading} onClick={() => load(category, page + 1, search.trim(), filters, true)}>
            {loading ? "Loading…" : "Load more"}
          </button>
        </div>
      )}

      {sel && <CcCardModal listing={sel} onClose={() => setSel(null)} />}
    </>
  );
}
