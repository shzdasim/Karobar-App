// resources/js/components/settings/ThemeSetting.jsx
import { useState, useEffect, useMemo } from "react";
import toast from "react-hot-toast";
import { useTheme, getThemePresetDefaults } from "@/context/ThemeContext";
import { getThemeButtonClasses, getButtonTextColor, validateThemeContrast } from "@/utils/buttonStyles";
import { GLASS_WORKSPACES, GLASS_WORKSPACE_STORAGE_KEY } from "@/utils/glassWorkspaces";
import {
  PaintBrushIcon,
  CheckIcon,
  Cog6ToothIcon,
  Square2StackIcon,
  SparklesIcon,
  SwatchIcon,
} from "@heroicons/react/24/solid";
import {
  GuideBotAvatar,
  useBottomMascotEnabledState,
} from "@/components/GuideBotTrigger.jsx";

// Theme 1 (Apothecary Slate) button style options [LOCKED]
const BUTTON_STYLES = [
  {
    id: 'modern',
    name: 'Modern',
    icon: '✦',
    description: 'Frosted glass with orbiting glow',
    className: 'rounded-xl',
    variant: 'modern'
  },
  {
    id: 'rounded', // stored id kept for saved themes
    name: 'Neumorphic',
    icon: '■',
    description: 'Soft emboss with rising fill',
    className: 'rounded-lg',
    variant: 'neumorphic'
  },
  {
    id: 'soft', // stored id kept for saved themes
    name: 'Slide Reveal',
    icon: '▣',
    description: 'Icon panel sweeps across on hover',
    className: 'rounded-2xl',
    variant: 'slide'
  },
  {
    id: 'pill', // stored id kept for saved themes
    name: 'Letter Cascade',
    icon: '◉',
    description: 'Face drops, letters cascade in',
    className: 'rounded-[5px]',
    variant: 'cascade'
  },
  {
    id: 'outlined', // stored id kept for saved themes
    name: 'Stacked Lift',
    icon: '▢',
    description: 'Lifts with a layered colour trail',
    className: 'rounded-[5px]',
    variant: 'lift'
  },
];

// Theme 2 (Neumorphism UI) button style options
const NEU_BUTTON_STYLES = [
  {
    id: 'rounded',
    name: 'Soft Extruded',
    description: 'Raised dual-shadow surface, depresses on click',
    radius: '0.55rem',
    previewMode: 'extruded',
  },
  {
    id: 'modern',
    name: 'Deep Emboss',
    description: 'Deeper soft-UI elevation with rounded corners',
    radius: '0.85rem',
    previewMode: 'deep',
  },
  {
    id: 'pill',
    name: 'Pill Raised',
    description: 'Full pill capsule with tactile soft shadow',
    radius: '9999px',
    previewMode: 'pill',
  },
  {
    id: 'soft',
    name: 'Recessed Press',
    description: 'Soft inset groove that lifts on hover',
    radius: '0.65rem',
    previewMode: 'inset',
  },
  {
    id: 'outlined',
    name: 'Outline Soft',
    description: 'Crisp hairline border with subtle outer glow',
    radius: '0.55rem',
    previewMode: 'outlined',
  },
];

// Color picker component
function ColorInput({ label, color, onChange, disabled }) {
  return (
    <div className="settings-field">
      <label className="settings-label">{label}</label>
      <div className="settings-color">
        <input
          type="color"
          value={color}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          aria-label={`${label} colour`}
        />
        <input
          type="text"
          value={color}
          onChange={(e) => {
            const val = e.target.value;
            if (/^#[0-9A-Fa-f]{6}$/.test(val)) {
              onChange(val);
            }
          }}
          disabled={disabled}
          aria-label={`${label} colour value`}
          className="g-input flex-1"
        />
      </div>
    </div>
  );
}

// Color palette preset
const PRESETS = [
  { name: 'Blue', primary: '#3b82f6', secondary: '#8b5cf6', tertiary: '#06b6d4' },
  { name: 'Emerald', primary: '#10b981', secondary: '#8b5cf6', tertiary: '#f59e0b' },
  { name: 'Rose', primary: '#f43f5e', secondary: '#8b5cf6', tertiary: '#06b6d4' },
  { name: 'Orange', primary: '#f97316', secondary: '#8b5cf6', tertiary: '#06b6d4' },
  { name: 'Indigo', primary: '#6366f1', secondary: '#ec4899', tertiary: '#14b8a6' },
  { name: 'Slate', primary: '#64748b', secondary: '#8b5cf6', tertiary: '#06b6d4' },
];

// Glass (Theme 4) gem workspaces come from @/utils/glassWorkspaces
// (GLASS_WORKSPACES: 10 gems with swatch/light/dark tokens).
const GLASS_NAV_STORAGE_KEY = 'karobar_glass_nav';

// Preview gradient colours for a gem, whatever shape its tokens take:
// swatch array/string/object, colors/gradient list, or light/dark tokens.
function gemColors(gem) {
  const collect = (value) => {
    if (!value) return [];
    if (typeof value === 'string') return value.startsWith('#') ? [value] : [];
    if (Array.isArray(value)) return value.flatMap(collect);
    if (typeof value === 'object') {
      return ['primary', 'accent', 'from', 'to', 'start', 'end', 'color', 'glow']
        .flatMap((key) => collect(value[key]));
    }
    return [];
  };
  const colors = [
    ...collect(gem?.swatch),
    ...collect(gem?.colors),
    ...collect(gem?.gradient),
    ...collect(gem?.dark),
    ...collect(gem?.light),
  ].filter((color, index, all) => all.indexOf(color) === index);
  if (colors.length >= 2) return colors.slice(0, 3);
  if (colors.length === 1) return [colors[0], colors[0]];
  return ['#3D63FF', '#2447D6'];
}

function glassWorkspaceIdOf(value) {
  if (!value) return null;
  return typeof value === 'string' ? value : value.id || null;
}

