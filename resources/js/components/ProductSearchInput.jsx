import React, {
  useState,
  useEffect,
  useRef,
  forwardRef,
  useImperativeHandle,
  useMemo,
  useCallback,
  memo,
} from "react";
import axios from "axios";
import { createPortal } from "react-dom";
import {
  MagnifyingGlassIcon,
  CubeIcon,
  TagIcon,
  XMarkIcon,
} from "@heroicons/react/24/solid";
import { scheduleSearchFocus } from "@/utils/searchModalFocus.js";
import {
  PICKER_PAGE_SIZE,
  filterPickerProducts,
  productIndex,
  normalizeQuery,
} from "@/utils/productSearchCore.js";

// One shared formatter: Number#toLocaleString per cell per render was a
// measurable slice of the old multi-thousand-row picker paint.
const NUM_FMT = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const numFmt = (v) => {
  if (v === null || v === undefined || v === "") return "—";
  const n = Number(v);
  return Number.isFinite(n) ? NUM_FMT.format(n) : "—";
};
const getPackSize = (p) => p?.pack_size ?? p?.packSize ?? p?.packsize ?? "";
const getSupplierName = (p) => p?.supplier?.name || p?.supplier_name || "";
const getBrandName = (p) => p?.brand?.name || p?.brand_name || "";
const getQuantity = (p) => p?.quantity ?? p?.current_quantity ?? null;
const getMargin = (p) => p?.margin ?? p?.margin_percentage ?? p?.marginPercent ?? null;
const getAvgPrice = (p) => p?.avg_price ?? p?.average_price ?? p?.avgPrice ?? null;

