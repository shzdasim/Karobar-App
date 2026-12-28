// Graphite Signal is Karobar's only theme (Malik, 2026-12-24).
// Appearance is simply Light / Dark / System — same design in both modes.
import { useTheme } from "@/context/ThemeContext";
import { IconSun, IconMoon, IconDeviceDesktop, IconCheck } from "@tabler/icons-react";
import { GuideBotAvatar, useBottomMascotEnabledState } from "@/components/GuideBotTrigger.jsx";

const MODES = [
  { id: "light", name: "Light", description: "Bright screen for daytime counter work", Icon: IconSun },
  { id: "dark", name: "Dark", description: "Easy on the eyes at night, same design", Icon: IconMoon },
  { id: "system", name: "System", description: "Follow this computer's light/dark setting", Icon: IconDeviceDesktop },
];

export default function ThemeSetting({ form, setForm, disableInputs }) {
  const haloEnabled = form?.sidebar_evening_halo_enabled !== false;
  const { mode, setMode, isDark } = useTheme();
  const [bottomMascotEnabled, setBottomMascotEnabled] = useBottomMascotEnabledState();
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-bold" style={{ color: "var(--color-text-primary)" }}>Appearance</h3>
        <p className="text-xs mt-1" style={{ color: "var(--color-text-secondary)" }}>
          Karobar has one design — Graphite Signal. Choose light, dark, or let the computer decide.
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3" role="radiogroup" aria-label="Appearance">
        {MODES.map(({ id, name, description, Icon }) => {
          const active = mode === id;
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={disableInputs}
              onClick={() => setMode(id)}
              className="text-left p-4 border transition-colors disabled:opacity-50"
              style={{
                borderRadius: 9,
                background: active ? "var(--color-brand-primary-soft)" : "var(--color-surface)",
                borderColor: active ? "var(--color-brand-primary)" : "var(--color-border-subtle)",
                color: "var(--color-text-primary)",
              }}
            >
              <span className="flex items-center justify-between">
                <Icon size={20} stroke={1.8} aria-hidden="true" />
                {active ? <IconCheck size={16} stroke={1.8} aria-hidden="true" /> : null}
              </span>
              <span className="block mt-2 text-sm font-semibold">{name}</span>
              <span className="block mt-1 text-xs" style={{ color: "var(--color-text-secondary)" }}>{description}</span>
            </button>
          );
        })}
      </div>
      <p className="text-xs" style={{ color: "var(--color-text-secondary)" }}>
        Currently showing: {isDark ? "Dark" : "Light"}
      </p>
      <div className="flex items-center justify-between gap-4 p-4 border" style={{ borderRadius: 9, borderColor: "var(--color-border-subtle)", background: "var(--color-surface)" }}>
        <div className="min-w-0">
          <label htmlFor="theme-evening-halo-switch" className="text-sm font-semibold block" style={{ color: "var(--color-text-primary)" }}>
            Sidebar evening halo
          </label>
          <p className="text-xs mt-0.5" style={{ color: "var(--color-text-secondary)" }}>
            In the evening (5pm onwards) the sidebar gently surfaces Recovery and day-close at the foot. Daily pins and departments never move. Press Save Settings to apply.
          </p>
        </div>
        <label htmlFor="theme-evening-halo-switch" className="inline-flex items-center gap-3 cursor-pointer shrink-0 select-none">
          <input id="theme-evening-halo-switch" type="checkbox" checked={haloEnabled}
            disabled={disableInputs || !setForm}
            onChange={(e) => setForm?.((f) => ({ ...f, sidebar_evening_halo_enabled: e.target.checked }))}
            className="sr-only peer" />
          <span aria-hidden="true" className="relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors"
            style={{ background: haloEnabled ? "var(--color-brand-primary)" : "var(--color-border-default)" }}>
            <span className="inline-block h-5 w-5 rounded-full bg-white shadow transition-transform"
              style={{ transform: haloEnabled ? "translateX(24px)" : "translateX(4px)" }} />
          </span>
          <span className="text-xs font-semibold uppercase w-8" style={{ color: "var(--color-text-secondary)" }}>
            {haloEnabled ? "On" : "Off"}
          </span>
        </label>
      </div>
      <div className="flex items-center justify-between gap-4 p-4 border" style={{ borderRadius: 9, borderColor: "var(--color-border-subtle)", background: "var(--color-surface)" }}>
        <div className="flex items-center gap-4 min-w-0">
          <GuideBotAvatar className="w-12 h-14" fullBody interactive={false} waving={bottomMascotEnabled} />
          <div className="min-w-0">
            <label htmlFor="theme-bottom-mascot-switch" className="text-sm font-semibold block" style={{ color: "var(--color-text-primary)" }}>
              Show Bottom Roaming Cube Mascot
            </label>
            <p className="text-xs mt-0.5" style={{ color: "var(--color-text-secondary)" }}>
              Turns only the bottom roaming character on or off. The top bar Guide Bot button (Alt+G) stays enabled.
            </p>
          </div>
        </div>
        <label htmlFor="theme-bottom-mascot-switch" className="inline-flex items-center gap-3 cursor-pointer shrink-0 select-none">
          <input id="theme-bottom-mascot-switch" type="checkbox" checked={bottomMascotEnabled}
            disabled={disableInputs}
            onChange={(e) => setBottomMascotEnabled(e.target.checked)} className="sr-only peer" />
          <span aria-hidden="true" className="relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors"
            style={{ background: bottomMascotEnabled ? "var(--color-brand-primary)" : "var(--color-border-default)" }}>
            <span className="inline-block h-5 w-5 rounded-full bg-white shadow transition-transform"
              style={{ transform: bottomMascotEnabled ? "translateX(24px)" : "translateX(4px)" }} />
          </span>
          <span className="text-xs font-semibold uppercase w-8" style={{ color: "var(--color-text-secondary)" }}>
            {bottomMascotEnabled ? "On" : "Off"}
          </span>
        </label>
      </div>
    </div>
  );
}
