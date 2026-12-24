import React, { useCallback } from "react";
import { IconSun, IconMoon } from "@tabler/icons-react";
import { useTheme } from "../context/ThemeContext.jsx";

// Graphite Signal light/dark toggle — same toggleTheme() behaviour.
export default function ThemeToggle({ className = "" }) {
  const { toggleTheme, isDark, isTransitioning } = useTheme();
  const handleClick = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    toggleTheme(e.currentTarget);
  }, [toggleTheme]);
  return (
    <button
      type="button"
      data-theme-toggle-btn="true"
      onClick={handleClick}
      disabled={isTransitioning}
      aria-pressed={isDark}
      className={`inline-flex h-9 w-9 items-center justify-center rounded-[5px] border border-[var(--color-border-subtle)] bg-[var(--color-surface)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--color-border-focus)] cursor-pointer ${className}`}
      title={isDark ? "Switch to light mode" : "Switch to dark mode"}
      aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
    >
      {isDark ? <IconSun className="h-[18px] w-[18px]" stroke={1.8} /> : <IconMoon className="h-[18px] w-[18px]" stroke={1.8} />}
    </button>
  );
}
