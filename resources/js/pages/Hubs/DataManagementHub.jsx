import React, { lazy } from 'react';
import { IconServer as ServerIcon, IconUpload as ArrowUpTrayIcon } from "@tabler/icons-react";
import TabbedHub from '@/components/TabbedHub.jsx';

const BackupsIndex = lazy(() => import('../Backups/Index.jsx'));
const SqliteImportPage = lazy(() => import('../SqliteImportPage.jsx'));

const TABS = [
  { key: 'backups', label: 'Backups & Storage', icon: ServerIcon, perms: ['backup.view'], component: BackupsIndex },
  { key: 'sqlite-import', label: 'SQLite Data Import', icon: ArrowUpTrayIcon, perms: ['sqlite-import.manage'], component: SqliteImportPage },
];

export default function DataManagementHub() {
  return <TabbedHub tabs={TABS} defaultTab="backups" />;
}
