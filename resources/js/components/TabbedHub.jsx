import React, { Suspense, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { usePermissions } from '@/api/usePermissions.js';

export default function TabbedHub({ tabs = [], defaultTab }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { loading: permsLoading, has } = usePermissions();

  const visibleTabs = useMemo(() => {
    if (permsLoading) return tabs;
    return tabs.filter((t) => !t.perms || t.perms.length === 0 || t.perms.some((p) => has(p)));
  }, [permsLoading, has, tabs]);

  const requested = searchParams.get('tab') || defaultTab || visibleTabs[0]?.key;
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
      <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 dark:border-slate-800 pb-2">
        {visibleTabs.map((t) => {
          const Icon = t.icon;
          const isActive = activeTab?.key === t.key;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => handleSelect(t.key)}
              style={isActive ? { backgroundColor: 'var(--color-brand-primary)' } : undefined}
              className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
                isActive
                  ? 'text-white shadow-sm'
                  : 'text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800'
              }`}
            >
              {Icon && <Icon className="w-4 h-4" />}
              {t.label}
            </button>
          );
        })}
      </div>

      <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading module...</div>}>
        {ActiveComponent ? <ActiveComponent /> : null}
      </Suspense>
    </div>
  );
}
