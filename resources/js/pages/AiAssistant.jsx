// AI Assistant — its own sidebar page (Malik, 2026-12-25), moved out
// of global Settings. Reuses ModuleSettingsPanel so it loads/saves
// only the Cube AI fields through the same /api/settings API.
import ModuleSettingsPanel from "@/components/settings/ModuleSettingsPanel.jsx";
import { usePageTitle } from "@/utils/usePageTitle.js";

export default function AiAssistant() {
  usePageTitle("AI Assistant - Karobar App");
  return (
    <div className="w-full max-w-none space-y-5">
      <ModuleSettingsPanel module="ai" />
    </div>
  );
}
