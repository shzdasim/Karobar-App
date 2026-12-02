// src/components/ModernDatePicker.jsx
import React, { useMemo } from "react";
import DatePicker from "react-datepicker";
import "react-datepicker/dist/react-datepicker.css";
import {
  CalendarDaysIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";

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
 * formatDisplay — short human-readable date for the input field.
 */
function formatDisplay(date) {
  if (!date) return "";
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/**
 * Custom input element used inside the DatePicker.
 * Receives `value`, `onClick`, and `ref` from react-datepicker
 * via React.cloneElement.
 */
const SIZE_CLASS_MAP = {
  h6: "modern-datepicker-input-h6",
  xs: "modern-datepicker-input-xs",
  h7: "modern-datepicker-input-xs",
  sm: "modern-datepicker-input-sm",
  h8: "modern-datepicker-input-h8",
  md: "modern-datepicker-input-md",
  h9: "modern-datepicker-input-h9",
  h38: "modern-datepicker-input-h38",
  lg: "modern-datepicker-input-lg",
};

const DatePickerInput = React.forwardRef(
  ({ value, onClick, placeholder, disabled, size = "md", "aria-label": ariaLabel }, ref) => {
    const sizeCls = SIZE_CLASS_MAP[size] || "modern-datepicker-input-md";
    return (
      <div className="relative flex items-center w-full">
        <input
          type="text"
          readOnly
          disabled={disabled}
          aria-label={ariaLabel}
          ref={ref}
          value={value || ""}
          onClick={disabled ? undefined : onClick}
          placeholder={placeholder}
          className={`modern-datepicker-input ${sizeCls}`}
        />
        <CalendarDaysIcon className="absolute left-2.5 w-4 h-4 text-[var(--color-text-tertiary)] pointer-events-none" />
      </div>
    );
  }
);
DatePickerInput.displayName = "DatePickerInput";

/**
 * ModernDatePicker
 * —————————————————————————————————————
 * A beautiful, responsive, theme-aware date picker built on
 * react-datepicker. Drop-in replacement for native
 * <input type="date"> when the value is a "YYYY-MM-DD" string.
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

  const handleChange = (date) => {
    onChange?.(toISODate(date));
  };

  const handleClear = (e) => {
    e.stopPropagation();
    onChange?.("");
  };

  return (
    <div className={["relative w-full", className].join(" ")}>
      <DatePicker
        selected={selected}
        onChange={handleChange}
        customInput={
          <DatePickerInput
            placeholder={placeholder}
            disabled={disabled}
            size={size}
            aria-label={ariaLabel}
          />
        }
        dateFormat={dateFormat}
        placeholderText={placeholder}
        showMonthDropdown={showMonthDropdown}
        showYearDropdown={showYearDropdown}
        useShortMonthInDropdown={useShortMonthInDropdown}
        dropdownMode={dropdownMode}
        minDate={parsedMinDate || undefined}
        maxDate={parsedMaxDate || undefined}
        disabled={disabled}
        isClearable={false}
        calendarClassName="modern-datepicker-calendar"
        wrapperClassName="modern-datepicker-wrapper"
        popperClassName="modern-datepicker-popper"
        portalId="datepicker-portal"
        popperProps={{ strategy: "fixed" }}
        transitionTime={150}
        {...rest}
      />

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
