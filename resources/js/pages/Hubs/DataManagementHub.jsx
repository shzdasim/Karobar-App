import React, { lazy } from 'react';
import { IconServer as ServerIcon, IconUpload as ArrowUpTrayIcon, IconServer2 as ServerStackIcon } from "@tabler/icons-react";
import TabbedHub from '@/components/TabbedHub.jsx';

const BackupsIndex = lazy(() => import('../Backups/Index.jsx'));
const SqliteImportPage = lazy(() => import('../SqliteImportPage.jsx'));
// Backup & Server (diagnostics, sessions, terminals, pairing) moved
// here from global Settings (Malik, 2026-12-25): Backups & Data is
// its home. Same component, same APIs, same setting.view gate it had
// inside Settings.
const ServerDashboard = lazy(() => import('../ServerDashboard.jsx'));

const TABS = [
  { key: 'backups', label: 'Backups & Storage', icon: ServerIcon, perms: ['backup.view'], component: BackupsIndex },
  { key: 'server', label: 'Backup & Server', icon: ServerStackIcon, perms: ['setting.view'], component: ServerDashboard },
  { key: 'sqlite-import', label: 'SQLite Data Import', icon: ArrowUpTrayIcon, perms: ['sqlite-import.manage'], component: SqliteImportPage },
];

export default function DataManagementHub() {
  return <TabbedHub tabs={TABS} defaultTab="backups" label="Backups & Data sections" />;
}
