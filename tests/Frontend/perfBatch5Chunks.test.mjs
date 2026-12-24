// Perf Batch 5 Lane 2 (chunks/CSS): datepicker, Settings tabs, HR tabs
// and theme CSS must stay out of the initial/parent bundles.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const read = (p) => fs.readFileSync(path.join(process.cwd(), p), "utf8");

test("datepicker: react-datepicker only in the lazy calendar chunk", () => {
  const shell = read("resources/js/components/ModernDatePicker.jsx");
  assert.doesNotMatch(shell, /from "react-datepicker"/);
  assert.doesNotMatch(shell, /react-datepicker\/dist/);
  assert.match(shell, /import\("\.\/ModernDatePickerCalendar\.jsx"\)/);
  // Loads on interaction, first click/key still opens the calendar.
  assert.match(shell, /onPointerEnter/);
  assert.match(shell, /setAutoOpen\(true\)/);
  const cal = read("resources/js/components/ModernDatePickerCalendar.jsx");
  assert.match(cal, /from "react-datepicker"/);
  assert.match(cal, /portalId="datepicker-portal"/);
  assert.match(cal, /calendarClassName="modern-datepicker-calendar"/);
});

test("settings: every tab component is lazy, shell keeps tabs/search/hash", () => {
  const s = read("resources/js/pages/Setting.jsx");
  const panel = read("resources/js/components/settings/ModuleSettingsPanel.jsx");
  for (const name of [
    "GeneralSetting", "ThemeSetting",
    "UserManual", "LicenseSetting", "SmtpSetting",
  ]) {
    assert.match(s, new RegExp(`const ${name} = lazy\\(`), name);
    assert.doesNotMatch(s, new RegExp(`^import ${name} from`, "m"), name);
  }
  // Module Settings sections are lazy in the module panel.
  for (const name of [
    "SaleSystemSetting", "PrinterSetting", "DocumentSharingSetting",
    "ImageFinderSetting", "OperatorPinSetting", "PharmacyClinicalSetting",
    "FbrSetting", "LoyaltySetting", "InsuranceSetting", "HomeUseSetting",
    "AdvanceTaxSetting", "ZakatSetting", "RefillSetting", "CubeAiSetting",
  ]) {
    assert.match(panel, new RegExp(`const ${name} = lazy\\(`), name);
    assert.doesNotMatch(panel, new RegExp(`^import ${name} from`, "m"), name);
  }
  // ServerDashboard is lazy in its Backups & Data home (Malik 2026-12-25).
  const hub = read("resources/js/pages/Hubs/DataManagementHub.jsx");
  assert.match(hub, /const ServerDashboard = lazy\(/);
  assert.doesNotMatch(s, /from "react-filepond"/);
  assert.match(s, /<Suspense/);
  assert.match(s, /resolveHashDestination/);
});

test("hr: five lazy tab chunks, ?tab= + legacy names preserved", () => {
  const s = read("resources/js/pages/HrPayroll/HrPayrollCenter.jsx");
  for (const name of [
    "HrEmployeesTab", "HrAttendanceTab", "HrSalaryTab",
    "HrAdvanceMoneyTab", "HrCommissionTab",
  ]) {
    assert.match(s, new RegExp(`const ${name} = lazy\\(\\(\\) => import\\("\\./${name}\\.jsx"\\)\\)`));
  }
  assert.match(s, /directory: "employees"/);
  assert.match(s, /normalizeHrTab\(searchParams\.get\("tab"\)\)/);
  // ctx handed to tabs covers every name a tab destructures.
  const ctxBlock = s.match(/const hrCtx = \{([^}]*)\}/)[1];
  const ctxNames = new Set(ctxBlock.split(",").map((x) => x.trim()).filter(Boolean));
  for (const name of [
    "HrEmployeesTab", "HrAttendanceTab", "HrSalaryTab",
    "HrAdvanceMoneyTab", "HrCommissionTab",
  ]) {
    const tab = read(`resources/js/pages/HrPayroll/${name}.jsx`);
    const destructure = tab.match(/const \{([^}]*)\} = ctx;/)[1];
    for (const n of destructure.split(",").map((x) => x.trim()).filter(Boolean)) {
      assert.ok(ctxNames.has(n), `${name} needs ctx.${n}`);
    }
  }
});

test("theme css: single Graphite theme, no theme sheets or loader", () => {
  const appCss = read("resources/css/app.css");
  assert.doesNotMatch(appCss, /@import '\.\/themes\//);
  assert.match(appCss, /--color-brand-primary: #0E7490/);
  assert.throws(() => read("resources/js/utils/themeCss.js"));
});
