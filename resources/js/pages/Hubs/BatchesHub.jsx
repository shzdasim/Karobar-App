import React, { lazy } from 'react';
import { IconBolt as BoltIcon, IconClock as ClockIcon } from "@tabler/icons-react";
import TabbedHub from '@/components/TabbedHub.jsx';

const ProductBatchWorkbench = lazy(() => import('../Batches/ProductBatchWorkbench.jsx'));
const BatchExpiryTracking = lazy(() => import('../BatchExpiry/BatchExpiryTracking.jsx'));

const TABS = [
  { key: 'product-batches', label: 'Product Batches', icon: BoltIcon, perms: ['product.view', 'product.update', 'batch-expiry.view'], component: ProductBatchWorkbench },
  { key: 'batch-expiry', label: 'Batch & Expiry', icon: ClockIcon, perms: ['batch-expiry.view'], component: BatchExpiryTracking },
];

export default function BatchesHub() {
  return <TabbedHub tabs={TABS} defaultTab="product-batches" />;
}
