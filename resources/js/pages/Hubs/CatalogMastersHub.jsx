import React, { lazy } from 'react';
import { Squares2X2Icon, TagIcon, TruckIcon } from '@heroicons/react/24/outline';
import TabbedHub from '@/components/TabbedHub.jsx';

const Categories = lazy(() => import('../Categories.jsx'));
const Brands = lazy(() => import('../Brands/index.jsx'));
const Suppliers = lazy(() => import('../Suppliers/index.jsx'));

const TABS = [
  { key: 'categories', label: 'Categories', icon: Squares2X2Icon, perms: ['category.view'], component: Categories },
  { key: 'brands', label: 'Brands', icon: TagIcon, perms: ['brand.view'], component: Brands },
  { key: 'suppliers', label: 'Suppliers', icon: TruckIcon, perms: ['supplier.view'], component: Suppliers },
];

export default function CatalogMastersHub() {
  return <TabbedHub tabs={TABS} defaultTab="categories" />;
}
