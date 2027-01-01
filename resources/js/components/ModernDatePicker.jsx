// src/components/ModernDatePicker.jsx
import React, { useCallback, useMemo, useRef, useState } from "react";
import { IconX as XMarkIcon } from "@tabler/icons-react";
import DatePickerInput from "./ModernDatePickerInput.jsx";

// Perf Batch 5: react-datepicker (+date-fns, ~150 kB) lives in
// ModernDatePickerCalendar.jsx and is loaded only when a date field is
// first focused/clicked/keyed — not when a page showing one opens.
let calendarPromise = null;
function loadCalendar() {
  if (!calendarPromise) {
    calendarPromise = import("./ModernDatePickerCalendar.jsx");
  }
  return calendarPromise;
}

/**
 * parseISODate — parse a "YYYY-MM-DD" string into a local Date
 * (avoids UTC midnight off-by-one in other timezones).
 */
function parseISODate(str) {
  if (!str) return null;
  if (str instanceof Date) return str;
  if (typeof str !== "string") return null;
  const parts = str.split("-");
  if (parts.length !== 3) return null;
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const d = parseInt(parts[2], 10);
  if (Number.isNaN(y) || Number.isNaN(m) || Number.isNaN(d)) return null;
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d) {
    return date;
  }
  return null;
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatDDMMMYYYY(iso) {
  const dt = parseISODate(iso);
  if (!dt) return "";
  const d = String(dt.getDate()).padStart(2, "0");
  const m = SHORT_MONTHS[dt.getMonth()];
  const y = dt.getFullYear();
  return `${d}/${m}/${y}`;
}

function parseFlexibleDateToISO(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  // ISO YYYY-MM-DD
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(s)) {
    const [y, m, d] = s.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d ? toISODate(dt) : null;
  }
  // DDMMYYYY (8 digits)
  if (/^\d{8}$/.test(s)) {
    const d = Number(s.slice(0, 2));
    const m = Number(s.slice(2, 4));
    const y = Number(s.slice(4, 8));
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d ? toISODate(dt) : null;
  }
  // DD/MMM/YYYY or DD-MMM-YYYY or DD MMM YYYY
  const mText = s.match(/^(\d{1,2})[\/\-\s]([a-zA-Z]{3,9})[\/\-\s](\d{2,4})$/);
  if (mText) {
    const d = Number(mText[1]);
    const monIdx = SHORT_MONTHS.findIndex((x) => x.toLowerCase() === mText[2].slice(0, 3).toLowerCase());
    let y = Number(mText[3]);
    if (y < 100) y += 2000;
    if (monIdx >= 0) {
      const dt = new Date(y, monIdx, d);
      return dt.getFullYear() === y && dt.getMonth() === monIdx && dt.getDate() === d ? toISODate(dt) : null;
    }
  }
  // DD/MM/YYYY or DD-MM-YYYY
  const mNum = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (mNum) {
    const d = Number(mNum[1]);
    const m = Number(mNum[2]);
    let y = Number(mNum[3]);
    if (y < 100) y += 2000;
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d ? toISODate(dt) : null;
  }
  return null;
}

/**
 * KeyboardDateInput — drop-in replacement for <input type="date"> on batch expiry
 * fields so users can type directly with the keyboard while displaying dd/MMM/yyyy.
 */
export const KeyboardDateInput = React.forwardRef(function KeyboardDateInput(
  { value = "", onChange, placeholder = "dd/MMM/yyyy", className = "", onBlur, onFocus, ...rest },
  ref
) {
  const [focused, setFocused] = React.useState(false);
  const [draft, setDraft] = React.useState(() => formatDDMMMYYYY(value));

  React.useEffect(() => {
    if (!focused) {
      setDraft(formatDDMMMYYYY(value));
    }
  }, [value, focused]);

  const commit = (raw) => {
    const trimmed = String(raw || "").trim();
    if (!trimmed) {
      onChange?.({ target: { value: "" } });
      setDraft("");
      return;
    }
    const iso = parseFlexibleDateToISO(trimmed);
    if (iso) {
      onChange?.({ target: { value: iso } });
      setDraft(formatDDMMMYYYY(iso));
    } else {
      setDraft(formatDDMMMYYYY(value));
    }
  };

  return (
    <input
      ref={ref}
      type="text"
      inputMode="text"
      value={focused ? draft : formatDDMMMYYYY(value)}
      placeholder={placeholder}
      className={className}
      onFocus={(e) => {
        setFocused(true);
        setDraft(formatDDMMMYYYY(value));
        onFocus?.(e);
      }}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        const iso = parseFlexibleDateToISO(next);
        if (iso !== null) {
          onChange?.({ target: { value: iso } });
        }
      }}
      onBlur={(e) => {
        setFocused(false);
        commit(draft);
        onBlur?.(e);
      }}
      {...rest}
    />
  );
});

