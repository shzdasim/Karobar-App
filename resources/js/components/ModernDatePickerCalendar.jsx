// The heavy half of ModernDatePicker (react-datepicker + date-fns + its
// CSS, ~150 kB). Split into its own chunk (Perf Batch 5): it is imported
// dynamically by ModernDatePicker only when a date field is first
// focused/clicked, so pages that merely show a date field — including
// the counter — never parse it. Behaviour/appearance unchanged.
import React, { useEffect, useRef } from "react";
import DatePicker from "react-datepicker";
import "react-datepicker/dist/react-datepicker.css";
import DatePickerInput from "./ModernDatePickerInput.jsx";

export default function ModernDatePickerCalendar({
  selected,
  onChange,
  placeholder,
  disabled,
  size,
  ariaLabel,
  dateFormat,
  showMonthDropdown,
  showYearDropdown,
  useShortMonthInDropdown,
  dropdownMode,
  minDate,
  maxDate,
  autoOpen,
  onAutoOpened,
  rest,
}) {
  const inputRef = useRef(null);

  // First interaction happened on the lightweight placeholder input
  // (click / Enter / Space / ArrowDown) before this chunk arrived:
  // focus the real input and open the calendar exactly as that click
  // would have. Runs once — autoOpen is cleared by the parent.
  useEffect(() => {
    if (!autoOpen) return;
    const input = inputRef.current;
    if (input && !disabled) {
      input.focus();
      input.click();
    }
    onAutoOpened?.();
  }, [autoOpen, disabled, onAutoOpened]);

  return (
    <DatePicker
      selected={selected}
      onChange={onChange}
      customInput={
        <DatePickerInput
          ref={inputRef}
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
      minDate={minDate || undefined}
      maxDate={maxDate || undefined}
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
  );
}
