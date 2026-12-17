import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";

import { AuthProvider, useAuth } from "./context/AuthContext.jsx";
import { LicenseProvider } from "./context/LicenseContext.jsx";
import { ThemeProvider } from "./context/ThemeContext.jsx";
import { SaleSystemProvider } from "./context/SaleSystemContext.jsx";
import { CurrencyProvider } from "./context/CurrencyContext.jsx";
import Routing from "./routes/index.jsx";
import { initAxiosAuth } from "./context/axiosSetup.js";
import { installElectronIntegration } from "./utils/shortcutModifier.js";
import { installPrintPopupShortcuts } from "./utils/printHelper.js";
import PrintPopup from "./components/PrintPopup.jsx";
import GlobalShortcuts from "./components/GlobalShortcuts.jsx";
import { DirtyFormGuardProvider } from "./context/DirtyFormGuardContext.jsx";
initAxiosAuth();
installElectronIntegration();
installPrintPopupShortcuts();

ReactDOM.createRoot(document.getElementById("app")).render(
  <BrowserRouter>
    <AuthProvider>
      <LicenseProvider>
        <ThemeProvider>
          <SaleSystemProvider>
            <CurrencyProvider>
              <DirtyFormGuardProvider>
              <Routing />
              <GlobalShortcuts />
              <PrintPopup />
              </DirtyFormGuardProvider>
            </CurrencyProvider>
          </SaleSystemProvider>
        </ThemeProvider>
      </LicenseProvider>
    </AuthProvider>
  </BrowserRouter>
);
