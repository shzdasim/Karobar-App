import React, { Suspense, lazy, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  MapPinIcon,
  MapIcon,
  BuildingStorefrontIcon,
  UserGroupIcon,
  ClockIcon,
  Cog6ToothIcon,
} from '@heroicons/react/24/outline';
import { usePermissions } from '@/api/usePermissions.js';

const LiveTracking = lazy(() => import('./LiveTracking.jsx'));
const TerritoryManagement = lazy(() => import('./TerritoryManagement.jsx'));
const ShopLocations = lazy(() => import('./ShopLocations.jsx'));
const BookerAssignments = lazy(() => import('./BookerAssignments.jsx'));
const VisitHistory = lazy(() => import('./VisitHistory.jsx'));
const TrackingSettings = lazy(() => import('./TrackingSettings.jsx'));

const TABS = [
  {
    key: 'live',
    label: 'Live Tracking',
    icon: MapPinIcon,
    perms: ['field_force.tracking.view', 'field_force.view', 'field_force.manage', 'booker.manage'],
  },
  {
    key: 'territories',
    label: 'Territories',
    icon: MapIcon,
    perms: ['field_force.view', 'field_force.manage', 'booker.routes.view', 'booker.routes.manage', 'booker.manage'],
  },
  {
    key: 'shops',
    label: 'Shop Locations',
    icon: BuildingStorefrontIcon,
    perms: ['field_force.view', 'field_force.manage', 'booker.routes.view', 'booker.routes.manage', 'booker.manage'],
  },
  {
    key: 'assignments',
    label: 'Booker Assignments',
    icon: UserGroupIcon,
    perms: ['field_force.view', 'field_force.manage', 'booker.routes.view', 'booker.routes.manage', 'booker.manage'],
  },
  {
    key: 'visits',
    label: 'Visit History',
    icon: ClockIcon,
    perms: ['field_force.tracking.view', 'field_force.view', 'field_force.manage', 'booker.manage'],
  },
  {
    key: 'settings',
    label: 'Tracking Settings',
    icon: Cog6ToothIcon,
    perms: ['field_force.settings.manage', 'field_force.manage', 'booker.manage'],
  },
];

export default function FieldForceManagement() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { loading: permsLoading, has } = usePermissions();

  const visibleTabs = useMemo(() => {
    if (permsLoading) return TABS;
    return TABS.filter((t) => t.perms.some((p) => has(p)));
  }, [permsLoading, has]);

  const requestedTab = searchParams.get('ff_tab') || searchParams.get('tab') || 'live';
  const activeTab = useMemo(() => {
    if (visibleTabs.some((t) => t.key === requestedTab)) return requestedTab;
    return visibleTabs[0]?.key || 'live';
  }, [visibleTabs, requestedTab]);

  const handleTabChange = (key) => {
    setSearchParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        p.set('ff_tab', key);
        return p;
      },
      { replace: true }
    );
  };

  return (
    <div className="space-y-4">
      {/* Reactive Tab Bar */}
      <div className="flex flex-wrap items-center gap-1.5 p-1.5 rounded-2xl bg-white/75 dark:bg-slate-900/75 backdrop-blur border border-slate-200/80 dark:border-slate-700/80 shadow-sm">
        {visibleTabs.map((t) => {
          const Icon = t.icon;
          const isActive = activeTab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => handleTabChange(t.key)}
              style={
                isActive
                  ? { backgroundColor: 'var(--color-brand-primary)' }
                  : undefined
              }
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold transition ${
                isActive
                  ? 'text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="w-4 h-4" />
              {t.label}
            </button>
          );
        })}
      </div>

      {/* Active Tab View */}
      <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading module...</div>}>
        {activeTab === 'live' && <LiveTracking />}
        {activeTab === 'territories' && <TerritoryManagement />}
        {activeTab === 'shops' && <ShopLocations />}
        {activeTab === 'assignments' && <BookerAssignments />}
        {activeTab === 'visits' && <VisitHistory />}
        {activeTab === 'settings' && <TrackingSettings />}
      </Suspense>
    </div>
  );
}
