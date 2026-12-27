// Small gear button on a module page deep-linking to that module's
// tab on the one Settings page (Malik, 2026-12-27). Configuration
// lives in Settings only; module pages keep operations.
import { Link } from "react-router-dom";
import { IconSettings as CogIcon } from "@tabler/icons-react";

export default function SettingsGearLink({ tab, label }) {
  const text = label || "Settings";
  return (
    <Link
      to={`/settings?tab=${tab}`}
      data-settings-gear={tab}
      aria-label={`${text} — open in Settings`}
      title={`${text} — open in Settings`}
      className="karobar-tab inline-flex shrink-0 items-center gap-1.5 px-3 py-2 rounded-xl text-xs sm:text-sm font-semibold border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-800 dark:text-slate-100 hover:border-[var(--color-brand-primary)]"
    >
      <CogIcon className="w-4 h-4" aria-hidden="true" />
      <span>{text}</span>
    </Link>
  );
}
