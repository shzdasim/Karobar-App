import React, { Suspense, useMemo } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import SettingsGearLink from '@/components/settings/SettingsGearLink.jsx';
import { usePermissions } from '@/api/usePermissions.js';
import useRovingTabs from '@/hooks/useRovingTabs.js';

export default function TabbedHub({ tabs = [], defaultTab, label = "Sections", gearTab = null, gearLabel = "Settings", redirects = null }) {
  const navigate = useNavigate();
  const { tabListProps, tabProps } = useRovingTabs();
  const [searchParams, setSearchParams] = useSearchParams();
  const { loading: permsLoading, has } = usePermissions();

  const visibleTabs = useMemo(() => {
    if (permsLoading) return tabs;
    return tabs.filter((t) => !t.perms || t.perms.length === 0 || t.perms.some((p) => has(p)));
  }, [permsLoading, has, tabs]);

  const requested = searchParams.get('tab') || defaultTab || visibleTabs[0]?.key;
  // Old module Settings-tab URLs land on the one Settings page.
  React.useEffect(() => {
    const to = redirects && searchParams.get('tab') ? redirects[searchParams.get('tab')] : null;
    if (to) navigate(to, { replace: true });
  }, [searchParams, redirects, navigate]);
  const activeTab = useMemo(() => {
    return visibleTabs.find((t) => t.key === requested) || visibleTabs[0] || null;
  }, [visibleTabs, requested]);

  const handleSelect = (key) => {
    setSearchParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        p.set('tab', key);
        return p;
      },
      { replace: true }
    );
  };

  const ActiveComponent = activeTab?.component;

  return (
    <div className="space-y-4">
      <div
        role="tablist"
        aria-label={label}
        aria-orientation="horizontal"
        {...tabListProps}
        className="flex flex-nowrap items-center gap-2 border-b border-gray-200 dark:border-slate-800 pb-2 overflow-x-auto"
      >
        {visibleTabs.map((t) => {
          const Icon = t.icon;
          const isActive = activeTab?.key === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              id={`hub-tab-${t.key}`}
              aria-selected={isActive}
              aria-controls={`hub-panel-${t.key}`}
              {...tabProps(isActive)}
              onClick={() => handleSelect(t.key)}
              className={`karobar-tab shrink-0 whitespace-nowrap px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
                isActive ? 'is-active shadow-sm' : ''
              }`}
            >
              {Icon && <Icon className="w-4 h-4" />}
              {t.label}
            </button>
          );
        })}
        {gearTab && <SettingsGearLink tab={gearTab} label={gearLabel} />}
      </div>

      <div
        role="tabpanel"
        id={activeTab ? `hub-panel-${activeTab.key}` : undefined}
        aria-labelledby={activeTab ? `hub-tab-${activeTab.key}` : undefined}
      >
        <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading module...</div>}>
          {ActiveComponent ? <ActiveComponent /> : null}
        </Suspense>
      </div>
    </div>
  );
}