/**
 * toISODate — format a Date into a "YYYY-MM-DD" string (local).
 */
export function toISODate(date, monthOnly = false) {
  if (!date || !(date instanceof Date) || Number.isNaN(date.getTime())) return "";
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  if (monthOnly) return `${y}-${m}`;
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}


/**
 * ModernDatePicker
 * —————————————————————————————————————
 * A beautiful, responsive, theme-aware date picker built on
 * react-datepicker. Drop-in replacement for native
 * <input type="date"> when the value is a "YYYY-MM-DD" string.
 *
 * The calendar chunk loads on first focus/hover/click/keypress; until
 * then an identical read-only input shows the formatted value, so the
 * field looks and tabs exactly as before.
 */
export default function ModernDatePicker({
  value,
  onChange,
  placeholder = "dd/MMM/yyyy",
  isClearable = true,
  showMonthDropdown = true,
  showYearDropdown = true,
  useShortMonthInDropdown = true,
  dropdownMode = "select",
  dateFormat = "dd/MMM/yyyy",
  size = "md",
  minDate,
  maxDate,
  disabled = false,
  className = "",
  "aria-label": ariaLabel,
  ...rest
}) {
  // Convert the incoming string/Date → a Date object for react-datepicker
  const selected = useMemo(() => parseISODate(value), [value]);
  const parsedMinDate = useMemo(() => parseISODate(minDate), [minDate]);
  const parsedMaxDate = useMemo(() => parseISODate(maxDate), [maxDate]);

  const [Calendar, setCalendar] = useState(null);
  const [autoOpen, setAutoOpen] = useState(false);
  const loadingRef = useRef(false);

  const ensureCalendar = useCallback(() => {
    if (Calendar || loadingRef.current) return;
    loadingRef.current = true;
    loadCalendar()
      .then((m) => setCalendar(() => m.default))
      .catch(() => {
        // Chunk failed (e.g. stale build): allow a retry on next focus.
        loadingRef.current = false;
        calendarPromise = null;
      });
  }, [Calendar]);

  const handleChange = (date) => {
    onChange?.(toISODate(date));
  };

  const handleClear = (e) => {
    e.stopPropagation();
    onChange?.("");
  };

  const clearAutoOpen = useCallback(() => setAutoOpen(false), []);

  return (
    <div
      className={["relative w-full min-w-[132px]", className].join(" ")}
      onPointerEnter={disabled ? undefined : ensureCalendar}
    >
      {Calendar ? (
        <Calendar
          selected={selected}
          onChange={handleChange}
          placeholder={placeholder}
          disabled={disabled}
          size={size}
          ariaLabel={ariaLabel}
          dateFormat={dateFormat}
          showMonthDropdown={showMonthDropdown}
          showYearDropdown={showYearDropdown}
          useShortMonthInDropdown={useShortMonthInDropdown}
          dropdownMode={dropdownMode}
          minDate={parsedMinDate}
          maxDate={parsedMaxDate}
          autoOpen={autoOpen}
          onAutoOpened={clearAutoOpen}
          rest={rest}
        />
      ) : (
        <div className="modern-datepicker-wrapper">
          <DatePickerInput
            value={selected ? formatDDMMMYYYY(toISODate(selected)) : ""}
            placeholder={placeholder}
            disabled={disabled}
            size={size}
            aria-label={ariaLabel}
            onFocus={disabled ? undefined : ensureCalendar}
            onPointerDown={disabled ? undefined : ensureCalendar}
            onClick={
              disabled
                ? undefined
                : () => {
                    setAutoOpen(true);
                    ensureCalendar();
                  }
            }
            onKeyDown={
              disabled
                ? undefined
                : (e) => {
                    if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") {
                      e.preventDefault();
                      setAutoOpen(true);
                      ensureCalendar();
                    }
                  }
            }
          />
        </div>
      )}

      {/* Clear (X) button — only when a date is selected */}
      {isClearable && !disabled && selected && (
        <button
          type="button"
          onClick={handleClear}
          className={[
            "absolute right-1.5 top-1/2 -translate-y-1/2 z-10",
            "rounded-full p-0.5",
            "hover:bg-gray-200 dark:hover:bg-slate-600",
            "transition-colors",
          ].join(" ")}
          aria-label="Clear date"
        >
          <XMarkIcon className="w-3.5 h-3.5 text-gray-500 dark:text-gray-400" />
        </button>
      )}
    </div>
  );
}