const ProductSearchInput = forwardRef(
  ({ value, onChange, products, onRefreshProducts, onKeyDown: onKeyDownProp, className = "" }, ref) => {
    const [display, setDisplay] = useState("");
    const [selectedProduct, setSelectedProduct] = useState(null);
    const [isOpen, setIsOpen] = useState(false);
    const [search, setSearch] = useState("");
    const [highlightIndex, setHighlightIndex] = useState(0);
    const [isInvalidInput, setIsInvalidInput] = useState(false);

    const triggerRef = useRef(null);
    const searchRef = useRef(null);
    const listRef = useRef(null);
    const rowRefs = useRef([]);
    const modalRef = useRef(null); // anchored dropdown element
    const suppressOpenRef = useRef(false);
    const [anchor, setAnchor] = useState(null);

    // Anchored dropdown geometry: opens directly under the product
    // cell (flips above near the viewport bottom), never covers the
    // whole page, no backdrop. Width is generous for price columns
    // but capped so the invoice + summary stay visible beside it.
    const measureAnchor = useCallback(() => {
      const el = triggerRef.current;
      if (!el || typeof window === "undefined") return;
      const r = el.getBoundingClientRect();
      const width = Math.min(Math.max(r.width * 1.9, 540), 760, window.innerWidth - 16);
      const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
      const spaceBelow = window.innerHeight - r.bottom - 12;
      const spaceAbove = r.top - 12;
      const openUp = spaceBelow < 320 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(240, Math.min(460, openUp ? spaceAbove : spaceBelow));
      setAnchor({ left, width, maxHeight,
        top: openUp ? undefined : r.bottom + 6,
        bottom: openUp ? window.innerHeight - r.top + 6 : undefined,
        openUp });
    }, []);

    const debounceRef = useRef(null);
    const [internalProducts, setInternalProducts] = useState(null);

    const effectiveRefreshProducts = useMemo(() => {
      if (typeof onRefreshProducts === "function") {
        return onRefreshProducts;
      }
      return async (q = "") => {
        try {
          const { data } = await axios.get("/api/products/search", {
            params: { q: q || "", limit: 50 },
          });
          const list = Array.isArray(data?.data)
            ? data.data
            : Array.isArray(data)
            ? data
            : [];
          setInternalProducts(list);
        } catch {
          // ignore
        }
      };
    }, [onRefreshProducts]);

    const items = useMemo(() => {
      if (typeof onRefreshProducts !== "function" && Array.isArray(internalProducts)) {
        return internalProducts;
      }
      if (Array.isArray(products)) return products;
      if (products && Array.isArray(products.data)) return products.data;
      return Array.isArray(internalProducts) ? internalProducts : [];
    }, [products, internalProducts, onRefreshProducts]);

    // Clear refs when results change
    useEffect(() => {
      rowRefs.current = [];
    }, [items.length]);

    // Sync display + selectedProduct from value
    useEffect(() => {
      if (!value) {
        setDisplay("");
        setSelectedProduct(null);
        return;
      }
      if (typeof value === "object") {
        const objName = value?.name || value?.product_name || "";
        if (objName) {
          setDisplay(objName);
          setSelectedProduct(value);
          return;
        }
        const selected = productIndex(items).get(String(value?.id));
        if (selected) {
          setDisplay(selected.name || "");
          setSelectedProduct(selected);
        }
        return;
      }
      const selected = productIndex(items).get(String(value));
      if (selected) {
        setDisplay(selected.name || "");
        setSelectedProduct(selected);
      }
    }, [value, items]);

    useImperativeHandle(ref, () => ({
      focus: () => triggerRef.current?.focus(),
      refresh: () => effectiveRefreshProducts?.(search, { force: true }),
      openMenu: () => openModal(),
      closeMenu: () => closeModal(),
    }));

    // Mirror of isOpen for event handlers that fire before React
    // commits (trigger focus/click, parent focus retries): opening
    // an already-open picker must never reset the search text or
    // blur the search field the cashier is typing in.
    const isOpenRef = useRef(false);
    const typedRef = useRef(false);

    // Listen for global close event (e.g. when resuming invoice drafts)
    useEffect(() => {
      const handleClose = () => {
        isOpenRef.current = false;
        setIsOpen(false);
      };
      window.addEventListener("product-search:close", handleClose);
      return () => window.removeEventListener("product-search:close", handleClose);
    }, []);

    const openModal = (seedChar) => {
      if (suppressOpenRef.current) return;
      if (typeof window !== "undefined" && window.__isResumingInvoiceDraft) {
        return;
      }
      const seed =
        typeof seedChar === "string" && seedChar.length === 1 ? seedChar : null;
      if (isOpenRef.current) {
        // Already open (trigger re-focused behind the modal by a
        // parent focus retry, or click after focus): keep the
        // search text and the search field's focus. A seed char
        // typed on the trigger still lands in the search.
        triggerRef.current?.blur?.();
        if (seed) {
          typedRef.current = true;
          setSearch((prev) => (prev + seed).toLowerCase());
        }
        return;
      }
      isOpenRef.current = true;
      typedRef.current = Boolean(seed);
      measureAnchor();
      setIsOpen(true);
      setHighlightIndex(0);
      setSearch(seed ? (search + seed).toLowerCase() : display || "");
    };
    const closeModal = (refocus = false) => {
      isOpenRef.current = false;
      setIsOpen(false);
      if (refocus) {
        suppressOpenRef.current = true;
        triggerRef.current?.focus?.();
        setTimeout(() => { suppressOpenRef.current = false; }, 350);
      }
    };

    // Keep the dropdown glued to its cell while the page scrolls or
    // resizes; close on outside click (no backdrop to click).
    useEffect(() => {
      if (!isOpen) return undefined;
      measureAnchor();
      const onMove = () => measureAnchor();
      const onDown = (e) => {
        if (modalRef.current?.contains(e.target)) return;
        if (triggerRef.current?.contains(e.target)) return;
        closeModal();
      };
      window.addEventListener("resize", onMove);
      window.addEventListener("scroll", onMove, true);
      document.addEventListener("mousedown", onDown);
      return () => {
        window.removeEventListener("resize", onMove);
        window.removeEventListener("scroll", onMove, true);
        document.removeEventListener("mousedown", onDown);
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, measureAnchor]);

    // Search field must be focused on every open/reopen so typing
    // works immediately — asserted on a short schedule because the
    // parent focus move that opened us can steal focus back after
    // a single timer (see searchModalFocus.js).
    useEffect(() => {
      if (!isOpen) return undefined;
      return scheduleSearchFocus({
        getSearch: () => searchRef.current,
        getModal: () => modalRef.current,
        isStillOpen: () => isOpenRef.current,
        hasTyped: () => typedRef.current,
      });
    }, [isOpen]);

    // ONE fetch path per query. Previously opening fired an immediate
    // fetch AND the 200ms debounce fired the same query again (plus the
    // scroll handler refetched on every scroll event near the bottom);
    // each response rebuilt the parent form. Now: first query on open
    // fetches immediately, typing debounces 100ms, and an unchanged
    // query is never refetched. Parents additionally cache by query.
    const lastFetchedQueryRef = useRef(null);
    const [isSearching, setIsSearching] = useState(false);
    useEffect(() => {
      if (!isOpen) {
        lastFetchedQueryRef.current = null;
        return undefined;
      }
      if (!effectiveRefreshProducts) return undefined;
      const q = normalizeQuery(search);
      if (lastFetchedQueryRef.current === q) return undefined;
      const firstOnOpen = lastFetchedQueryRef.current === null;
      if (debounceRef.current) clearTimeout(debounceRef.current);
      setIsSearching(true);
      debounceRef.current = setTimeout(
        () => {
          lastFetchedQueryRef.current = q;
          Promise.resolve(effectiveRefreshProducts(search))
            .catch(() => {})
            .finally(() => setIsSearching(false));
        },
        firstOnOpen ? 0 : 100
      );
      return () => clearTimeout(debounceRef.current);
    }, [search, effectiveRefreshProducts, isOpen]);

    useEffect(() => {
      if (!isOpen || !effectiveRefreshProducts) return undefined;
      const handler = () => {
        lastFetchedQueryRef.current = normalizeQuery(search);
        effectiveRefreshProducts?.(search, { force: true });
      };
      window.addEventListener("product:created", handler);
      return () => window.removeEventListener("product:created", handler);
    }, [isOpen, effectiveRefreshProducts, search]);

    // Windowed local filter (name prefix, typing order). Only one window
    // of rows is ever rendered — rendering the whole accumulated list on
    // an empty next row was the ~10s freeze. Scrolling / arrowing past
    // the window grows it locally; no API call is involved.
    const [renderLimit, setRenderLimit] = useState(PICKER_PAGE_SIZE);
    useEffect(() => {
      setRenderLimit(PICKER_PAGE_SIZE);
    }, [isOpen, search]);
    const { rows: visible, total: filteredTotal } = useMemo(
      () => (isOpen ? filterPickerProducts(items, search, renderLimit) : { rows: [], total: 0 }),
      [isOpen, items, search, renderLimit]
    );
    useEffect(() => {
      if (highlightIndex >= filteredTotal && filteredTotal > 0) setHighlightIndex(0);
    }, [filteredTotal, highlightIndex]);
    const growWindow = useCallback(() => {
      setRenderLimit((limit) => limit + PICKER_PAGE_SIZE);
    }, []);
    useEffect(() => {
      const container = listRef.current;
      if (!container || !isOpen) return undefined;
      const handleScroll = () => {
        if (
          container.scrollTop + container.clientHeight >=
          container.scrollHeight - 160
        ) {
          growWindow();
        }
      };
      container.addEventListener("scroll", handleScroll, { passive: true });
      return () => container.removeEventListener("scroll", handleScroll);
    }, [isOpen, growWindow, visible.length]);

    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const handleSelect = useCallback((product) => {
      setDisplay(product?.name || "");
      setSelectedProduct(product);
      onChangeRef.current?.(product);
      isOpenRef.current = false;
      setIsOpen(false);
    }, []);
    const handleHighlight = useCallback((idx) => setHighlightIndex(idx), []);

    // Auto-scroll to active row
    useEffect(() => {
      if (!isOpen) return;
      if (highlightIndex < 0) return;
      const row = rowRefs.current[highlightIndex];
      if (row) row.scrollIntoView({ block: "nearest" });
    }, [highlightIndex, isOpen, visible.length]);

    // Close on Escape
    useEffect(() => {
      if (!isOpen) return;
      const onEsc = (e) => {
        if (e.key === "Escape") closeModal(true);
      };
      window.addEventListener("keydown", onEsc);
      return () => window.removeEventListener("keydown", onEsc);
    }, [isOpen]);

    const handleModalKeyDown = (e) => {
      if (!isOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeModal(true);
      } else if (e.key === "Tab") {
        closeModal();
      } else if (e.key === "PageDown") {
        e.preventDefault();
        if (highlightIndex + 10 >= visible.length && visible.length < filteredTotal) growWindow();
        setHighlightIndex((i) => Math.min(filteredTotal - 1, i + 10));
      } else if (e.key === "PageUp") {
        e.preventDefault();
        setHighlightIndex((i) => Math.max(0, i - 10));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (highlightIndex >= visible.length - 2 && visible.length < filteredTotal) {
          growWindow();
        }
        setHighlightIndex((i) => (i < filteredTotal - 1 ? i + 1 : i));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightIndex((i) => (i > 0 ? i - 1 : 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (visible[highlightIndex]) handleSelect(visible[highlightIndex]);
      }
    };

    const handleSearchChange = (e) => {
      const val = e.target.value;
      const valid = /^[a-zA-Z0-9-.()/+%,&_:\s]*$/;
      if (!valid.test(val)) {
        setIsInvalidInput(true);
        setTimeout(() => setIsInvalidInput(false), 200);
        return;
      }
      typedRef.current = true;
      setSearch(val);
      setHighlightIndex(0);
    };

    return (
      <>
{/* Trigger Input — shows selected product like other selects */}
        <div className="product-search-trigger relative w-full min-w-0">
          <input
            ref={triggerRef}
            type="text"
            size={1}
            value={display}
            readOnly
            placeholder="Search product…"
            className={`w-full min-w-0 h-7 text-xs px-2 rounded-md text-left truncate cursor-pointer transition-all border pr-5 ${className} ${
                selectedProduct
                  ? "border-blue-400 bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-200 font-semibold"
                  : "border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-700 text-gray-800 dark:text-gray-200 placeholder-gray-400 dark:placeholder-gray-500"
            } focus:outline-hidden focus:ring-2 focus:ring-blue-400/40`}
            title={selectedProduct?.name || "Search product…"}
            aria-haspopup="listbox" aria-expanded={isOpen}
            onFocus={() => openModal()}
            onClick={() => openModal()}
            onKeyDown={(e) => {
              if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
                e.preventDefault();
                openModal(e.key);
                return;
              }
              if (e.key === "Enter" || e.key === "ArrowDown") {
                e.preventDefault();
                openModal();
                return;
              }
              onKeyDownProp?.(e);
            }}
          />
          <CubeIcon
            className="w-3.5 h-3.5 absolute right-1.5 top-1/2 -translate-y-1/2 pointer-events-none shrink-0"
          />
        </div>

{/* Anchored dropdown — under the product cell, invoice stays visible */}
        {isOpen && anchor &&
          createPortal(
              <div
                ref={modalRef}
                className="product-search-dialog product-search-dropdown fixed z-10000 flex flex-col overflow-hidden"
                role="dialog" aria-label="Search products"
                onKeyDown={handleModalKeyDown}
                style={{
                  left: `${anchor.left}px`,
                  top: anchor.top != null ? `${anchor.top}px` : undefined,
                  bottom: anchor.bottom != null ? `${anchor.bottom}px` : undefined,
                  width: `${anchor.width}px`,
                  maxHeight: `${anchor.maxHeight}px`,
                }}
              >
                <div className="product-search-header flex items-center gap-2 px-3 py-2 select-none">
                  <MagnifyingGlassIcon className="w-4 h-4 shrink-0" />
                  <input
                    ref={searchRef}
                    aria-label="Search by product name"
                    type="text"
                    value={search}
                    onChange={handleSearchChange}
                    placeholder="Search product, brand, formula or barcode…"
                    autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
                    className={`flex-1 bg-transparent border-0 outline-hidden h-8 ${isInvalidInput ? "animate-shake" : ""}`}
                    autoFocus
                  />
                  <kbd className="shrink-0">↑↓</kbd>
                  <kbd className="shrink-0">↵</kbd>
                  <button type="button" className="product-search-close shrink-0" aria-label="Close product search" onClick={() => closeModal(true)}>
                    <XMarkIcon className="w-4 h-4" />
                  </button>
                </div>

                  {/* Results table */}
                  {filteredTotal === 0 ? (
                    <div className="product-search-empty flex flex-col items-center justify-center py-8">
                      <CubeIcon className="w-8 h-8 mb-2" />
                      <span className="text-[1em]">{isSearching ? "Searching…" : "No products found"}</span>
                    </div>
                  ) : (
                    <div ref={listRef} className="product-search-results">
                      <table className="w-full border-collapse text-[0.857em]">
                        {/* Grouped header */}
<thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-600">
<tr>
<th rowSpan={2} className="bg-slate-200/80 dark:bg-slate-700 px-4 py-2 text-left font-bold text-slate-600 dark:text-slate-200 w-[160px] sm:w-[240px]">Product</th>
                            <th rowSpan={2} className="px-3 py-1.5 text-center font-semibold text-[0.714em] uppercase tracking-wide text-cyan-600 dark:text-cyan-300">Pack Size</th>
                            <th rowSpan={2} className="px-3 py-1.5 text-center font-semibold text-[0.714em] uppercase tracking-wide text-sky-600 dark:text-sky-300">Qty</th>
                            <th colSpan={2} className="px-2 py-1.5 text-center font-semibold text-[0.714em] uppercase tracking-wide text-cyan-600 dark:text-cyan-300">Purchase</th>
                            <th colSpan={2} className="px-2 py-1.5 text-center font-semibold text-[0.714em] uppercase tracking-wide text-green-600 dark:text-green-300">Sale</th>
                            <th className="px-3 py-1.5 text-center font-semibold text-[0.714em] uppercase tracking-wide text-slate-500 dark:text-slate-400">Avg</th>
                            <th className="px-3 py-1.5 text-center font-semibold text-[0.714em] uppercase tracking-wide text-emerald-600 dark:text-emerald-300">Mrg %</th>
                          </tr>
                          <tr>
                            <th className="px-3 py-1.5 text-center font-medium text-slate-500 dark:text-slate-400 border-l border-slate-200 dark:border-slate-600">Pack</th>
                            <th className="px-3 py-1.5 text-center font-medium text-slate-500 dark:text-slate-400">Unit</th>
                            <th className="px-3 py-1.5 text-center font-medium text-slate-500 dark:text-slate-400 border-l border-slate-200 dark:border-slate-600">Pack</th>
                            <th className="px-3 py-1.5 text-center font-medium text-slate-500 dark:text-slate-400">Unit</th>
                            <th className="px-3 py-1.5" />
                            <th className="px-3 py-1.5" />
                          </tr>
                        </thead>
                        <tbody className="text-slate-700 dark:text-slate-200">
{visible.map((p, idx) => (
                            <PickerRow
                              key={p.id}
                              p={p}
                              idx={idx}
                              active={idx === highlightIndex}
                              rowRef={rowRefs}
                              onHighlight={handleHighlight}
                              onSelect={handleSelect}
                            />
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

{/* Footer */}
                  <div className="product-search-footer flex items-center justify-between py-1.5 px-3">
                    <div>
                      {search ? (<><span className="font-semibold">{filteredTotal}</span> results{visible.length < filteredTotal && <> · showing {visible.length} — ↓ for more</>}</>)
                        : visible.length < filteredTotal ? <>Showing {visible.length} of {filteredTotal} — type to search</> : <>All products</>}
                    </div>
                    <div className="flex items-center gap-2"><span>↑↓ move</span><span>↵ select</span><span>Esc close</span></div>
                  </div>
              </div>,
            document.body
          )}
      </>
    );
  }
);


// Memoised picker row: ArrowDown / mouse-hover highlight changes then
// re-render only the two affected rows, not the whole window.
const PickerRow = memo(function PickerRow({ p, idx, active, rowRef, onHighlight, onSelect }) {

                            
                            const qty = getQuantity(p);
                            const margin = getMargin(p);
                            const avg = getAvgPrice(p);
                            const packSizeRaw = getPackSize(p);
                            const packSizeNum = packSizeRaw !== "" && packSizeRaw != null ? Number(packSizeRaw) : null;
                            const qtyNum = qty != null ? Number(qty) : null;
                            // Low stock: on-hand quantity < pack size
                            const lowStock = qtyNum != null && packSizeNum != null && qtyNum < packSizeNum;
                            // Trend: down when below pack size, up when at/above it
                            const trend = qtyNum == null || packSizeNum == null
                              ? null
                              : (qtyNum < packSizeNum ? "down" : "up");
                            return (
                              <tr
                                key={p.id}
                                ref={(el) => (rowRef.current[idx] = el)}
                                onMouseEnter={() => onHighlight(idx)}
                                onClick={() => onSelect(p)}
                                className={`product-search-row cursor-pointer ${active ? "is-active" : ""}`}
                                aria-selected={active}
                                title="Select product"
                                aria-label="Select product"
                              >
{/* Product identity */}
                                <td className="px-4 py-3">
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className={`text-[1.143em] leading-tight font-extrabold tracking-tight truncate ${active ? "text-indigo-700 dark:text-indigo-200" : "text-slate-900 dark:text-white"}`}>
                                        {p?.name || "—"}
                                      </span>
                                      {getBrandName(p) && (
                                        <span className={`font-bold text-[0.857em] ${active ? "text-indigo-600/70 dark:text-indigo-300/70" : "text-slate-500 dark:text-slate-400"}`}>
                                          {getBrandName(p)}
                                        </span>
                                      )}
                                    </div>
                                    {p?.formulation && (
                                      <div className={`text-[0.857em] font-semibold truncate mt-0.5 ${active ? "text-blue-700 dark:text-blue-300" : "text-blue-600 dark:text-blue-400"}`}>
                                        {p.formulation}
                                      </div>
                                    )}
                                    <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                                      {getSupplierName(p) && (
                                        <span className={`font-semibold text-[0.857em] ${active ? "text-indigo-600/70 dark:text-indigo-300/70" : "text-slate-500 dark:text-slate-400"}`}>
                                          • {getSupplierName(p)}
                                        </span>
                                      )}
                                      {p?.rack && (
                                        <span className="px-1.5 py-0.2 rounded-sm bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 font-bold text-[0.785em]">
                                          Rack: {p.rack}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </td>

{/* Pack Size */}
                                <td className="px-3 py-3 text-center">
                                  {getPackSize(p) ? (
                                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-cyan-100 dark:bg-cyan-900/40 text-cyan-700 dark:text-cyan-300 font-extrabold text-[1em] ring-1 ring-cyan-200 dark:ring-cyan-800">
                                      <TagIcon className="w-4 h-4" />
                                      {getPackSize(p)}
                                    </span>
                                  ) : (
                                    <span className={`font-bold ${active ? "text-indigo-400 dark:text-indigo-300" : "text-slate-400"}`}>—</span>
                                  )}
                                </td>

{/* Qty — only this cell is colored red for low stock */}
                                <td className="px-3 py-3 text-center">
                                  {qty != null ? (
                                    <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-extrabold text-[1em] ${lowStock ? "bg-red-600 text-white dark:bg-red-500" : "bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300"}`}>
                                      {qty != null && trend && (
                                        <svg
                                          width="12"
                                          height="12"
                                          viewBox="0 0 24 24"
                                          fill="none"
                                          stroke="currentColor"
                                          strokeWidth="3"
                                          strokeLinecap="round"
                                          strokeLinejoin="round"
                                          className={trend === "down" ? "" : "rotate-180"}
                                        >
                                          <polyline points="6 9 12 15 18 9" />
                                        </svg>
                                      )}
                                      {qty}
                                    </span>
                                  ) : (
                                    <span className={`font-bold ${lowStock ? "text-red-600 dark:text-red-500" : active ? "text-indigo-400 dark:text-indigo-300" : "text-slate-400"}`}>—</span>
                                  )}
                                </td>

{/* Purchase prices */}
                                <td className={`px-3 py-3 text-center font-extrabold text-[1em] border-l border-slate-100 dark:border-slate-700 ${active ? "text-cyan-600 dark:text-cyan-300" : "text-cyan-700 dark:text-cyan-300"}`}>
                                  {numFmt(p?.pack_purchase_price)}
                                </td>
                                <td className={`px-3 py-3 text-center font-bold text-[1em] ${active ? "text-slate-800 dark:text-slate-100" : "text-slate-600 dark:text-slate-300"}`}>
                                  {numFmt(p?.unit_purchase_price)}
                                </td>

                                {/* Sale prices */}
                                <td className={`px-3 py-3 text-center font-extrabold text-[1em] border-l border-slate-100 dark:border-slate-700 ${active ? "text-green-600 dark:text-green-300" : "text-green-700 dark:text-green-300"}`}>
                                  {numFmt(p?.pack_sale_price)}
                                </td>
                                <td className={`px-3 py-3 text-center font-bold text-[1em] ${active ? "text-slate-800 dark:text-slate-100" : "text-slate-600 dark:text-slate-300"}`}>
                                  {numFmt(p?.unit_sale_price)}
                                </td>

                                {/* Avg */}
                                <td className={`px-3 py-3 text-center font-extrabold text-[1em] ${active ? "text-slate-800 dark:text-slate-100" : "text-slate-700 dark:text-slate-200"}`}>
                                  {numFmt(avg)}
                                </td>

                                {/* Margin */}
                                <td className={`px-3 py-3 text-center ${active ? "text-emerald-600 dark:text-emerald-400" : "text-emerald-700 dark:text-emerald-400"}`}>
                                  <span className="inline-block px-2.5 py-1 rounded-full bg-emerald-100 dark:bg-emerald-900/40 font-extrabold text-[1em]">
                                    {margin != null ? `${margin}%` : "—"}
                                  </span>
                                </td>
                              </tr>
                            );
});

ProductSearchInput.displayName = "ProductSearchInput";
export default ProductSearchInput;
