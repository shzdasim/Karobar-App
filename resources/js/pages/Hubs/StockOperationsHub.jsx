import React, { lazy } from 'react';
import { ArrowsRightLeftIcon, ClipboardDocumentCheckIcon, ShieldExclamationIcon } from '@heroicons/react/24/outline';
import TabbedHub from '@/components/TabbedHub.jsx';

const StockAdjustmentsIndex = lazy(() => import('../stock-adjustments/index.jsx'));
const StocktakeIndex = lazy(() => import('../stocktake/index.jsx'));
const StockDisposalsIndex = lazy(() => import('../StockDisposals/index.jsx'));

const TABS = [
  { key: 'stock-adjustments', label: 'Stock Adjustments', icon: ArrowsRightLeftIcon, perms: ['stock-adjustment.view'], component: StockAdjustmentsIndex },
  { key: 'stocktake-sessions', label: 'Stocktake Sessions', icon: ClipboardDocumentCheckIcon, perms: ['stocktake.view'], component: StocktakeIndex },
  { key: 'stock-disposals', label: 'Quarantine & Disposal', icon: ShieldExclamationIcon, perms: ['stock-disposal.view'], component: StockDisposalsIndex },
];

export default function StockOperationsHub() {
  return <TabbedHub tabs={TABS} defaultTab="stock-adjustments" />;
}
