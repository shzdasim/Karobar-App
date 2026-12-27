// AI Assistant — sidebar page (Malik, 2026-12-25). Configuration
// (Cube providers/models/limits) lives in Settings -> AI Assistant
// (Malik, 2026-12-27); this page shows today's usage and how to open
// Cube, with a gear button to the settings tab. Same usage summary
// source as before (GET /api/settings -> cube_usage_summary).
import { useEffect, useState } from "react";
import axios from "axios";
import { usePageTitle } from "@/utils/usePageTitle.js";
import SettingsGearLink from "@/components/settings/SettingsGearLink.jsx";
import { usePermissions } from "@/api/usePermissions.js";

export default function AiAssistant() {
  usePageTitle("AI Assistant - Karobar App");
  const { loading: permsLoading, has } = usePermissions();
  const [usage, setUsage] = useState(null);

  useEffect(() => {
    if (permsLoading || !has("setting.view")) return;
    axios.get("/api/settings")
      .then(({ data }) => setUsage(data?.cube_usage_summary || null))
      .catch(() => setUsage(null));
  }, [permsLoading, has]);

  const groq = usage?.groq || {};
  const gemini = usage?.gemini || {};

  return (
    <div className="w-full max-w-none space-y-5" data-ai-assistant-page>
      <div className="settings-panel">
        <div className="settings-heading">
          <div className="min-w-0">
            <h1 className="settings-title">AI Assistant</h1>
            <p className="settings-subtitle">
              Cube helps inside Karobar — press Alt+G anywhere to open the
              Guide Bot. Providers, models and daily limits are set in
              Settings → AI Assistant.
            </p>
          </div>
          <SettingsGearLink tab="ai" label="AI Settings" />
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="settings-block">
          <div className="settings-body">
            <div className="settings-stat-label">Groq usage today</div>
            <div className="text-2xl font-bold">
              {groq.request_count ?? "—"}<span className="text-sm text-slate-500"> requests · {groq.status || "ready"}</span>
            </div>
          </div>
        </div>
        <div className="settings-block">
          <div className="settings-body">
            <div className="settings-stat-label">Gemini usage today</div>
            <div className="text-2xl font-bold">
              {gemini.request_count ?? "—"}<span className="text-sm text-slate-500"> requests · {gemini.status || "ready"}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