// Small segmented control (Appearance / Navigation) using inline styles so
// it inherits whichever Glass workspace colours are active.
function GlassSegmented({ label, options, value, onChange, disabled }) {
  return (
    <div>
      <span className="settings-option-title block" style={{ marginBottom: '8px' }}>{label}</span>
      <div
        role="group"
        aria-label={label}
        style={{
          display: 'inline-flex',
          gap: '4px',
          padding: '4px',
          borderRadius: '9999px',
          border: '1px solid var(--workspace-border)',
          background: 'var(--workspace-reading-fill)',
          maxWidth: '100%',
          flexWrap: 'wrap',
        }}
      >
        {options.map((option) => {
          const isActive = value === option.id;
          return (
            <button
              key={option.id}
              type="button"
              onClick={() => onChange(option.id)}
              disabled={disabled}
              aria-pressed={isActive}
              style={{
                border: 'none',
                borderRadius: '9999px',
                padding: '7px 16px',
                fontSize: '13px',
                fontWeight: 600,
                cursor: disabled ? 'not-allowed' : 'pointer',
                opacity: disabled ? 0.55 : 1,
                background: isActive ? 'var(--btn-primary-bg)' : 'transparent',
                color: isActive ? 'var(--btn-primary-ink)' : 'var(--workspace-ink)',
                transition: 'background-color .15s ease-out, color .15s ease-out',
              }}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function generateVariants(baseColor) {
  const hex = baseColor.replace('#', '');
  const r = parseInt(hex.substring(0, 2), 16);
  const g = parseInt(hex.substring(2, 4), 16);
  const b = parseInt(hex.substring(4, 6), 16);
  const hoverR = (r * 0.8) | 0;
  const hoverG = (g * 0.8) | 0;
  const hoverB = (b * 0.8) | 0;
  const hoverColor = '#' +
    hoverR.toString(16).padStart(2, '0') +
    hoverG.toString(16).padStart(2, '0') +
    hoverB.toString(16).padStart(2, '0');
  return { hover: hoverColor, light: `rgba(${r}, ${g}, ${b}, 0.1)` };
}

export default function ThemeSetting({ disableInputs }) {
  const {
    theme,
    saveTheme,
    activateTheme,
    loading: themeLoading,
    isDark,
    setDarkMode,
    glassWorkspace,
    setGlassWorkspace,
  } = useTheme();
  const [bottomMascotEnabled, setBottomMascotEnabled] = useBottomMascotEnabledState();

  // Glass workspace + navigation choices (local mirrors so the picker
  // works even before ThemeContext exposes the workspace setter).
  const [glassWorkspaceId, setGlassWorkspaceId] = useState(() => {
    try {
      return (
        glassWorkspaceIdOf(glassWorkspace) ||
        localStorage.getItem(GLASS_WORKSPACE_STORAGE_KEY) ||
        'sapphire'
      );
    } catch {
      return 'sapphire';
    }
  });
  const [glassNav, setGlassNav] = useState(() => {
    try {
      const saved = localStorage.getItem(GLASS_NAV_STORAGE_KEY);
      if (saved === 'sidebar' || saved === 'dock') return saved;
      // No explicit Glass choice yet: pinned sidebar shows as Sidebar,
      // otherwise the current default (floating dock) is shown.
      return localStorage.getItem('karobar_sidebar_pinned') === 'true' ? 'sidebar' : 'dock';
    } catch {
      return 'dock';
    }
  });

  useEffect(() => {
    const fromContext = glassWorkspaceIdOf(glassWorkspace);
    if (fromContext) setGlassWorkspaceId(fromContext);
  }, [glassWorkspace]);

  const handleSelectGlassWorkspace = (gem) => {
    if (disableInputs) {
      toast.error("You don't have permission to update settings.");
      return;
    }
    setGlassWorkspaceId(gem.id);
    if (typeof setGlassWorkspace === 'function') {
      setGlassWorkspace(gem.id);
    } else {
      try {
        localStorage.setItem(GLASS_WORKSPACE_STORAGE_KEY, gem.id);
      } catch {
        /* ignore quota errors */
      }
      window.dispatchEvent(
        new CustomEvent('glassWorkspaceChanged', { detail: { id: gem.id, workspace: gem.id } })
      );
    }
    toast.success(`Glass workspace: ${gem.name}`);
  };

  const handleGlassAppearance = (mode) => {
    if (disableInputs) {
      toast.error("You don't have permission to update settings.");
      return;
    }
    if (typeof setDarkMode === 'function') setDarkMode(mode === 'dark');
  };

  const handleGlassNav = (nav) => {
    if (disableInputs) {
      toast.error("You don't have permission to update settings.");
      return;
    }
    setGlassNav(nav);
    try {
      localStorage.setItem(GLASS_NAV_STORAGE_KEY, nav);
    } catch {
      /* ignore quota errors */
    }
    window.dispatchEvent(new CustomEvent('glassNavChanged', { detail: { nav } }));
  };

  const handleToggleBottomMascot = (nextChecked) => {
    setBottomMascotEnabled(nextChecked);
    toast.success(
      nextChecked
        ? "Bottom roaming mascot enabled"
        : "Bottom roaming mascot hidden (Topbar Guide Bot stays active)"
    );
  };

  const [themeSettings, setThemeSettings] = useState({
    name: 'Apothecary Slate',
    theme_key: 'apothecary-slate',
    primary_color: '#0F766E',
    primary_hover: '#0D645D',
    primary_light: '#E6F4F2',
    secondary_color: '#334155',
    secondary_hover: '#1E293B',
    secondary_light: '#EEF2F6',
    tertiary_color: '#0369A1',
    tertiary_hover: '#075985',
    tertiary_light: '#E0F2FE',
    button_style: 'rounded',
  });
  const [saving, setSaving] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);
  // Track which preset is active (null means custom colors)
  const [activePreset, setActivePreset] = useState(null);

  // Load saved theme from context
  useEffect(() => {
    if (theme && theme.primary_color) {
      setThemeSettings({
        name: theme.name || 'Custom Theme',
        theme_key: theme.theme_key || 'apothecary-slate',
        primary_color: theme.primary_color,
        primary_hover: theme.primary_hover,
        primary_light: theme.primary_light,
        secondary_color: theme.secondary_color,
        secondary_hover: theme.secondary_hover,
        secondary_light: theme.secondary_light,
        tertiary_color: theme.tertiary_color,
        tertiary_hover: theme.tertiary_hover,
        tertiary_light: theme.tertiary_light,
        button_style: theme.button_style || 'modern',
      });

      // Check if loaded theme matches a preset
      let matchedPreset = null;
      for (const preset of PRESETS) {
        if (
          preset.primary.toLowerCase() === theme.primary_color.toLowerCase() &&
          preset.secondary.toLowerCase() === theme.secondary_color.toLowerCase() &&
          preset.tertiary.toLowerCase() === theme.tertiary_color.toLowerCase()
        ) {
          matchedPreset = preset.name;
          break;
        }
      }
      setActivePreset(matchedPreset);
      setHasChanges(false);
    }
  }, [theme]);

  // Track changes
  useEffect(() => {
    if (theme && theme.primary_color) {
      const isChanged =
        theme.primary_color !== themeSettings.primary_color ||
        theme.secondary_color !== themeSettings.secondary_color ||
        theme.tertiary_color !== themeSettings.tertiary_color ||
        theme.button_style !== themeSettings.button_style;
      setHasChanges(isChanged);
    }
  }, [themeSettings, theme]);

  const handleColorChange = (key, value) => {
    setThemeSettings(prev => {
      const updated = { ...prev, [key]: value };
      if (['primary_color', 'secondary_color', 'tertiary_color'].includes(key)) {
        const variants = generateVariants(value);
        const baseKey = key.replace('_color', '');
        updated[`${baseKey}_hover`] = variants.hover;
        updated[`${baseKey}_light`] = variants.light;
      }
      return updated;
    });
    // Clear preset selection when user modifies colors manually
    setActivePreset(null);
  };

  const handleSelectAppTheme = async (themeKey) => {
    if (disableInputs) {
      toast.error("You don't have permission to update settings.");
      return;
    }
    if (themeSettings.theme_key === themeKey) return;

    const defaults = getThemePresetDefaults(themeKey, isDark);
    const nextSettings = {
      ...defaults,
      theme_key: themeKey,
      name:
        themeKey === 'windows'
          ? 'Windows'
          : themeKey === 'glass'
            ? 'Glass'
            : themeKey === 'neumorphism'
              ? 'Neumorphism UI'
              : 'Apothecary Slate',
      sidebar_template: theme?.sidebar_template || defaults.sidebar_template,
      topbar_template: theme?.topbar_template || defaults.topbar_template,
    };

    setThemeSettings(nextSettings);
    setActivePreset(null);

    try {
      setSaving(true);
      await saveTheme(nextSettings);
      setHasChanges(false);
      toast.success(
        themeKey === 'windows'
          ? 'Switched to Theme 3: Windows'
          : themeKey === 'glass'
            ? 'Switched to Theme 4: Glass'
            : themeKey === 'neumorphism'
              ? 'Switched to Theme 2: Neumorphism UI'
              : 'Switched to Theme 1: Apothecary Slate'
      );
    } catch (err) {
      toast.error('Failed to switch theme: ' + (err.message || 'Unknown error'));
    } finally {
      setSaving(false);
    }
  };

  const handleButtonStyleChange = async (style) => {
    if (disableInputs) {
      toast.error("You don't have permission to update settings.");
      return;
    }

    // Create updated settings first
    const updatedSettings = { ...themeSettings, button_style: style };

    // Update local state immediately for instant preview
    setThemeSettings(updatedSettings);

    // Save immediately for instant effect
    try {
      setSaving(true);
      await saveTheme(updatedSettings);
      const activeList = themeSettings.theme_key === 'neumorphism' ? NEU_BUTTON_STYLES : BUTTON_STYLES;
      toast.success(`Button style: ${activeList.find(s => s.id === style)?.name || style}`);
      setHasChanges(false);
    } catch (err) {
      toast.error("Failed to update button style");
    } finally {
      setSaving(false);
    }
  };

  const applyPreset = async (preset) => {
    const v = generateVariants(preset.primary);
    const sv = generateVariants(preset.secondary);
    const tv = generateVariants(preset.tertiary);
    const newThemeSettings = {
      name: `${preset.name} Theme`,
      theme_key: themeSettings.theme_key || 'apothecary-slate',
      primary_color: preset.primary,
      primary_hover: v.hover,
      primary_light: v.light,
      secondary_color: preset.secondary,
      secondary_hover: sv.hover,
      secondary_light: sv.light,
      tertiary_color: preset.tertiary,
      tertiary_hover: tv.hover,
      tertiary_light: tv.light,
      button_style: themeSettings.button_style || 'modern',
    };

    // Update local state immediately for instant preview
    setThemeSettings(newThemeSettings);
    setActivePreset(preset.name); // Mark this preset as active

    // Save immediately for instant effect across the app
    try {
      setSaving(true);
      await saveTheme(newThemeSettings);
      toast.success(`Applied ${preset.name} theme!`);
      setHasChanges(false);
    } catch (err) {
      toast.error("Failed to apply theme");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveTheme = async () => {
    const check = validateThemeContrast(themeSettings.primary_color);
    if (!check.valid) {
      toast.error(`Contrast validation failed: ${check.failures[0]}`);
      return;
    }
    try {
      setSaving(true);
      console.log('Saving theme settings:', themeSettings);
      const savedTheme = await saveTheme(themeSettings);
      toast.success("Theme saved!");

      // Sync local state with saved theme from server
      setThemeSettings({
        name: savedTheme.name || 'Custom Theme',
        theme_key: savedTheme.theme_key || themeSettings.theme_key || 'apothecary-slate',
        primary_color: savedTheme.primary_color,
        primary_hover: savedTheme.primary_hover,
        primary_light: savedTheme.primary_light,
        secondary_color: savedTheme.secondary_color,
        secondary_hover: savedTheme.secondary_hover,
        secondary_light: savedTheme.secondary_light,
        tertiary_color: savedTheme.tertiary_color,
        tertiary_hover: savedTheme.tertiary_hover,
        tertiary_light: savedTheme.tertiary_light,
        button_style: savedTheme.button_style || 'modern',
      });
      setHasChanges(false);
    } catch (err) {
      console.error('Save error:', err);
      toast.error("Failed to save theme: " + (err.message || 'Unknown error'));
    } finally {
      setSaving(false);
    }
  };

  if (themeLoading) {
    return (
      <div className="settings-block">
        <div className="settings-body">
          <p className="settings-hint">Loading theme…</p>
        </div>
      </div>
    );
  }

  // Get button style class
  // Rich live preview using the central button style utility
  const previewButtonClasses = useMemo(() => getThemeButtonClasses(
    themeSettings.button_style,
    {
      primary: themeSettings.primary_color,
      primaryHover: themeSettings.primary_hover,
      secondary: themeSettings.secondary_color,
      secondaryHover: themeSettings.secondary_hover,
      tertiary: themeSettings.tertiary_color,
      tertiaryHover: themeSettings.tertiary_hover,
    },
    false
  ), [themeSettings]);

  // Draft primary as CSS variables: the button styles read --color-primary,
  // so previews reflect the colour being picked before it is saved.
  const draftPrimaryVars = {
    '--color-primary': themeSettings.primary_color,
    '--color-primary-hover': themeSettings.primary_hover || generateVariants(themeSettings.primary_color).hover,
    '--color-button-text': getButtonTextColor(themeSettings.primary_color),
  };

  return (
    <>
      {/* ===== App Theme (4-Theme Selector) ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <SwatchIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">App Theme</h2>
              <p className="settings-block-note">
                Choose between Theme 1 (Apothecary Slate, locked), Theme 2 (Neumorphism UI), Theme 3 (Windows) and Theme 4 (Glass).
              </p>
            </div>
          </div>
          {saving && <span className="settings-hint">Saving…</span>}
        </div>

        <div className="settings-body">
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {/* Option 1: Theme 1 — Apothecary Slate */}
            <button
              type="button"
              onClick={() => handleSelectAppTheme('apothecary-slate')}
              disabled={disableInputs || saving}
              aria-pressed={themeSettings.theme_key === 'apothecary-slate'}
              className={`settings-choice-button text-left p-4 flex flex-col gap-3 ${
                themeSettings.theme_key === 'apothecary-slate' ? 'is-active' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2 w-full">
                <div>
                  <span className="settings-option-title block">Theme 1: Apothecary Slate</span>
                  <span className="settings-option-tagline">Crisp matte surfaces, 1px borders, clinical teal</span>
                </div>
                {themeSettings.theme_key === 'apothecary-slate' && (
                  <span
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold text-white shrink-0"
                    style={{ backgroundColor: '#0F766E' }}
                  >
                    <CheckIcon className="w-3.5 h-3.5" aria-hidden="true" />
                    Active
                  </span>
                )}
              </div>

              {/* Theme 1 Live Button & Input Preview */}
              <div
                className="w-full rounded-lg p-3 border flex flex-col gap-2"
                style={{
                  backgroundColor: '#F6F8F9',
                  borderColor: '#E2E8F0',
                  color: '#111827',
                }}
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className="px-3 py-1.5 rounded-md text-xs font-semibold text-white"
                    style={{ backgroundColor: '#0F766E' }}
                  >
                    Primary
                  </span>
                  <span
                    className="px-3 py-1.5 rounded-md text-xs font-semibold border"
                    style={{ backgroundColor: '#FFFFFF', borderColor: '#8291A0', color: '#111827' }}
                  >
                    Secondary
                  </span>
                  <span
                    className="px-2.5 py-1 rounded-md text-xs font-medium"
                    style={{ backgroundColor: '#E6F4F2', color: '#0F766E' }}
                  >
                    Badge
                  </span>
                </div>
                <div
                  className="px-2.5 py-1.5 rounded-md text-xs border"
                  style={{ backgroundColor: '#FFFFFF', borderColor: '#CBD5E1', color: '#64748B' }}
                >
                  Crisp input field…
                </div>
              </div>
            </button>

            {/* Option 2: Theme 2 — Neumorphism UI (Themesberg) */}
            <button
              type="button"
              onClick={() => handleSelectAppTheme('neumorphism')}
              disabled={disableInputs || saving}
              aria-pressed={themeSettings.theme_key === 'neumorphism'}
              className={`settings-choice-button text-left p-4 flex flex-col gap-3 ${
                themeSettings.theme_key === 'neumorphism' ? 'is-active' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2 w-full">
                <div>
                  <span className="settings-option-title block">Theme 2: Neumorphism UI</span>
                  <span className="settings-option-tagline">Soft extruded cards, tactile buttons, inset inputs</span>
                </div>
                {themeSettings.theme_key === 'neumorphism' && (
                  <span
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold text-white shrink-0"
                    style={{ backgroundColor: '#2D4CC8' }}
                  >
                    <CheckIcon className="w-3.5 h-3.5" aria-hidden="true" />
                    Active
                  </span>
                )}
              </div>

              {/* Theme 2 Live Button & Input Preview */}
              <div
                className="w-full rounded-xl p-3 border flex flex-col gap-2"
                style={{
                  backgroundColor: '#E6E7EE',
                  borderColor: '#D1D9E6',
                  color: '#31344B',
                  boxShadow: '4px 4px 8px #B8B9BE, -4px -4px 8px #FFFFFF',
                }}
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold text-white"
                    style={{
                      backgroundColor: '#2D4CC8',
                      boxShadow: '3px 3px 6px #B8B9BE, -3px -3px 6px #FFFFFF',
                    }}
                  >
                    Primary
                  </span>
                  <span
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold border"
                    style={{
                      backgroundColor: '#E6E7EE',
                      borderColor: '#D1D9E6',
                      color: '#31344B',
                      boxShadow: '3px 3px 6px #B8B9BE, -3px -3px 6px #FFFFFF',
                    }}
                  >
                    Extruded
                  </span>
                  <span
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold border"
                    style={{
                      backgroundColor: '#E6E7EE',
                      borderColor: '#D1D9E6',
                      color: '#2D4CC8',
                      boxShadow: 'inset 2px 2px 5px #B8B9BE, inset -3px -3px 7px #FFFFFF',
                    }}
                  >
                    Pressed
                  </span>
                </div>
                <div
                  className="px-2.5 py-1.5 rounded-lg text-xs border"
                  style={{
                    backgroundColor: '#E6E7EE',
                    borderColor: '#D1D9E6',
                    color: '#667085',
                    boxShadow: 'inset 2px 2px 5px #B8B9BE, inset -3px -3px 7px #FFFFFF',
                  }}
                >
                  Recessed inset input…
                </div>
              </div>
            </button>

            {/* Option 3: Theme 3 — Windows (Microsoft Fluent) */}
            <button
              type="button"
              onClick={() => handleSelectAppTheme('windows')}
              disabled={disableInputs || saving}
              aria-pressed={themeSettings.theme_key === 'windows'}
              className={`settings-choice-button text-left p-4 flex flex-col gap-3 ${
                themeSettings.theme_key === 'windows' ? 'is-active' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2 w-full">
                <div>
                  <span className="settings-option-title block">Theme 3: Windows</span>
                  <span className="settings-option-tagline">Microsoft Fluent — Mica, Acrylic flyouts, Windows controls</span>
                </div>
                {themeSettings.theme_key === 'windows' && (
                  <span
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold text-white shrink-0"
                    style={{ backgroundColor: '#0067C0', color: '#FFFFFF' }}
                  >
                    <CheckIcon className="w-3.5 h-3.5" aria-hidden="true" />
                    Active
                  </span>
                )}
              </div>

              {/* Theme 3 Preview — Mica panel, accent/standard buttons, Windows text box */}
              <div
                className="w-full p-3 border flex flex-col gap-2"
                style={{
                  background: 'linear-gradient(160deg, #EEF3F9 0%, #F3F3F3 55%, #F6F3EF 100%)',
                  borderColor: 'rgba(0,0,0,0.09)',
                  borderRadius: '8px',
                  color: '#1B1B1B',
                  fontFamily: '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
                }}
              >
                <div
                  className="p-2.5 flex flex-col gap-2"
                  style={{
                    backgroundColor: '#FBFBFB',
                    border: '1px solid rgba(0,0,0,0.09)',
                    borderRadius: '8px',
                    boxShadow: '0 2px 4px rgba(0,0,0,0.04), 0 0 2px rgba(0,0,0,0.06)',
                  }}
                >
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className="px-3 py-1.5 text-xs font-semibold"
                      style={{
                        backgroundColor: '#0067C0',
                        color: '#FFFFFF',
                        borderRadius: '4px',
                        boxShadow: 'inset 0 -1px 0 rgba(0,0,0,0.18)',
                      }}
                    >
                      Accent
                    </span>
                    <span
                      className="px-3 py-1.5 text-xs font-semibold border"
                      style={{
                        backgroundColor: '#FBFBFB',
                        borderColor: 'rgba(0,0,0,0.09)',
                        borderRadius: '4px',
                        color: '#1B1B1B',
                        boxShadow: 'inset 0 -1px 0 rgba(0,0,0,0.10)',
                      }}
                    >
                      Standard
                    </span>
                    <span
                      className="px-2.5 py-1 text-xs font-medium"
                      style={{ backgroundColor: '#DFF6DD', color: '#0B5A0B', borderRadius: '4px' }}
                    >
                      Badge
                    </span>
                  </div>
                  <div
                    className="px-2.5 py-1.5 text-xs"
                    style={{
                      backgroundColor: '#FFFFFF',
                      border: '1px solid rgba(0,0,0,0.22)',
                      borderBottom: '2px solid #0067C0',
                      borderRadius: '4px',
                      color: '#605E5C',
                    }}
                  >
                    Windows text box…
                  </div>
                </div>
              </div>
            </button>

            {/* Option 4: Theme 4 — Glass (royal navy glassmorphism) */}
            <button
              type="button"
              onClick={() => handleSelectAppTheme('glass')}
              disabled={disableInputs || saving}
              aria-pressed={themeSettings.theme_key === 'glass'}
              className={`settings-choice-button text-left p-4 flex flex-col gap-3 ${
                themeSettings.theme_key === 'glass' ? 'is-active' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2 w-full">
                <div>
                  <span className="settings-option-title block">Theme 4: Glass</span>
                  <span className="settings-option-tagline">Frosted glass in 10 gem workspaces — Sapphire to Diamond</span>
                </div>
                {themeSettings.theme_key === 'glass' && (
                  <span
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold text-white shrink-0"
                    style={{ background: 'linear-gradient(145deg, #3D63FF, #2447D6)', color: '#FFFFFF' }}
                  >
                    <CheckIcon className="w-3.5 h-3.5" aria-hidden="true" />
                    Active
                  </span>
                )}
              </div>

              {/* Theme 4 Preview — navy glow canvas, frosted panel, gradient button */}
              <div
                className="w-full p-3 border flex flex-col gap-2"
                style={{
                  background:
                    'radial-gradient(220px 120px at 14% -16%, rgba(43,74,220,0.72), transparent 62%), linear-gradient(160deg, #050A24 0%, #0A1233 100%)',
                  borderColor: 'rgba(255,255,255,0.10)',
                  borderRadius: '18px',
                  color: '#F4F6FF',
                  fontFamily: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
                }}
              >
                <div
                  className="p-2.5 flex flex-col gap-2"
                  style={{
                    backgroundColor: 'rgba(13,20,48,0.58)',
                    border: '1px solid rgba(255,255,255,0.10)',
                    borderRadius: '18px',
                    boxShadow: '0 18px 44px rgba(2,4,18,0.45)',
                  }}
                >
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className="px-3 py-1.5 text-xs font-semibold"
                      style={{
                        background: 'linear-gradient(145deg, #3D63FF, #2447D6)',
                        color: '#FFFFFF',
                        borderRadius: '12px',
                        boxShadow: '0 10px 30px rgba(61,99,255,0.45)',
                      }}
                    >
                      Primary
                    </span>
                    <span
                      className="px-3 py-1.5 text-xs font-semibold border"
                      style={{
                        backgroundColor: 'rgba(255,255,255,0.06)',
                        borderColor: 'rgba(255,255,255,0.10)',
                        borderRadius: '12px',
                        color: '#F4F6FF',
                      }}
                    >
                      Ghost
                    </span>
                    <span
                      className="px-2.5 py-1 text-xs font-medium"
                      style={{ backgroundColor: 'rgba(61,214,140,0.13)', color: '#3DD68C', borderRadius: '9999px' }}
                    >
                      Badge
                    </span>
                  </div>
                  <div
                    className="px-2.5 py-1.5 text-xs"
                    style={{
                      backgroundColor: 'rgba(5,10,36,0.55)',
                      border: '1px solid rgba(255,255,255,0.09)',
                      borderRadius: '12px',
                      color: '#98A3C4',
                      boxShadow: 'inset 0 1px 4px rgba(0,0,0,0.45)',
                    }}
                  >
                    Frosted input field…
                  </div>
                </div>
              </div>
            </button>
          </div>

          {/* ===== Glass workspace picker (Theme 4 only) ===== */}
          {themeSettings.theme_key === 'glass' && (
            <div
              className="glass-workspace-picker"
              style={{
                marginTop: '20px',
                paddingTop: '20px',
                borderTop: '1px solid var(--workspace-border)',
              }}
            >
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <h3 className="settings-option-title block">Glass workspace</h3>
                  <p className="settings-hint">
                    Pick one of 10 gem workspaces — the whole Glass theme recolours around it.
                  </p>
                </div>
                <span className="settings-chip">
                  {GLASS_WORKSPACES.find((gem) => gem.id === glassWorkspaceId)?.name || 'Sapphire'}
                </span>
              </div>

              <div
                role="group"
                aria-label="Glass workspace"
                className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3"
                style={{ marginTop: '14px' }}
              >
                {GLASS_WORKSPACES.map((gem) => {
                  const isActive = glassWorkspaceId === gem.id;
                  const colors = gemColors(gem);
                  return (
                    <button
                      key={gem.id}
                      type="button"
                      onClick={() => handleSelectGlassWorkspace(gem)}
                      disabled={disableInputs}
                      aria-pressed={isActive}
                      aria-label={`Glass workspace: ${gem.name}`}
                      className={`settings-choice-button text-left ${isActive ? 'is-active' : ''}`}
                      style={
                        isActive
                          ? { boxShadow: `0 0 0 2px ${colors[0]}, 0 10px 26px ${colors[0]}55` }
                          : undefined
                      }
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          display: 'block',
                          height: '44px',
                          borderRadius: '12px',
                          background: `linear-gradient(145deg, ${colors.join(', ')})`,
                          border: '1px solid rgba(255,255,255,0.22)',
                          boxShadow: `inset 0 1px 0 rgba(255,255,255,0.35), 0 8px 20px ${colors[0]}44`,
                        }}
                      />
                      <span className="flex items-center justify-between gap-2 w-full">
                        <span className="settings-option-title">{gem.name}</span>
                        {isActive && (
                          <span
                            className="inline-flex items-center justify-center shrink-0"
                            style={{
                              width: '20px',
                              height: '20px',
                              borderRadius: '9999px',
                              background: `linear-gradient(145deg, ${colors.join(', ')})`,
                              color: '#FFFFFF',
                            }}
                          >
                            <CheckIcon className="w-3 h-3" aria-hidden="true" />
                          </span>
                        )}
                      </span>
                      <span className="settings-option-tagline">{gem.tagline}</span>
                    </button>
                  );
                })}
              </div>

              <div
                className="grid grid-cols-1 md:grid-cols-2 gap-5"
                style={{ marginTop: '20px' }}
              >
                <GlassSegmented
                  label="Appearance"
                  options={[
                    { id: 'dark', label: 'Dark' },
                    { id: 'light', label: 'Light' },
                  ]}
                  value={isDark ? 'dark' : 'light'}
                  onChange={handleGlassAppearance}
                  disabled={disableInputs}
                />
                <GlassSegmented
                  label="Navigation"
                  options={[
                    { id: 'sidebar', label: 'Sidebar' },
                    { id: 'dock', label: 'Floating dock' },
                  ]}
                  value={glassNav}
                  onChange={handleGlassNav}
                  disabled={disableInputs}
                />
              </div>
              <p className="settings-hint" style={{ marginTop: '10px' }}>
                Sidebar keeps navigation pinned open; Floating dock is a bottom-center pill — main sections as icons, the active one expands with its label, everything else under More. Drag sections between More and the dock to customize it (saved per user), pin one to keep it there, or reset from the More menu.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* ===== Button style ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <Square2StackIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Button Style</h2>
              <p className="settings-block-note">Corner radius used by actions across the app.</p>
            </div>
          </div>
          {saving && <span className="settings-hint">Saving…</span>}
        </div>

        <div className="settings-body">
          {themeSettings.theme_key === 'neumorphism' ? (
            <div className="settings-options settings-options-5">
              {NEU_BUTTON_STYLES.map((style) => {
                const isActive = themeSettings.button_style === style.id;
                const shadowStyle =
                  style.previewMode === 'inset'
                    ? 'inset 2px 2px 5px #B8B9BE, inset -3px -3px 7px #FFFFFF'
                    : style.previewMode === 'deep'
                      ? '6px 6px 12px #B8B9BE, -6px -6px 12px #FFFFFF'
                      : '3px 3px 6px #B8B9BE, -3px -3px 6px #FFFFFF';
                return (
                  <button
                    key={style.id}
                    type="button"
                    onClick={() => handleButtonStyleChange(style.id)}
                    disabled={disableInputs}
                    aria-pressed={isActive}
                    className={`settings-choice-button ${isActive ? "is-active" : ""}`}
                  >
                    <span className="settings-choice-preview" style={{ gap: '8px' }}>
                      <span
                        className="h-8 inline-flex items-center px-3 text-[11px] font-semibold"
                        style={{
                          borderRadius: style.radius,
                          backgroundColor: style.previewMode === 'outlined' ? 'transparent' : themeSettings.primary_color,
                          color: style.previewMode === 'outlined' ? themeSettings.primary_color : '#FFFFFF',
                          border: style.previewMode === 'outlined' ? `1.5px solid ${themeSettings.primary_color}` : '1px solid rgba(255,255,255,0.2)',
                          boxShadow: shadowStyle,
                        }}
                      >
                        Save
                      </span>
                      <span
                        className="h-8 inline-flex items-center px-3 text-[11px] font-semibold"
                        style={{
                          borderRadius: style.radius,
                          backgroundColor: '#E6E7EE',
                          color: '#31344B',
                          border: '1px solid #D1D9E6',
                          boxShadow: shadowStyle,
                        }}
                      >
                        Cancel
                      </span>
                    </span>
                    <span className="settings-option-title">{style.name}</span>
                    <span className="settings-option-tagline">{style.description}</span>
                    {isActive && (
                      <span className="settings-choice-check">
                        <CheckIcon aria-hidden="true" />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
          <div className="settings-options settings-options-5">
            {BUTTON_STYLES.map((style) => {
              const isActive = themeSettings.button_style === style.id;
              const isModern = style.variant === 'modern';
              const isNeu = style.variant === 'neumorphic';
              const isSlide = style.variant === 'slide';
              const isCascade = style.variant === 'cascade';
              const isLift = style.variant === 'lift';
              const isOutlined = style.variant === 'outlined';
              return (
                <button
                  key={style.id}
                  type="button"
                  onClick={() => handleButtonStyleChange(style.id)}
                  disabled={disableInputs}
                  aria-pressed={isActive}
                  className={`settings-choice-button ${isActive ? "is-active" : ""}`}
                >
                  {/* Visual preview */}
                  <span className="settings-choice-preview" style={draftPrimaryVars}>
                    {isLift ? (
                      <span className="btn-lift h-8 inline-flex items-center px-3 text-[11px]">
                        Save
                      </span>
                    ) : isCascade ? (
                      <span className="btn-cascade h-8 inline-flex items-center px-3 text-[11px]">
                        Save
                      </span>
                    ) : isSlide ? (
                      <span className="btn-slide h-8 inline-flex items-center pl-2 text-[11px] rounded-md">
                        <CheckIcon aria-hidden="true" className="w-3.5 h-3.5" />
                        Save
                      </span>
                    ) : (
                    <span
                      className={`w-8 h-8 flex items-center justify-center text-xs font-medium ${style.className} ${isModern ? 'btn-glass' : isNeu ? 'btn-neu' : isOutlined ? 'border-2' : 'text-white'}`}
                      style={isModern || isNeu ? undefined : {
                        backgroundColor: isOutlined ? 'transparent' : themeSettings.primary_color,
                        borderColor: themeSettings.primary_color,
                        color: isOutlined ? themeSettings.primary_color : 'white',
                      }}
                    >
                      {style.icon}
                    </span>
                    )}
                    <span
                      className={`w-8 h-8 flex items-center justify-center text-xs font-medium ${style.className} ${isOutlined ? 'border-2' : 'text-white'}`}
                      style={isModern ? {
                        background: `linear-gradient(135deg, ${themeSettings.secondary_color}, ${themeSettings.secondary_hover || themeSettings.secondary_color})`,
                        color: 'white',
                        boxShadow: `0 4px 10px 0 ${themeSettings.secondary_color}55`,
                        border: '1px solid rgba(255,255,255,0.25)',
                      } : {
                        backgroundColor: isOutlined ? 'transparent' : themeSettings.secondary_color,
                        borderColor: themeSettings.secondary_color,
                        color: isOutlined ? themeSettings.secondary_color : 'white',
                      }}
                    >
                      {style.icon}
                    </span>
                  </span>

                  <span className="settings-option-title">{style.name}</span>
                  <span className="settings-option-tagline">{style.description}</span>

                  {isActive && (
                    <span className="settings-choice-check">
                      <CheckIcon aria-hidden="true" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          )}
        </div>
      </div>

      {/* ===== Presets ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <PaintBrushIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Theme Colors</h2>
              <p className="settings-block-note">
                Pick a preset or fine-tune the accent colours below.
              </p>
            </div>
          </div>

          {hasChanges && (
            <button
              type="button"
              onClick={handleSaveTheme}
              disabled={disableInputs || saving}
              className="products-action products-action-primary theme-btn-primary"
            >
              {saving ? 'Saving…' : 'Save theme'}
            </button>
          )}
        </div>

        <div className="settings-body">
          <div className="settings-options settings-options-auto">
            {PRESETS.map((preset) => {
              const isActive = activePreset === preset.name;
              return (
                <button
                  key={preset.name}
                  type="button"
                  onClick={() => applyPreset(preset)}
                  disabled={disableInputs}
                  aria-pressed={isActive}
                  className={`settings-choice-button ${isActive ? "is-active" : ""}`}
                >
                  <span className="settings-choice-swatches">
                    <span style={{ backgroundColor: preset.primary }} />
                    <span style={{ backgroundColor: preset.secondary }} />
                    <span style={{ backgroundColor: preset.tertiary }} />
                  </span>
                  <span className="settings-option-title">{preset.name}</span>
                  {isActive && (
                    <span className="settings-choice-check">
                      <CheckIcon aria-hidden="true" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* ===== Primary colours ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <span
              className="settings-block-icon"
              style={{ background: themeSettings.primary_color }}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <h2 className="settings-block-title">Primary</h2>
              <p className="settings-block-note">Main accent used for actions and selection.</p>
            </div>
          </div>
        </div>
        <div className="settings-body">
          <div className="settings-fields settings-fields-3">
            <ColorInput
              label="Color"
              color={themeSettings.primary_color}
              onChange={(v) => handleColorChange('primary_color', v)}
              disabled={disableInputs}
            />
            <ColorInput
              label="Hover"
              color={themeSettings.primary_hover || generateVariants(themeSettings.primary_color).hover}
              onChange={(v) => handleColorChange('primary_hover', v)}
              disabled={disableInputs}
            />
            <ColorInput
              label="Light"
              color={themeSettings.primary_light || generateVariants(themeSettings.primary_color).light}
              onChange={(v) => handleColorChange('primary_light', v)}
              disabled={disableInputs}
            />
          </div>
        </div>
      </div>

      {/* ===== Secondary & tertiary ===== */}
      <div className="settings-tiles">
        {/* Secondary */}
        <div className="settings-block">
          <div className="settings-block-heading">
            <div className="flex items-center gap-3 min-w-0">
              <span
                className="settings-block-icon"
                style={{ background: themeSettings.secondary_color }}
                aria-hidden="true"
              />
              <div className="min-w-0">
                <h2 className="settings-block-title">Secondary</h2>
                <p className="settings-block-note">Supporting accent.</p>
              </div>
            </div>
          </div>
          <div className="settings-body">
            <div className="settings-field">
              <ColorInput
                label="Color"
                color={themeSettings.secondary_color}
                onChange={(v) => handleColorChange('secondary_color', v)}
                disabled={disableInputs}
              />
              <ColorInput
                label="Hover"
                color={themeSettings.secondary_hover || generateVariants(themeSettings.secondary_color).hover}
                onChange={(v) => handleColorChange('secondary_hover', v)}
                disabled={disableInputs}
              />
            </div>
          </div>
        </div>

        {/* Tertiary */}
        <div className="settings-block">
          <div className="settings-block-heading">
            <div className="flex items-center gap-3 min-w-0">
              <span
                className="settings-block-icon"
                style={{ background: themeSettings.tertiary_color }}
                aria-hidden="true"
              />
              <div className="min-w-0">
                <h2 className="settings-block-title">Tertiary</h2>
                <p className="settings-block-note">Additional data series.</p>
              </div>
            </div>
          </div>
          <div className="settings-body">
            <div className="settings-field">
              <ColorInput
                label="Color"
                color={themeSettings.tertiary_color}
                onChange={(v) => handleColorChange('tertiary_color', v)}
                disabled={disableInputs}
              />
              <ColorInput
                label="Hover"
                color={themeSettings.tertiary_hover || generateVariants(themeSettings.tertiary_color).hover}
                onChange={(v) => handleColorChange('tertiary_hover', v)}
                disabled={disableInputs}
              />
            </div>
          </div>
        </div>
      </div>

      {/* ===== Quick preview ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <Cog6ToothIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Preview</h2>
              <p className="settings-block-note">How the accent colours read on actions and chips.</p>
            </div>
          </div>
        </div>
        <div className="settings-body">
          <div className="flex items-center gap-3 flex-wrap" style={draftPrimaryVars}>
            {/* data-btn-preview keeps these showing the unsaved draft colours */}
            <button
              type="button"
              disabled
              data-btn-preview
              className={`px-4 py-2.5 text-sm ${previewButtonClasses.primary.className}`}
              style={previewButtonClasses.primary.style}
            >
              Primary
            </button>
            <button
              type="button"
              disabled
              data-btn-preview
              className={`px-4 py-2.5 text-sm ${previewButtonClasses.secondary.className}`}
              style={previewButtonClasses.secondary.style}
            >
              Secondary
            </button>
            <button
              type="button"
              disabled
              data-btn-preview
              className={`px-4 py-2.5 text-sm ${previewButtonClasses.danger.className}`}
              style={previewButtonClasses.danger.style}
            >
              Danger
            </button>
            <span
              className="settings-chip"
              style={{
                "--settings-chip": themeSettings.primary_color,
                backgroundColor: themeSettings.primary_light || generateVariants(themeSettings.primary_color).light,
                color: themeSettings.primary_color,
              }}
            >
              Chip
            </span>
          </div>
        </div>
      </div>

      {/* ===== Bottom Roaming Mascot (Cube Companion) ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <SparklesIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Bottom Roaming Mascot</h2>
              <p className="settings-block-note">
                Show or hide the animated Cube mascot at the bottom of the screen. The top navigation bar Guide Bot button remains active.
              </p>
            </div>
          </div>
          <span
            className="settings-chip"
            style={{
              "--settings-chip": bottomMascotEnabled ? "#10b981" : "#64748b",
            }}
          >
            {bottomMascotEnabled ? "ON" : "OFF"}
          </span>
        </div>

        <div className="settings-body">
          <div
            className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-4 transition-colors ${
              isDark
                ? "bg-slate-800/50 border-slate-700/60"
                : "bg-slate-50/80 border-slate-200/90"
            }`}
          >
            <div className="flex items-center gap-4 min-w-0">
              <div
                className={`w-16 h-16 rounded-2xl border flex items-center justify-center shrink-0 transition-opacity ${
                  isDark
                    ? "bg-slate-900/90 border-slate-700"
                    : "bg-white border-slate-200 shadow-2xs"
                } ${bottomMascotEnabled ? "opacity-100" : "opacity-45 grayscale"}`}
              >
                <GuideBotAvatar
                  className="w-12 h-14"
                  fullBody={true}
                  interactive={false}
                  waving={bottomMascotEnabled}
                />
              </div>
              <div className="min-w-0">
                <label
                  htmlFor="theme-bottom-mascot-switch"
                  className={`text-sm font-bold cursor-pointer block ${
                    isDark ? "text-slate-100" : "text-slate-900"
                  }`}
                >
                  Show Bottom Roaming Cube Mascot
                </label>
                <p className="settings-hint mt-0.5">
                  Turns only the bottom roaming character on or off. The top bar Guide Bot button (<kbd className="px-1.5 py-0.5 text-[11px] font-mono rounded bg-slate-200/80 dark:bg-slate-700">Alt+G</kbd>) stays enabled.
                </p>
              </div>
            </div>

            <label
              htmlFor="theme-bottom-mascot-switch"
              className="inline-flex items-center gap-3 cursor-pointer shrink-0 select-none"
            >
              <input
                id="theme-bottom-mascot-switch"
                type="checkbox"
                {...{ switch: "" }}
                checked={bottomMascotEnabled}
                onChange={(e) => handleToggleBottomMascot(e.target.checked)}
                className="sr-only peer"
              />
              <span
                aria-hidden="true"
                className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors duration-200 ${
                  bottomMascotEnabled
                    ? "bg-emerald-500"
                    : isDark
                    ? "bg-slate-700"
                    : "bg-slate-300"
                }`}
              >
                <span
                  className={`inline-block h-5 w-5 transform rounded-full bg-white shadow-md transition-transform duration-200 ${
                    bottomMascotEnabled ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </span>
              <span
                className={`text-xs font-extrabold uppercase tracking-wider w-8 ${
                  bottomMascotEnabled
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-slate-500 dark:text-slate-400"
                }`}
              >
                {bottomMascotEnabled ? "On" : "Off"}
              </span>
            </label>
          </div>
        </div>
      </div>
    </>
  );
}
