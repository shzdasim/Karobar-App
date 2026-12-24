// Shared input chrome for ModernDatePicker: rendered immediately as the
// lightweight placeholder, and again inside react-datepicker once the
// calendar chunk loads — identical markup/classes either way.
import React from "react";
import { IconCalendarStats as CalendarDaysIcon } from "@tabler/icons-react";

export const SIZE_CLASS_MAP = {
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

/**
 * Custom input element used inside the DatePicker.
 * Receives `value`, `onClick`, and `ref` from react-datepicker
 * via React.cloneElement. The placeholder (pre-load) render passes the
 * same props by hand.
 */
const DatePickerInput = React.forwardRef(
  ({ value, onClick, onFocus, onPointerDown, onKeyDown, placeholder, disabled, size = "md", "aria-label": ariaLabel }, ref) => {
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
          onFocus={onFocus}
          onPointerDown={onPointerDown}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          className={`modern-datepicker-input ${sizeCls}`}
        />
        <CalendarDaysIcon className="absolute left-2.5 w-4 h-4 text-[var(--color-text-tertiary)] pointer-events-none" />
      </div>
    );
  }
);
DatePickerInput.displayName = "DatePickerInput";

export default DatePickerInput;
