import React, { lazy } from 'react';
import { IconServer as ServerIcon } from "@tabler/icons-react";
import TabbedHub from '@/components/TabbedHub.jsx';

const BackupsIndex = lazy(() => import('../Backups/Index.jsx'));

// Backups & Data keeps backup operations (run / restore / download).
// Configuration — schedule, storage, encryption, server mode,
// terminals, SQLite import — lives in Settings -> Backup & Server
// (Malik, 2026-12-27). Old ?tab=server / ?tab=sqlite-import links
// redirect there; the gear button deep-links to the same tab.
const TABS = [
  { key: 'backups', label: 'Backups & Storage', icon: ServerIcon, perms: ['backup.view'], component: BackupsIndex },
];

export default function DataManagementHub() {
  return (
    <TabbedHub
      tabs={TABS}
      defaultTab="backups"
      label="Backups & Data sections"
      gearTab="backup"
      gearLabel="Backup & Server Settings"
      redirects={{ server: '/settings?tab=backup', 'sqlite-import': '/settings?tab=backup' }}
    />
  );
}
