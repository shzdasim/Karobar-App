// resources/js/components/BatchSearchInput.jsx
import React, {
  useState,
  useEffect,
  useMemo,
  useRef,
  useId,
  forwardRef,
  useImperativeHandle,
  memo,
} from "react";
import { dropdownPlacement } from "@/utils/invoiceRowVisibility.js";

const EMPTY_OPTIONS = [];

const BatchSearchInput = memo(forwardRef(
  (
    {
      value,
      onChange,
      batches = [],
      usedBatches = [],
      onKeyDown,
      placeholder,
      mode = "sale", // 'sale' or 'purchase'
      allowNew = false,
    },
    ref
  ) => {
    const isPurchase = mode === "purchase" || allowNew;
    // Sale mode is a select field only: the batch must be picked from the
    // product's existing batches, never typed. Purchase mode stays editable
    // because receiving may create a brand-new batch.
    const isSelectOnly = !isPurchase;
    const listboxId = useId();
    const defaultPlaceholder = isPurchase
      ? "New batch, existing batch, or unassigned..."
      : "Select batch";

    const [query, setQuery] = useState("");
    const [showDropdown, setShowDropdown] = useState(false);
    // Smart placement (Malik 2026-12-27): last rows open UPWARD
    // (drop-up) instead of downward into the totals footer where
    // the menu was clipped by the items container.
    const [placement, setPlacement] = useState({ direction: "down", maxHeight: 208 });
    const [highlightIndex, setHighlightIndex] = useState(0);
    const wrapperRef = useRef(null);
    const inputRef = useRef(null);

    const computePlacement = () => {
      const input = inputRef.current;
      if (!input || typeof window === "undefined") return;
      const rect = input.getBoundingClientRect();
      // Visible window = viewport ∩ nearest scrolling ancestor (the
      // invoice items container clips an absolute menu).
      let boundsTop = 0;
      let boundsBottom = window.innerHeight;
      let node = wrapperRef.current?.parentElement;
      while (node && node !== document.body) {
        const style = window.getComputedStyle(node);
        if (/(auto|scroll|hidden)/.test(style.overflowY)) {
          const nr = node.getBoundingClientRect();
          boundsTop = Math.max(boundsTop, nr.top);
          boundsBottom = Math.min(boundsBottom, nr.bottom);
          break;
        }
        node = node.parentElement;
      }
      setPlacement(dropdownPlacement({
        inputTop: rect.top, inputBottom: rect.bottom, boundsTop, boundsBottom,
      }));
    };
    const openMenu = () => { computePlacement(); setShowDropdown(true); };

    // Expose API to parent
    useImperativeHandle(ref, () => ({
      focus: () => inputRef.current?.focus(),
      select: () => inputRef.current?.select?.(),
      openMenu: () => openMenu(),
      closeMenu: () => setShowDropdown(false),
    }));

    // Close dropdown on outside click. Listener exists only while
    // open: 300 mounted rows must not each hold a document listener.
    // Closed, an outside click has nothing to close (blur also closes).
    useEffect(() => {
      if (!showDropdown) return undefined;
      function handleClickOutside(event) {
        if (wrapperRef.current && !wrapperRef.current.contains(event.target)) {
          setShowDropdown(false);
        }
      }
      document.addEventListener("mousedown", handleClickOutside);
      return () =>
        document.removeEventListener("mousedown", handleClickOutside);
    }, [showDropdown]);

    // Keep placement honest while open (grid scroll / window resize
    // can turn a downward menu into a clipped one).
    useEffect(() => {
      if (!showDropdown) return undefined;
      const onMove = () => computePlacement();
      window.addEventListener("scroll", onMove, true);
      window.addEventListener("resize", onMove);
      return () => {
        window.removeEventListener("scroll", onMove, true);
        window.removeEventListener("resize", onMove);
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showDropdown]);

    // Update query if value changes externally
    useEffect(() => {
      if (value) {
        setQuery(value);
      } else {
        setQuery("");
      }
    }, [value]);

    // Separate regular batches and unbatched option (identity-memoised:
    // unchanged batches array = no re-split on every parent render).
    const { unbatchedOption, regularBatches } = useMemo(() => ({
      unbatchedOption: (batches || []).find((b) => b.is_unbatched),
      regularBatches: (batches || []).filter((b) => !b.is_unbatched),
    }), [batches]);

    const isUnbatchedUsed = usedBatches.includes("__unbatched__");

    // When the input has the currently selected batch or unbatched label, treat effective search query as empty
    // so clicking or focusing into the input shows ALL available batches plus unbatched stock
    const isExistingValue =
      !query ||
      query === (value || "") ||
      query === "[Unbatched Stock]" ||
      query === "Unbatched Stock" ||
      query === "[Unassigned Stock]" ||
      query === "Unassigned Stock";

    const effectiveUnbatched =
      unbatchedOption ||
      (isPurchase
        ? {
            id: null,
            batch_number: "",
            expiry: "",
            expiry_date: "",
            available_units: 0,
            is_unbatched: true,
          }
        : null);

    // Options list is built only while the dropdown is open (or on
    // demand in openDropdown): closed rows on a 300-row invoice skip
    // the filter chains entirely. Contents/order are unchanged.
    const buildFiltered = () => {
      const effectiveQuery =
        isSelectOnly || isExistingValue ? "" : query.trim().toLowerCase();
      const filteredRegular = regularBatches
        .filter((b) => !usedBatches.includes(b.batch_number))
        .filter((b) =>
          !effectiveQuery ||
          (b.batch_number || "").toLowerCase().includes(effectiveQuery) ||
          (b.expiry || b.expiry_date || "").includes(effectiveQuery)
        );
      const options = [];
      // In purchase mode, if query is non-empty and doesn't exactly match an existing batch, offer "+ Add new batch"
      const trimmedQuery = query.trim();
      const exactMatch = regularBatches.some(
        (b) => (b.batch_number || "").trim().toLowerCase() === trimmedQuery.toLowerCase()
      );
      if (isPurchase && trimmedQuery && !isExistingValue && !exactMatch) {
        options.push({
          is_new: true,
          batch_number: trimmedQuery,
          expiry: "",
          expiry_date: "",
          available_units: 0,
        });
      }
      options.push(...filteredRegular);
      // Always include unbatched/unassigned stock option below batches unless already used on another row
      if (effectiveUnbatched && !isUnbatchedUsed) {
        options.push(effectiveUnbatched);
      }
      return options;
    };
    const filtered = showDropdown ? buildFiltered() : EMPTY_OPTIONS;

    const findSelectedIndex = (options) => options.findIndex((b) =>
      b.is_unbatched
        ? !value ||
          value === "[Unbatched Stock]" ||
          value === "[Unassigned Stock]"
        : String(b.batch_number || "") === String(value || "")
    );
    const selectedIndex = showDropdown ? findSelectedIndex(filtered) : -1;

    // Select-only (sale): no batches to pick and nothing selected yet is a
    // clear disabled empty state, not a blank editable box. Closed, a
    // short-circuit existence check replaces the full filtered list
    // (sale effectiveQuery is always "", so this is exact).
    const hasAnyOption = showDropdown
      ? filtered.length > 0
      : Boolean(effectiveUnbatched && !isUnbatchedUsed) ||
        regularBatches.some((b) => !usedBatches.includes(b.batch_number));
    const isEmptyDisabled = isSelectOnly && !hasAnyOption && !value;

    const openDropdown = () => {
      const options = showDropdown ? filtered : buildFiltered();
      if (options.length === 0) return;
      const selectedIndex = findSelectedIndex(options);
      setHighlightIndex(selectedIndex >= 0 ? selectedIndex : 0);
      openMenu();
    };

    const handleSelect = (batch) => {
      if (batch.is_unbatched) {
        const label = isPurchase ? "[Unassigned Stock]" : "[Unbatched Stock]";
        setQuery(label);
        if (onChange) onChange("", batch);
      } else if (batch.is_new) {
        setQuery(batch.batch_number);
        if (onChange) onChange(batch.batch_number, batch);
      } else {
        setQuery(batch.batch_number);
        if (onChange) onChange(batch.batch_number, batch);
      }
      setShowDropdown(false);
    };

    const handleBlur = (e) => {
      if (wrapperRef.current && wrapperRef.current.contains(e.relatedTarget)) {
        return;
      }
      // Close on blur: menus used to stay open on every row the
      // operator passed through, stacking over the grid.
      setShowDropdown(false);
      if (isPurchase) {
        const trimmed = query.trim();
        const currentVal = (value || "").trim();
        if (
          trimmed &&
          trimmed !== "[Unbatched Stock]" &&
          trimmed !== "[Unassigned Stock]"
        ) {
          if (trimmed === currentVal) {
            return;
          }
          const matching = regularBatches.find(
            (b) => (b.batch_number || "").trim().toLowerCase() === trimmed.toLowerCase()
          );
          if (matching) {
            if (onChange) onChange(matching.batch_number, { ...matching, fromBlur: true });
          } else {
            if (onChange) onChange(trimmed, { batch_number: trimmed, is_new: true, fromBlur: true });
          }
        } else if (
          trimmed === "[Unbatched Stock]" ||
          trimmed === "[Unassigned Stock]" ||
          trimmed === ""
        ) {
          const alreadyUnbatched =
            !currentVal ||
            currentVal === "[Unbatched Stock]" ||
            currentVal === "[Unassigned Stock]";
          if (!alreadyUnbatched && onChange) {
            onChange("", { is_unbatched: true, fromBlur: true });
          }
        }
      }
    };

    // Keyboard navigation
    const handleKeyDown = (e) => {
      // Select-only: typing can never change the batch. Only picking an
      // existing batch from the dropdown (mouse, Up/Down + Enter) can.
      if (
        isSelectOnly &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (e.key.length === 1 || e.key === "Backspace" || e.key === "Delete")
      ) {
        e.preventDefault();
        if (e.key === " ") openDropdown();
        return;
      }
      if (!showDropdown) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          openDropdown();
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          if (isPurchase && query.trim() && !isExistingValue) {
            const trimmed = query.trim();
            const matching = regularBatches.find(
              (b) => (b.batch_number || "").trim().toLowerCase() === trimmed.toLowerCase()
            );
            handleSelect(matching || { is_new: true, batch_number: trimmed });
            return;
          }
        }
        if (onKeyDown) onKeyDown(e);
        return;
      }

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightIndex((prev) =>
          prev < filtered.length - 1 ? prev + 1 : prev
        );
        return;
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightIndex((prev) => (prev > 0 ? prev - 1 : 0));
        return;
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (filtered[highlightIndex]) {
          handleSelect(filtered[highlightIndex]);
        } else if (isPurchase && query.trim() && !isExistingValue) {
          handleSelect({ is_new: true, batch_number: query.trim() });
        }
        return;
      } else if (e.key === "Escape") {
        e.preventDefault();
        setShowDropdown(false);
        return;
      }

      if (onKeyDown) onKeyDown(e);
    };

    return (
      <div ref={wrapperRef} className="batch-search-trigger relative w-full min-w-0">
        <input
          ref={inputRef}
          type="text"
          size={1}
          value={query}
          readOnly={isSelectOnly}
          disabled={isEmptyDisabled}
          role={isSelectOnly ? "combobox" : undefined}
          aria-haspopup={isSelectOnly ? "listbox" : undefined}
          aria-expanded={isSelectOnly ? showDropdown : undefined}
          aria-controls={isSelectOnly ? listboxId : undefined}
          aria-label={isSelectOnly ? "Batch (select only)" : undefined}
          data-batch-select-only={isSelectOnly ? "true" : undefined}
          onChange={(e) => {
            if (isSelectOnly) return;
            setQuery(e.target.value);
            openMenu();
            setHighlightIndex(0);
          }}
          onFocus={(e) => {
            if (isSelectOnly) {
              openDropdown();
            } else {
              e.target?.select?.();
              openMenu();
            }
          }}
          onClick={() => (isSelectOnly ? openDropdown() : openMenu())}
          onBlur={handleBlur}
          onKeyDown={handleKeyDown}
          title={query || undefined}
          className={`border w-full min-w-0 h-7 text-[11px] px-1.5 truncate rounded-md bg-white dark:bg-slate-700 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-hidden focus:ring-2 focus:ring-blue-400/40 dark:focus:ring-indigo-400/40 ${
            isSelectOnly ? "pr-5 cursor-pointer caret-transparent" : ""
          } disabled:opacity-60 disabled:cursor-not-allowed disabled:bg-gray-50 dark:disabled:bg-slate-800`}
          placeholder={
            isEmptyDisabled
              ? "No batch"
              : placeholder || defaultPlaceholder
          }
        />
        {isSelectOnly && (
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            fill="currentColor"
            className="pointer-events-none absolute right-1 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-500 dark:text-slate-400"
          >
            <path
              fillRule="evenodd"
              d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
              clipRule="evenodd"
            />
          </svg>
        )}
        {showDropdown && filtered.length > 0 && (
          <div
            data-batch-placement={placement.direction}
            style={{ maxHeight: placement.maxHeight }}
            className={`absolute left-0 min-w-[240px] max-w-[320px] overflow-auto ${
              placement.direction === "up" ? "bottom-full mb-1" : "top-full mt-1"
            } border bg-white/95 dark:bg-slate-800/95 shadow-xl z-30 text-[11px] rounded-lg border-gray-200 dark:border-slate-600 backdrop-blur-md`}
          >
            <ul
              id={listboxId}
              role={isSelectOnly ? "listbox" : undefined}
              aria-label={isSelectOnly ? "Existing batches" : undefined}
              className="divide-y divide-gray-100 dark:divide-slate-700/60"
            >
              {filtered.map((b, idx) => {
                if (b.is_new) {
                  return (
                    <li
                      key="new-batch-option"
                      role={isSelectOnly ? "option" : undefined}
                      aria-selected={isSelectOnly ? idx === selectedIndex : undefined}
                      onClick={() => handleSelect(b)}
                      className={`px-2.5 py-2 cursor-pointer flex items-center justify-between gap-1 transition-colors bg-emerald-50/70 dark:bg-emerald-950/40 hover:bg-emerald-100/70 dark:hover:bg-emerald-900/60 ${
                        idx === highlightIndex
                          ? "bg-emerald-100 dark:bg-emerald-900/70"
                          : ""
                      }`}
                    >
                      <div className="flex flex-col min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-emerald-700 dark:text-emerald-300 truncate">
                            + Add New Batch: &quot;{b.batch_number}&quot;
                          </span>
                          <span className="px-1.5 py-0.2 bg-emerald-100 dark:bg-emerald-900/80 text-emerald-700 dark:text-emerald-300 text-[9px] font-bold rounded-sm uppercase tracking-wide">
                            New Batch
                          </span>
                        </div>
                        <span className="text-[10px] text-gray-500 dark:text-slate-400">
                          Create and receive into this new batch
                        </span>
                      </div>
                    </li>
                  );
                }

                if (b.is_unbatched) {
                  const title = isPurchase
                    ? "[Unassigned Stock]"
                    : "[Unbatched Stock]";
                  const subtitle = isPurchase
                    ? "Receive into general on-hand stock pool without batch"
                    : "Sell from general on-hand stock pool";
                  return (
                    <li
                      key="unbatched-option"
                      role={isSelectOnly ? "option" : undefined}
                      aria-selected={isSelectOnly ? idx === selectedIndex : undefined}
                      onClick={() => handleSelect(b)}
                      className={`px-2.5 py-2 cursor-pointer flex items-center justify-between gap-1 transition-colors border-t border-indigo-200/80 dark:border-indigo-900/60 bg-indigo-50/70 dark:bg-indigo-950/40 ${
                        idx === highlightIndex
                          ? "bg-indigo-100 dark:bg-indigo-900/70"
                          : "hover:bg-indigo-100/70 dark:hover:bg-indigo-900/50"
                      }`}
                    >
                      <div className="flex flex-col min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-indigo-700 dark:text-indigo-300 truncate">
                            {title}
                          </span>
                          <span className="px-1.5 py-0.2 bg-indigo-100 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 text-[9px] font-bold rounded-sm uppercase tracking-wide">
                            Unassigned
                          </span>
                        </div>
                        <span className="text-[10px] text-gray-500 dark:text-slate-400">
                          {subtitle}
                        </span>
                      </div>
                      {Number(b.available_units ?? b.quantity ?? 0) > 0 && (
                        <div className="text-right shrink-0">
                          <span className="text-xs font-mono font-bold text-indigo-700 dark:text-indigo-300">
                            {b.available_units ?? b.quantity ?? 0}
                          </span>
                          <span className="text-[9px] text-gray-500 dark:text-slate-400 block -mt-0.5">
                            units
                          </span>
                        </div>
                      )}
                    </li>
                  );
                }

                const isExpired =
                  b.is_expired ||
                  (b.expiry_date &&
                    b.expiry_date < new Date().toISOString().slice(0, 10));
                const isFefo = b.is_fefo_recommended;

                return (
                  <li
                    key={
                      b.id
                        ? `batch-${b.id}`
                        : `${b.batch_number}-${b.expiry || idx}`
                    }
                    role={isSelectOnly ? "option" : undefined}
                    aria-selected={isSelectOnly ? idx === selectedIndex : undefined}
                    onClick={() => handleSelect(b)}
                    className={`px-2 py-1.5 cursor-pointer flex items-center justify-between gap-1 transition-colors ${
                      idx === highlightIndex
                        ? "bg-blue-100/80 dark:bg-slate-600"
                        : "hover:bg-gray-100 dark:hover:bg-slate-700/80"
                    } ${
                      isExpired
                        ? "opacity-75 bg-red-50/50 dark:bg-red-950/20"
                        : ""
                    }`}
                  >
                    <div className="flex flex-col min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-gray-900 dark:text-gray-100 truncate">
                          {b.batch_number}
                        </span>
                        {isPurchase ? (
                          <span className="px-1 py-0.2 bg-blue-100 dark:bg-blue-900/60 text-blue-700 dark:text-blue-300 text-[9px] font-bold rounded-sm tracking-wide">
                            Add to existing
                          </span>
                        ) : (
                          isFefo && (
                            <span className="px-1 py-0.2 bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 text-[9px] font-bold rounded-sm uppercase tracking-wide">
                              FEFO
                            </span>
                          )
                        )}
                        {isExpired && (
                          <span className="px-1 py-0.2 bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300 text-[9px] font-bold rounded-sm uppercase tracking-wide">
                            Expired
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] text-gray-500 dark:text-slate-400">
                        Exp: {b.expiry || b.expiry_date || "N/A"}
                      </span>
                    </div>

                    <div className="text-right shrink-0">
                      <span className="text-xs font-mono font-medium text-gray-700 dark:text-slate-200">
                        {b.available_units ?? b.quantity ?? 0}
                      </span>
                      <span className="text-[9px] text-gray-400 block -mt-0.5">
                        units
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    );
  }
), (prev, next) =>
  // Identity/scalar comparator: stable-callback callers (memo invoice
  // rows) bail out; inline-callback callers simply re-render as before.
  Object.is(prev.value, next.value) &&
  Object.is(prev.batches, next.batches) &&
  Object.is(prev.usedBatches, next.usedBatches) &&
  Object.is(prev.onChange, next.onChange) &&
  Object.is(prev.onKeyDown, next.onKeyDown) &&
  Object.is(prev.placeholder, next.placeholder) &&
  Object.is(prev.mode, next.mode) &&
  Object.is(prev.allowNew, next.allowNew) &&
  Object.is(prev.disabled, next.disabled) &&
  Object.is(prev.readOnly, next.readOnly));

BatchSearchInput.displayName = "BatchSearchInput";
export default BatchSearchInput;
