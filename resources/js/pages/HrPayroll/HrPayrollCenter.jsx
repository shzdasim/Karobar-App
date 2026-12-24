import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import React, { useState, useEffect, useMemo, useCallback, lazy, Suspense } from "react";
import useFormArrowNavigation from "@/hooks/useFormArrowNavigation.js";
import useModalFocusTrap from "@/hooks/useModalFocusTrap.js";
import ModernDatePicker from "@/components/ModernDatePicker.jsx";
import { useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { useTheme } from "@/context/ThemeContext.jsx";
import { getThemeButtonClasses } from "@/utils/buttonStyles.js";
import { PrintIcon } from "@/components/ActionIcons.jsx";
import {
  advanceEquation,
  advanceSourceNote,
  advanceWhatLabel,
  cancelledAdvanceCount,
  cleanAdvanceNote,
  isCancelledAdvance,
  visibleAdvances,
  visibleHistoryTimeline,
} from "./hrAdvanceSimple.js";
import { IconUsersGroup as UserGroupIcon, IconClock as ClockIcon, IconCash as BanknotesIcon, IconTrophy as TrophyIcon, IconPlus as PlusIcon, IconFileText as DocumentTextIcon, IconCalendarStats as CalendarDaysIcon, IconSparkles as SparklesIcon, IconX as XMarkIcon, IconAlertTriangle as ExclamationTriangleIcon, IconArrowsExchange as ArrowsRightLeftIcon } from "@tabler/icons-react";


// Perf Batch 5: each HR tab is its own lazy chunk — opening HR parses
// the shell + active tab only. ?tab= deep links and legacy tab names
// are handled by normalizeHrTab below, unchanged.
const HrEmployeesTab = lazy(() => import("./HrEmployeesTab.jsx"));
const HrAttendanceTab = lazy(() => import("./HrAttendanceTab.jsx"));
const HrSalaryTab = lazy(() => import("./HrSalaryTab.jsx"));
const HrAdvanceMoneyTab = lazy(() => import("./HrAdvanceMoneyTab.jsx"));
const HrCommissionTab = lazy(() => import("./HrCommissionTab.jsx"));
import {
  DEPARTMENTS,
  COMMISSION_TYPES,
  normalizeHrMethod,
  matchingTreasuryAccounts,
  defaultTreasuryAccountId,
  PAYMENT_SOURCES,
  sourceFromAdvance,
  paymentSourceLabel,
  paidLabel,
  attendanceLabel,
  historyKindLabel,
} from "./hrShared.js";

// Clear top tabs (Malik redesign). Old links (?tab=directory / payroll /
// commissions) keep working by mapping onto the new tab keys.
const HR_TABS = [
  { key: "employees", label: "Employees" },
  { key: "attendance", label: "Attendance" },
  { key: "payroll", label: "Salary" },
  { key: "advances", label: "Advance Money" },
  { key: "commissions", label: "Sales Commission" },
];
const LEGACY_TAB_MAP = {
  directory: "employees",
  employees: "employees",
  attendance: "attendance",
  payroll: "payroll",
  advances: "advances",
  advance: "advances",
  commissions: "commissions",
  commission: "commissions",
  "sales-commission": "commissions",
};
const normalizeHrTab = (t) => LEGACY_TAB_MAP[t] || "employees";

export default function HrPayrollCenter() {
  const formArrowRef = useFormArrowNavigation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { isDark, theme } = useTheme();

  const [activeTab, setActiveTab] = useState(() => normalizeHrTab(searchParams.get("tab")));

  useEffect(() => {
    const t = searchParams.get("tab");
    if (t) setActiveTab(normalizeHrTab(t));
  }, [searchParams]);

  const switchTab = (tabKey) => {
    setActiveTab(tabKey);
    setSearchParams({ tab: tabKey });
  };

  // Arrow keys move between tabs (roving tabindex), Home/End jump to ends.
  const handleTabKeyDown = (e, index) => {
    let next = null;
    if (e.key === "ArrowRight") next = (index + 1) % HR_TABS.length;
    else if (e.key === "ArrowLeft") next = (index - 1 + HR_TABS.length) % HR_TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = HR_TABS.length - 1;
    if (next === null) return;
    e.preventDefault();
    switchTab(HR_TABS[next].key);
    document.getElementById(`hr-tab-${HR_TABS[next].key}`)?.focus();
  };

  // Theme colors
  const themeColors = useMemo(
    () => ({
      primary: theme?.primary_color || "#3b82f6",
      primaryHover: theme?.primary_hover || "#2563eb",
      primaryLight: theme?.primary_light || "#dbeafe",
      secondary: theme?.secondary_color || "#8b5cf6",
      secondaryHover: theme?.secondary_hover || "#7c3aed",
      secondaryLight: theme?.secondary_light || "#ede9fe",
      tertiary: theme?.tertiary_color || "#06b6d4",
      tertiaryHover: theme?.tertiary_hover || "#0891b2",
      danger: theme?.danger_color || "#ef4444",
    }),
    [theme]
  );

  const buttonStyle = theme?.button_style || "modern";
  const btnClasses = useMemo(
    () => getThemeButtonClasses(buttonStyle, themeColors, isDark),
    [buttonStyle, themeColors, isDark]
  );
  const btnPrimary = btnClasses.primary;
  const btnSecondary = btnClasses.secondary;

  const todayIso = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const currentMonthIso = useMemo(() => new Date().toISOString().slice(0, 7), []);

  // Shared Data State
  const [overview, setOverview] = useState(null);
  const [employees, setEmployees] = useState([]);
  const [systemUsers, setSystemUsers] = useState([]);
  const [treasuryAccounts, setTreasuryAccounts] = useState([]);
  const [loading, setLoading] = useState(false);

  // Tab 1: Directory Filters & Employee Modal
  const [empSearch, setEmpSearch] = useState("");
  const [empDeptFilter, setEmpDeptFilter] = useState("all");
  const [empStatusFilter, setEmpStatusFilter] = useState("all");
  const [employeeModalOpen, setEmployeeModalOpen] = useState(false);
  const [editingEmployee, setEditingEmployee] = useState(null);
  const [savingEmployee, setSavingEmployee] = useState(false);
  const [empForm, setEmpForm] = useState({
    employee_code: "",
    user_id: "",
    name: "",
    phone: "",
    email: "",
    cnic: "",
    address: "",
    department: "Sales & Counter",
    designation: "Sales Associate",
    employment_type: "full_time",
    joining_date: todayIso,
    shift_name: "Morning Shift",
    shift_start: "09:00",
    shift_end: "18:00",
    working_days_per_month: "26",
    basic_salary: "0",
    default_allowances: "0",
    hourly_overtime_rate: "0",
    commission_type: "none",
    commission_rate: "0",
    monthly_sales_target: "0",
    target_bonus_amount: "0",
    payment_method: "cash",
    bank_name: "",
    bank_account_number: "",
    status: "active",
    notes: "",
  });

  // Tab 2: Attendance Sheet State
  const [attendanceDate, setAttendanceDate] = useState(todayIso);
  const [attendanceSheet, setAttendanceSheet] = useState([]);
  const [loadingAttendance, setLoadingAttendance] = useState(false);
  const [savingAttendance, setSavingAttendance] = useState(false);

  // Tab 3: Payroll & Advances State
  const [selectedPayrollMonth, setSelectedPayrollMonth] = useState(currentMonthIso);
  const [autoDeductAdvances, setAutoDeductAdvances] = useState(true);
  const [payrollRuns, setPayrollRuns] = useState([]);
  const [activeRunId, setActiveRunId] = useState(null);
  const [generatingPayroll, setGeneratingPayroll] = useState(false);
  const [advances, setAdvances] = useState([]);
  const [advanceEmployeeFilter, setAdvanceEmployeeFilter] = useState("all");
  const [advanceSearch, setAdvanceSearch] = useState("");
  const [showCancelledAdvances, setShowCancelledAdvances] = useState(false);
  const [showCancelledHistory, setShowCancelledHistory] = useState(false);
  const [advanceModalOpen, setAdvanceModalOpen] = useState(false);
  const [editingAdvance, setEditingAdvance] = useState(null);
  const [savingAdvance, setSavingAdvance] = useState(false);
  const [advanceForm, setAdvanceForm] = useState({
    employee_id: "",
    type: "advance",
    amount: "",
    date: todayIso,
    payment_source: "cash_drawer",
    payment_method: "cash",
    account_id: "",
    cheque_status: "pending",
    reference_number: "",
    description: "",
  });

  // Employee History (full record for one employee)
  const [historyEmployee, setHistoryEmployee] = useState(null);
  const [historyData, setHistoryData] = useState(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [historyMonth, setHistoryMonth] = useState(currentMonthIso);

  // Change salary, pay salary and salary slip boxes
  const [editingPayslip, setEditingPayslip] = useState(null);
  const [payslipForm, setPayslipForm] = useState({
    basic_salary: "0",
    allowances: "0",
    overtime_pay: "0",
    sales_commission: "0",
    target_bonus: "0",
    other_bonus: "0",
    absence_deduction: "0",
    late_or_fine_deduction: "0",
    advance_deduction: "0",
    other_deduction: "0",
    notes: "",
  });
  const [savingPayslip, setSavingPayslip] = useState(false);

  const [payingPayslip, setPayingPayslip] = useState(null);
  const [payAllRunModal, setPayAllRunModal] = useState(null);
  const [payForm, setPayForm] = useState({
    payment_method: "cash",
    account_id: "",
    cheque_status: "pending",
    date: todayIso,
  });
  useDirtyFormGuard({ id: editingEmployee ? `employee-edit-${editingEmployee.id}` : "employee-create", label: editingEmployee ? "Edit Employee" : "New Employee", value: empForm, setValue: setEmpForm, enabled: employeeModalOpen, ready: employeeModalOpen, baselineKey: String(editingEmployee?.id || "create") });
  useDirtyFormGuard({ id: editingAdvance ? `staff-advance-edit-${editingAdvance.id}` : "staff-advance-create", label: editingAdvance ? "Change Advance Money" : "Give Advance", value: advanceForm, setValue: setAdvanceForm, enabled: advanceModalOpen, ready: advanceModalOpen, baselineKey: String(editingAdvance?.id || "create") });
  useDirtyFormGuard({ id: editingPayslip ? `payslip-edit-${editingPayslip.id}` : "payslip-edit", label: "Change Salary", value: payslipForm, setValue: setPayslipForm, enabled: Boolean(editingPayslip), ready: Boolean(editingPayslip), baselineKey: String(editingPayslip?.id || "none") });
  useDirtyFormGuard({ id: "payslip-pay", label: "Pay Salary", value: payForm, setValue: setPayForm, enabled: Boolean(payingPayslip), ready: Boolean(payingPayslip), baselineKey: String(payingPayslip?.id || "none") });
  const [processingPayment, setProcessingPayment] = useState(false);
  const [printingPayslip, setPrintingPayslip] = useState(null);

  // Tab 4: Sales Commissions State
  const [commReport, setCommReport] = useState({
    summary: {
      total_invoices: 0,
      total_gross_sales: 0,
      total_net_sales: 0,
      total_gross_profit: 0,
      total_commissions: 0,
      total_target_bonuses: 0,
      total_incentives: 0,
    },
    rows: [],
  });
  const [loadingCommissions, setLoadingCommissions] = useState(false);

  const fmtCurrency = (val) =>
    Number(val || 0).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  const monthLabel = (month) => {
    if (!month || month === "all") return "All time";
    const [y, m] = String(month).split("-").map(Number);
    return new Date(y, (m || 1) - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  };
  const commFrom = `${selectedPayrollMonth}-01`;
  const commTo = (() => {
    const [y, m] = selectedPayrollMonth.split("-").map(Number);
    return `${selectedPayrollMonth}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`;
  })();

  // Fetch core data
  const fetchCoreData = useCallback(async () => {
    setLoading(true);
    try {
      const [ovRes, empRes, usrRes, accRes] = await Promise.all([
        axios.get("/api/hr/overview", {
          params: { month: selectedPayrollMonth, attendance_date: attendanceDate },
        }),
        axios.get("/api/hr/employees"),
        axios.get("/api/users", { params: { per_page: 200 } }).catch(() => ({ data: [] })),
        axios.get("/api/accounts").catch(() => ({ data: [] })),
      ]);

      setOverview(ovRes.data);
      setEmployees(Array.isArray(empRes.data) ? empRes.data : []);
      const uList = Array.isArray(usrRes.data)
        ? usrRes.data
        : Array.isArray(usrRes.data?.data)
        ? usrRes.data.data
        : [];
      setSystemUsers(uList);
      setTreasuryAccounts(
        Array.isArray(accRes.data)
          ? accRes.data
          : Array.isArray(accRes.data?.accounts)
          ? accRes.data.accounts
          : []
      );
    } catch (err) {
      console.error(err);
      toast.error("Could not load employees and salary. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [selectedPayrollMonth, attendanceDate]);

  const fetchAttendanceSheet = useCallback(async (dateToLoad) => {
    setLoadingAttendance(true);
    try {
      const { data } = await axios.get("/api/hr/attendance", {
        params: { date: dateToLoad },
      });
      setAttendanceSheet(Array.isArray(data?.sheet) ? data.sheet : []);
    } catch {
      toast.error("Could not load attendance. Please try again.");
    } finally {
      setLoadingAttendance(false);
    }
  }, []);

  const fetchPayrollAndAdvances = useCallback(async () => {
    try {
      // Perf Batch 4: list is summaries only (was every run's every
      // item, 1.7MB+ growing monthly); the selected month's run loads
      // its items on demand and is merged into the list.
      const [runsRes, advRes] = await Promise.all([
        axios.get("/api/hr/payroll-runs", { params: { summary: 1 } }),
        axios.get("/api/hr/advances", { params: { month: selectedPayrollMonth, include_deleted: 1 } }),
      ]);
      let runs = Array.isArray(runsRes.data) ? runsRes.data : [];
      const monthRun = runs.find((r) => r.period_month === selectedPayrollMonth);
      if (monthRun) {
        try {
          const { data: fullRun } = await axios.get(`/api/hr/payroll-runs/${monthRun.id}`);
          if (fullRun && fullRun.id) {
            runs = runs.map((r) => (r.id === fullRun.id ? fullRun : r));
          }
        } catch {
          /* keep summary; items area stays empty until next load */
        }
      }
      setPayrollRuns(runs);
      setAdvances(Array.isArray(advRes.data) ? advRes.data : []);
      setActiveRunId(monthRun ? monthRun.id : null);
    } catch {
      /* ignore */
    }
  }, [selectedPayrollMonth]);

  const fetchCommissions = useCallback(async () => {
    setLoadingCommissions(true);
    try {
      const { data } = await axios.get("/api/hr/commissions", {
        params: { from: commFrom, to: commTo },
      });
      if (data) setCommReport(data);
    } catch {
      toast.error("Could not load sales commission. Please try again.");
    } finally {
      setLoadingCommissions(false);
    }
  }, [commFrom, commTo]);

  useEffect(() => {
    fetchCoreData();
  }, [fetchCoreData]);

  useEffect(() => {
    if (activeTab !== "attendance") return;
    fetchAttendanceSheet(attendanceDate);
  }, [activeTab, attendanceDate, fetchAttendanceSheet]);

  useEffect(() => {
    if (activeTab !== "payroll" && activeTab !== "advances") return;
    fetchPayrollAndAdvances();
  }, [activeTab, fetchPayrollAndAdvances]);

  useEffect(() => {
    if (activeTab !== "commissions") return;
    fetchCommissions();
  }, [activeTab, fetchCommissions]);

  // Filtered employees for Tab 1
  const filteredEmployees = useMemo(() => {
    const q = empSearch.trim().toLowerCase();
    return employees.filter((e) => {
      if (empDeptFilter !== "all" && e.department !== empDeptFilter) return false;
      if (empStatusFilter !== "all" && e.status !== empStatusFilter) return false;
      if (
        q &&
        !String(e.name || "").toLowerCase().includes(q) &&
        !String(e.employee_code || "").toLowerCase().includes(q) &&
        !String(e.phone || "").toLowerCase().includes(q) &&
        !String(e.designation || "").toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [employees, empSearch, empDeptFilter, empStatusFilter]);

  // Open Add Employee Modal
  const handleOpenAddEmployee = async () => {
    let nextCode = "EMP-0001";
    try {
      const { data } = await axios.get("/api/hr/employees/new-code");
      if (data?.employee_code) nextCode = data.employee_code;
    } catch {
      /* ignore */
    }
    setEditingEmployee(null);
    setEmpForm({
      employee_code: nextCode,
      user_id: "",
      name: "",
      phone: "",
      email: "",
      cnic: "",
      address: "",
      department: "Sales & Counter",
      designation: "Sales Associate",
      employment_type: "full_time",
      joining_date: todayIso,
      shift_name: "Morning Shift",
      shift_start: "09:00",
      shift_end: "18:00",
      working_days_per_month: "26",
      basic_salary: "0",
      default_allowances: "0",
      hourly_overtime_rate: "0",
      commission_type: "none",
      commission_rate: "0",
      monthly_sales_target: "0",
      target_bonus_amount: "0",
      payment_method: "cash",
      bank_name: "",
      bank_account_number: "",
      status: "active",
      notes: "",
    });
    setEmployeeModalOpen(true);
  };

  // Open Edit Employee Modal
  const handleOpenEditEmployee = (emp) => {
    setEditingEmployee(emp);
    setEmpForm({
      employee_code: emp.employee_code || "",
      user_id: emp.user_id ? String(emp.user_id) : "",
      name: emp.name || "",
      phone: emp.phone || "",
      email: emp.email || "",
      cnic: emp.cnic || "",
      address: emp.address || "",
      department: emp.department || "Sales & Counter",
      designation: emp.designation || "Sales Associate",
      employment_type: emp.employment_type || "full_time",
      joining_date: (emp.joining_date || todayIso).slice(0, 10),
      shift_name: emp.shift_name || "Morning Shift",
      shift_start: emp.shift_start || "09:00",
      shift_end: emp.shift_end || "18:00",
      working_days_per_month: String(emp.working_days_per_month ?? 26),
      basic_salary: String(emp.basic_salary ?? 0),
      default_allowances: String(emp.default_allowances ?? 0),
      hourly_overtime_rate: String(emp.hourly_overtime_rate ?? 0),
      commission_type: emp.commission_type || "none",
      commission_rate: String(emp.commission_rate ?? 0),
      monthly_sales_target: String(emp.monthly_sales_target ?? 0),
      target_bonus_amount: String(emp.target_bonus_amount ?? 0),
      payment_method: normalizeHrMethod(emp.payment_method),
      bank_name: emp.bank_name || "",
      bank_account_number: emp.bank_account_number || "",
      status: emp.status || "active",
      notes: emp.notes || "",
    });
    setEmployeeModalOpen(true);
  };

  // Save Employee
  const handleSaveEmployee = async (e) => {
    e.preventDefault();
    if (!empForm.name.trim()) {
      toast.error("Please write the employee name.");
      return;
    }
    setSavingEmployee(true);
    try {
      const payload = {
        ...empForm,
        user_id: empForm.user_id ? Number(empForm.user_id) : null,
        working_days_per_month: Number(empForm.working_days_per_month || 26),
        basic_salary: Number(empForm.basic_salary || 0),
        default_allowances: Number(empForm.default_allowances || 0),
        hourly_overtime_rate: Number(empForm.hourly_overtime_rate || 0),
        commission_rate: Number(empForm.commission_rate || 0),
        monthly_sales_target: Number(empForm.monthly_sales_target || 0),
        target_bonus_amount: Number(empForm.target_bonus_amount || 0),
      };

      if (editingEmployee) {
        await axios.put(`/api/hr/employees/${editingEmployee.id}`, payload);
        toast.success(`Saved changes for ${empForm.name}.`);
      } else {
        await axios.post("/api/hr/employees", payload);
        toast.success(`${empForm.name} added.`);
      }
      setEmployeeModalOpen(false);
      await Promise.all([
        fetchCoreData(),
        fetchAttendanceSheet(attendanceDate),
        fetchCommissions(),
      ]);
    } catch (err) {
      const msg =
        err?.response?.data?.errors?.employee_code?.[0] ||
        err?.response?.data?.errors?.name?.[0] ||
        err?.response?.data?.message ||
        "Could not save employee. Please try again.";
      toast.error(msg);
    } finally {
      setSavingEmployee(false);
    }
  };

  // Delete Employee
  const handleDeleteEmployee = async (emp) => {
    if (!window.confirm(`Delete ${emp.name}?\n\nOnly delete if this employee was added by mistake. If the employee has left the job, do not delete — open Change and set Working or Not to "Not Working".`)) return;
    try {
      await axios.delete(`/api/hr/employees/${emp.id}`);
      toast.success(`${emp.name} deleted.`);
      await Promise.all([fetchCoreData(), fetchAttendanceSheet(attendanceDate)]);
    } catch (err) {
      const msg =
        err?.response?.data?.errors?.employee?.[0] ||
        err?.response?.data?.message ||
        "This employee cannot be deleted.";
      toast.error(msg);
    }
  };

  // Attendance Sheet Handlers
  const updateAttendanceRow = (employeeId, field, value) => {
    setAttendanceSheet((prev) =>
      prev.map((row) =>
        Number(row.employee_id) === Number(employeeId) ? { ...row, [field]: value } : row
      )
    );
  };

  const handleMarkAllPresent = () => {
    setAttendanceSheet((prev) =>
      prev.map((row) => ({
        ...row,
        status: "present",
        late_minutes: 0,
        fine_amount: 0,
      }))
    );
    toast.success("Everyone marked Present. Now press Save Attendance.");
  };

  const handleSaveBulkAttendance = async () => {
    if (attendanceSheet.length === 0) {
      toast.error("No working employees found. Add an employee first.");
      return;
    }
    setSavingAttendance(true);
    try {
      await axios.post("/api/hr/attendance/bulk", {
        date: attendanceDate,
        entries: attendanceSheet.map((r) => ({
          employee_id: r.employee_id,
          status: r.status,
          check_in: r.check_in || null,
          check_out: r.check_out || null,
          late_minutes: Number(r.late_minutes || 0),
          overtime_hours: Number(r.overtime_hours || 0),
          fine_amount: Number(r.fine_amount || 0),
          notes: r.notes || null,
        })),
      });
      toast.success(`Attendance saved for ${attendanceDate}.`);
      await Promise.all([fetchAttendanceSheet(attendanceDate), fetchCoreData()]);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not save attendance. Please try again.");
    } finally {
      setSavingAttendance(false);
    }
  };

  // Advance money: give money, or save money returned.
  const cashAccount = useMemo(
    () => matchingTreasuryAccounts(treasuryAccounts, "cash")[0] || null,
    [treasuryAccounts]
  );

  // Simple Advance Money view: one employee or all, cancelled hidden.
  const advanceRows = useMemo(
    () => visibleAdvances(advances, {
      employeeId: advanceEmployeeFilter,
      search: advanceSearch,
      showCancelled: showCancelledAdvances,
      month: selectedPayrollMonth,
    }),
    [advances, advanceEmployeeFilter, advanceSearch, showCancelledAdvances, selectedPayrollMonth]
  );
  const hiddenCancelledCount = useMemo(
    () => cancelledAdvanceCount(advances, advanceEmployeeFilter, selectedPayrollMonth),
    [advances, advanceEmployeeFilter, selectedPayrollMonth]
  );
  const advanceFilterEmployee = useMemo(
    () => employees.find((e) => String(e.id) === String(advanceEmployeeFilter)) || null,
    [employees, advanceEmployeeFilter]
  );
  const advanceTotals = useMemo(() => {
    const server = advanceEmployeeFilter === "all"
      ? overview?.advance_totals?.all
      : overview?.advance_totals?.by_employee?.[String(advanceEmployeeFilter)];
    if (server) {
      return {
        opening: Number(server.opening_balance || 0),
        given: Number(server.given || 0),
        returned: Number(server.returned || 0),
        takenBackFromSalary: Number(server.taken_back_from_salary ?? server.cut_from_salary ?? 0),
        stillToReturn: Number(server.still_to_return || 0),
      };
    }
    return advanceEquation(advances, { employeeId: advanceEmployeeFilter, month: selectedPayrollMonth });
  }, [overview, advances, advanceEmployeeFilter, selectedPayrollMonth]);

  const handleOpenAdvanceModal = (preselectedEmp = null, type = "advance") => {
    setEditingAdvance(null);
    setAdvanceForm({
      employee_id: preselectedEmp ? String(preselectedEmp.id) : employees[0]?.id ? String(employees[0].id) : "",
      type,
      amount: "",
      date: todayIso,
      payment_source: "cash_drawer",
      payment_method: "cash",
      account_id: defaultTreasuryAccountId(treasuryAccounts, "cash"),
      cheque_status: "pending",
      reference_number: "",
      description: "",
    });
    setAdvanceModalOpen(true);
  };

  const handleOpenEditAdvance = (adv) => {
    const source = sourceFromAdvance(adv);
    setEditingAdvance(adv);
    setAdvanceForm({
      employee_id: adv.employee_id ? String(adv.employee_id) : adv.employee?.id ? String(adv.employee.id) : "",
      type: adv.type === "repayment" ? "repayment" : "advance",
      amount: String(adv.amount ?? ""),
      date: (adv.date || todayIso).slice(0, 10),
      payment_source: source.value,
      payment_method: source.method,
      account_id: adv.account_id ? String(adv.account_id) : adv.account?.id ? String(adv.account.id) : defaultTreasuryAccountId(treasuryAccounts, source.method),
      cheque_status: adv.cheque_status || "pending",
      reference_number: adv.reference_number || "",
      description: adv.description || "",
    });
    setAdvanceModalOpen(true);
  };

  // Picking a source fixes the method and preselects that source's account.
  const handleAdvanceSourceChange = (sourceValue) => {
    const source = PAYMENT_SOURCES.find((x) => x.value === sourceValue) || PAYMENT_SOURCES[0];
    setAdvanceForm((prev) => ({
      ...prev,
      payment_source: source.value,
      payment_method: source.method,
      account_id: defaultTreasuryAccountId(treasuryAccounts, source.method),
      cheque_status: "pending",
    }));
  };

  const handleSaveAdvance = async (e) => {
    e.preventDefault();
    if (!advanceForm.employee_id || !advanceForm.amount || Number(advanceForm.amount) <= 0) {
      toast.error("Please choose an employee and write the money amount.");
      return;
    }
    const source = PAYMENT_SOURCES.find((x) => x.value === advanceForm.payment_source) || PAYMENT_SOURCES[0];
    if (source.value !== "cash_drawer" && !advanceForm.account_id) {
      toast.error(`Please choose which ${source.label.toLowerCase()} this money ${advanceForm.type === "advance" ? "comes from" : "goes into"}.`);
      return;
    }
    setSavingAdvance(true);
    try {
      const payload = {
        employee_id: Number(advanceForm.employee_id),
        type: advanceForm.type,
        amount: Number(advanceForm.amount),
        date: advanceForm.date,
        payment_source: source.value,
        payment_method: source.method,
        account_id: advanceForm.account_id ? Number(advanceForm.account_id) : null,
        cheque_status: source.value === "cheque" ? advanceForm.cheque_status : undefined,
        reference_number: advanceForm.reference_number || null,
        description: advanceForm.description || null,
      };
      if (editingAdvance) {
        await axios.put(`/api/hr/advances/${editingAdvance.id}`, payload);
        toast.success("Saved. Money and still-to-return amount are now correct.");
      } else {
        await axios.post("/api/hr/advances", payload);
        toast.success(
          source.value === "cheque" && advanceForm.cheque_status !== "cleared"
            ? "Cheque saved. Money will move only when the cheque clears."
            : advanceForm.type === "advance"
            ? "Advance money given and saved."
            : "Money returned and saved. Still-to-return amount is now less."
        );
      }
      setAdvanceModalOpen(false);
      setEditingAdvance(null);
      await Promise.all([fetchCoreData(), fetchPayrollAndAdvances()]);
    } catch (err) {
      const msg =
        err?.response?.data?.errors?.amount?.[0] ||
        err?.response?.data?.errors?.account_id?.[0] ||
        err?.response?.data?.errors?.payment_source?.[0] ||
        err?.response?.data?.message ||
        "Could not save this money. Please try again.";
      toast.error(msg);
    } finally {
      setSavingAdvance(false);
    }
  };

  const handleDeleteAdvance = async (adv) => {
    const what = adv.type === "repayment" ? "money returned" : "advance money given";
    if (
      !window.confirm(
        `Delete this ${what} (${fmtCurrency(adv.amount)}) for ${adv.employee?.name || "this employee"}?\n\nThe money will go back where it came from, and the employee's still-to-return amount will change back. You can still see this deleted entry in See History.\n\nDelete it?`
      )
    ) {
      return;
    }
    try {
      await axios.delete(`/api/hr/advances/${adv.id}`);
      toast.success("Deleted. Money and still-to-return amount are back as before.");
      await Promise.all([fetchCoreData(), fetchPayrollAndAdvances()]);
    } catch (err) {
      toast.error(
        err?.response?.data?.errors?.advance?.[0] ||
          err?.response?.data?.message ||
          "Could not delete this entry. Please try again."
      );
    }
  };

  // Employee History: attendance, salary, advances, deductions, commission.
  const handleOpenHistory = async (emp, month = currentMonthIso) => {
    setShowCancelledHistory(false);
    setHistoryMonth(month);
    setHistoryEmployee(emp);
    setHistoryData(null);
    setHistoryError("");
    setLoadingHistory(true);
    try {
      const { data } = await axios.get(`/api/hr/employees/${emp.id}/history`, { params: { month } });
      setHistoryData(data || {});
    } catch (err) {
      setHistoryError(err?.response?.data?.message || "Could not load this employee's history. Please try again.");
    } finally {
      setLoadingHistory(false);
    }
  };

  // Cheque advance/repayment lifecycle: pending moves no money until
  // cleared here; bounced reverses a cleared movement.
  const handleAdvanceChequeStatus = async (adv, status) => {
    if (status === "bounced" && !window.confirm(`This cheque bounced (bank did not pay)?\n\nThe money will go back as before.`)) return;
    try {
      await axios.post(`/api/hr/advances/${adv.id}/cheque-status`, { cheque_status: status });
      toast.success(status === "cleared" ? "Cheque cleared. Money moved." : "Cheque bounced. Money put back.");
      await Promise.all([fetchCoreData(), fetchPayrollAndAdvances()]);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not save cheque change. Please try again.");
    }
  };

  // Generate / Refresh Monthly Payroll
  const handleGeneratePayroll = async () => {
    setGeneratingPayroll(true);
    try {
      const { data } = await axios.post("/api/hr/payroll-runs/generate", {
        period_month: selectedPayrollMonth,
        auto_deduct_advances: autoDeductAdvances,
      });
      toast.success(`Salary list ready for ${selectedPayrollMonth}.`);
      await Promise.all([fetchPayrollAndAdvances(), fetchCoreData()]);
      if (data?.id) {
        setActiveRunId(data.id);
      }
    } catch (err) {
      toast.error(
        err?.response?.data?.errors?.period_month?.[0] ||
          err?.response?.data?.message ||
          "Could not make salary list. Please try again."
      );
    } finally {
      setGeneratingPayroll(false);
    }
  };

  const activePayrollRun = useMemo(
    () => payrollRuns.find((r) => r.period_month === selectedPayrollMonth) || null,
    [payrollRuns, selectedPayrollMonth]
  );

  // Edit Payslip Modal
  const handleOpenEditPayslip = (item) => {
    setEditingPayslip(item);
    setPayslipForm({
      basic_salary: String(item.basic_salary ?? 0),
      allowances: String(item.allowances ?? 0),
      overtime_pay: String(item.overtime_pay ?? 0),
      sales_commission: String(item.sales_commission ?? 0),
      target_bonus: String(item.target_bonus ?? 0),
      other_bonus: String(item.other_bonus ?? 0),
      absence_deduction: String(item.absence_deduction ?? 0),
      late_or_fine_deduction: String(item.late_or_fine_deduction ?? 0),
      advance_deduction: String(item.advance_deduction ?? 0),
      other_deduction: String(item.other_deduction ?? 0),
      notes: item.notes || "",
    });
  };

  const handleSavePayslipEdit = async (e) => {
    e.preventDefault();
    if (!editingPayslip) return;
    setSavingPayslip(true);
    try {
      await axios.put(`/api/hr/payroll-items/${editingPayslip.id}`, {
        basic_salary: Number(payslipForm.basic_salary || 0),
        allowances: Number(payslipForm.allowances || 0),
        overtime_pay: Number(payslipForm.overtime_pay || 0),
        sales_commission: Number(payslipForm.sales_commission || 0),
        target_bonus: Number(payslipForm.target_bonus || 0),
        other_bonus: Number(payslipForm.other_bonus || 0),
        absence_deduction: Number(payslipForm.absence_deduction || 0),
        late_or_fine_deduction: Number(payslipForm.late_or_fine_deduction || 0),
        advance_deduction: Number(payslipForm.advance_deduction || 0),
        other_deduction: Number(payslipForm.other_deduction || 0),
        notes: payslipForm.notes,
      });
      toast.success(`Salary changed for ${editingPayslip.employee?.name}.`);
      setEditingPayslip(null);
      await Promise.all([fetchPayrollAndAdvances(), fetchCoreData()]);
    } catch (err) {
      const msg =
        err?.response?.data?.errors?.advance_deduction?.[0] ||
        err?.response?.data?.message ||
        "Could not change salary. Please try again.";
      toast.error(msg);
    } finally {
      setSavingPayslip(false);
    }
  };

  // Pay Single Payslip
  const handleConfirmPayPayslip = async (e) => {
    e.preventDefault();
    if (!payingPayslip) return;
    setProcessingPayment(true);
    try {
      await axios.post(`/api/hr/payroll-items/${payingPayslip.id}/pay`, {
        payment_method: payForm.payment_method,
        account_id: payForm.account_id ? Number(payForm.account_id) : null,
        cheque_status: payForm.payment_method === "cheque" ? payForm.cheque_status : undefined,
        date: payForm.date || todayIso,
      });
      toast.success(
        payForm.payment_method === "cheque" && payForm.cheque_status !== "cleared"
          ? `Salary cheque saved for ${payingPayslip.employee?.name}. Money will move only when the cheque clears.`
          : `Salary paid to ${payingPayslip.employee?.name}.`
      );
      setPayingPayslip(null);
      await Promise.all([fetchPayrollAndAdvances(), fetchCoreData()]);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not pay salary. Please try again.");
    } finally {
      setProcessingPayment(false);
    }
  };

  // Pay All Unpaid in Run
  const handleConfirmPayAllRun = async (e) => {
    e.preventDefault();
    if (!payAllRunModal) return;
    setProcessingPayment(true);
    try {
      await axios.post(`/api/hr/payroll-runs/${payAllRunModal.id}/pay-all`, {
        payment_method: payForm.payment_method,
        account_id: payForm.account_id ? Number(payForm.account_id) : null,
        cheque_status: payForm.payment_method === "cheque" ? payForm.cheque_status : undefined,
        date: payForm.date || todayIso,
      });
      toast.success(
        payForm.payment_method === "cheque" && payForm.cheque_status !== "cleared"
          ? `Salary cheques saved for ${payAllRunModal.period_month}. Money will move only when the cheques clear.`
          : `Salary paid to everyone for ${payAllRunModal.period_month}.`
      );
      setPayAllRunModal(null);
      await Promise.all([fetchPayrollAndAdvances(), fetchCoreData()]);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not pay salary to everyone. Please try again.");
    } finally {
      setProcessingPayment(false);
    }
  };

  const employeeModalRef = useModalFocusTrap({ isOpen: employeeModalOpen, onClose: () => setEmployeeModalOpen(false) });
  const advanceModalRef = useModalFocusTrap({ isOpen: advanceModalOpen, onClose: () => setAdvanceModalOpen(false) });
  const payslipEditModalRef = useModalFocusTrap({ isOpen: Boolean(editingPayslip), onClose: () => setEditingPayslip(null) });
  const payModalRef = useModalFocusTrap({ isOpen: Boolean(payingPayslip || payAllRunModal), onClose: () => { setPayingPayslip(null); setPayAllRunModal(null); } });
  const printPayslipModalRef = useModalFocusTrap({ isOpen: Boolean(printingPayslip), onClose: () => setPrintingPayslip(null) });
  const historyModalRef = useModalFocusTrap({ isOpen: Boolean(historyEmployee), onClose: () => setHistoryEmployee(null) });
  // State/handlers handed to the lazy tab chunks (Perf Batch 5).
  const hrCtx = { activePayrollRun, advanceEmployeeFilter, advanceFilterEmployee, advanceRows, advanceSearch, advanceTotals, attendanceDate, attendanceSheet, autoDeductAdvances, btnPrimary, cashAccount, commReport, empDeptFilter, empSearch, empStatusFilter, employees, fetchCommissions, filteredEmployees, fmtCurrency, generatingPayroll, handleAdvanceChequeStatus, handleDeleteAdvance, handleDeleteEmployee, handleGeneratePayroll, handleMarkAllPresent, handleOpenAddEmployee, handleOpenAdvanceModal, handleOpenEditAdvance, handleOpenEditEmployee, handleOpenEditPayslip, handleOpenHistory, handleSaveBulkAttendance, hiddenCancelledCount, loadingAttendance, loadingCommissions, monthLabel, savingAttendance, selectedPayrollMonth, setAdvanceEmployeeFilter, setAdvanceSearch, setAttendanceDate, setAutoDeductAdvances, setEmpDeptFilter, setEmpSearch, setEmpStatusFilter, setPayAllRunModal, setPayForm, setPayingPayslip, setPrintingPayslip, setSelectedPayrollMonth, setShowCancelledAdvances, showCancelledAdvances, todayIso, treasuryAccounts, updateAttendanceRow };

  return (
    <div
      ref={formArrowRef}
      className={`p-3 md:p-5 min-h-screen space-y-4 ${
        isDark ? "bg-slate-900 text-slate-100" : "bg-slate-50 text-slate-800"
      }`}
    >
      {/* Top Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-4 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/20">
            <UserGroupIcon className="w-6 h-6" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-lg md:text-xl font-bold tracking-tight">
                Employees, Attendance, Salary, Advance Money & Sales Commission
              </h1>

            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Simple words, simple work: employees, daily attendance, monthly salary, advance money (kharcha) and sales commission. Press a big tab below.
            </p>
          </div>
        </div>

        <div className="flex items-center flex-wrap gap-2">
          <button
            type="button"
            onClick={() => handleOpenAdvanceModal(null, "advance")}
            className={`inline-flex items-center gap-1.5 px-4 py-2.5 text-sm font-bold rounded-xl theme-btn-secondary cursor-pointer ${btnSecondary.className}`}
            style={btnSecondary.style}
          >
            <BanknotesIcon className="w-4 h-4 text-amber-500" />
            <span>Give Advance</span>
          </button>

          <button
            type="button"
            onClick={handleOpenAddEmployee}
            className={`inline-flex items-center gap-1.5 px-4 py-2.5 text-sm font-bold rounded-xl theme-btn-primary cursor-pointer ${btnPrimary.className}`}
            style={btnPrimary.style}
          >
            <PlusIcon className="w-4 h-4" />
            <span>Add Employee</span>
          </button>
        </div>
      </div>

      {/* Top Executive KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-3">
        <div className="bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-3.5 shadow-xs min-w-0">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block truncate">
            Employees Working
          </span>
          <div className="flex items-baseline justify-between gap-1 mt-1">
            <span className="text-lg sm:text-2xl font-bold font-mono text-slate-900 dark:text-white truncate">
              {overview?.active_employees ?? employees.filter((e) => e.status === "active").length}
            </span>
            <span className="text-xs text-slate-500 shrink-0">
              All employees: {overview?.total_employees ?? employees.length}
            </span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 truncate">
            On leave today: {overview?.on_leave_employees ?? 0}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-3.5 shadow-xs min-w-0">
          <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-600 dark:text-emerald-400 block truncate">
            Attendance ({attendanceDate})
          </span>
          <div className="flex flex-wrap items-baseline gap-2 sm:gap-3 mt-1 font-mono">
            <span className="text-base sm:text-lg font-bold text-emerald-600 dark:text-emerald-400">
              Present: {overview?.today_attendance?.present ?? 0}
            </span>
            <span className="text-xs sm:text-sm font-bold text-amber-600 dark:text-amber-400">
              Late: {overview?.today_attendance?.late ?? 0}
            </span>
            <span className="text-xs sm:text-sm font-bold text-rose-600 dark:text-rose-400">
              Absent: {overview?.today_attendance?.absent ?? 0}
            </span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 truncate">
            Not marked yet: {overview?.today_attendance?.unmarked ?? 0}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-3.5 shadow-xs min-w-0">
          <span className="text-[11px] font-bold uppercase tracking-wider text-blue-600 dark:text-blue-400 block truncate">
            Fixed Salary + Extra ({monthLabel(selectedPayrollMonth)})
          </span>
          <div className="text-base sm:text-xl font-bold font-mono text-slate-900 dark:text-white mt-1 truncate">
            {fmtCurrency(overview?.monthly_fixed_payroll_pool ?? 0)}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 truncate">
            For all working employees
          </p>
        </div>

        <div className="bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-3.5 shadow-xs min-w-0">
          <span className="text-[11px] font-bold uppercase tracking-wider text-purple-600 dark:text-purple-400 block truncate">
            Sales Commission ({monthLabel(selectedPayrollMonth)})
          </span>
          <div className="text-base sm:text-xl font-bold font-mono text-purple-600 dark:text-purple-400 mt-1 truncate">
            {fmtCurrency(overview?.monthly_commissions_total ?? 0)}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 truncate">
            Total sale counted: {fmtCurrency(overview?.monthly_net_sales_attributed ?? 0)}
          </p>
        </div>

        <div className="bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-3.5 shadow-xs min-w-0 col-span-2 sm:col-span-1">
          <span className="text-[11px] font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400 block truncate">
            Advance Still to Return ({monthLabel(selectedPayrollMonth)})
          </span>
          <div className="text-base sm:text-xl font-bold font-mono text-amber-600 dark:text-amber-400 mt-1 truncate">
            {fmtCurrency(overview?.total_outstanding_advances ?? 0)}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 truncate">
            Old advance is shown separately in Advance Money
          </p>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div role="tablist" aria-label="Employee and salary sections" className="flex flex-wrap items-center gap-2 pb-1">
        {HR_TABS.map((tab, index) => {
          const Icon = { employees: UserGroupIcon, attendance: ClockIcon, payroll: BanknotesIcon, advances: ArrowsRightLeftIcon, commissions: TrophyIcon }[tab.key];
          const badge = {
            employees: employees.length,
            attendance: attendanceDate,
            payroll: selectedPayrollMonth,
            advances: fmtCurrency(overview?.total_outstanding_advances ?? 0),
            commissions: fmtCurrency(overview?.monthly_commissions_total || 0),
          }[tab.key];
          const isActive = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              id={`hr-tab-${tab.key}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-controls={`hr-panel-${tab.key}`}
              tabIndex={isActive ? 0 : -1}
              onClick={() => switchTab(tab.key)}
              onKeyDown={(e) => handleTabKeyDown(e, index)}
              className={`karobar-tab inline-flex items-center gap-2 px-5 py-3 rounded-xl text-base font-bold whitespace-normal text-left transition-all cursor-pointer border min-w-0 ${
                isActive
                  ? "is-active shadow-sm"
                  : "bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700"
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{tab.label}</span>
              <span
                className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
                  isActive
                    ? "bg-white/20 text-white"
                    : "bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200"
                }`}
              >
                {badge}
              </span>
            </button>
          );
        })}
      </div>

      {/* TAB: EMPLOYEES — plain words for a common man */}
      <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading…</div>}>
      {activeTab === "employees" && <HrEmployeesTab ctx={hrCtx} />}

      {/* TAB: ATTENDANCE */}
      {activeTab === "attendance" && <HrAttendanceTab ctx={hrCtx} />}

      {/* TAB: PAYROLL (monthly salary) */}
      {activeTab === "payroll" && <HrSalaryTab ctx={hrCtx} />}

      {/* TAB: ADVANCES (advance money / "Kharcha") */}
      {activeTab === "advances" && <HrAdvanceMoneyTab ctx={hrCtx} />}

      {/* TAB: SALES COMMISSION */}
      {activeTab === "commissions" && <HrCommissionTab ctx={hrCtx} />}
      </Suspense>

      {/* MODAL 1: ADD / EDIT EMPLOYEE */}
      {employeeModalOpen && (
        <div ref={employeeModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Add or change employee" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto">
          <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl max-w-3xl w-full max-h-[90dvh] overflow-y-auto p-4 sm:p-6 shadow-2xl space-y-4 my-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-3">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {editingEmployee
                  ? `Change Employee — ${editingEmployee.name}`
                  : "Add New Employee"}
              </h3>
              <button
                type="button"
                onClick={() => setEmployeeModalOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEmployee} className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-semibold mb-1">Employee No. *</label>
                  <input
                    type="text"
                    required
                    value={empForm.employee_code}
                    onChange={(e) => setEmpForm((p) => ({ ...p, employee_code: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Full Name *</label>
                  <input
                    type="text"
                    required
                    value={empForm.name}
                    onChange={(e) => setEmpForm((p) => ({ ...p, name: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Computer Login (only if he uses computer)</label>
                  <select
                    value={empForm.user_id}
                    onChange={(e) => setEmpForm((p) => ({ ...p, user_id: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  >
                    <option value="">-- No computer login --</option>
                    {systemUsers.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name} ({u.email})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block font-semibold mb-1">Phone</label>
                  <input
                    type="text"
                    value={empForm.phone}
                    onChange={(e) => setEmpForm((p) => ({ ...p, phone: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">CNIC No.</label>
                  <input
                    type="text"
                    placeholder="35202-xxxxxxx-x"
                    value={empForm.cnic}
                    onChange={(e) => setEmpForm((p) => ({ ...p, cnic: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Work Group</label>
                  <select
                    value={empForm.department}
                    onChange={(e) => setEmpForm((p) => ({ ...p, department: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  >
                    {DEPARTMENTS.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold mb-1">Job / Post</label>
                  <input
                    type="text"
                    placeholder="e.g. Pharmacist / Order Booker"
                    value={empForm.designation}
                    onChange={(e) => setEmpForm((p) => ({ ...p, designation: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block font-semibold mb-1">Duty Time Name</label>
                  <input
                    type="text"
                    value={empForm.shift_name}
                    onChange={(e) => setEmpForm((p) => ({ ...p, shift_name: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Duty Start Time</label>
                  <input
                    type="time"
                    value={empForm.shift_start}
                    onChange={(e) => setEmpForm((p) => ({ ...p, shift_start: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Duty End Time</label>
                  <input
                    type="time"
                    value={empForm.shift_end}
                    onChange={(e) => setEmpForm((p) => ({ ...p, shift_end: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Working Days in Month</label>
                  <input
                    type="number"
                    min="1"
                    max="31"
                    value={empForm.working_days_per_month}
                    onChange={(e) =>
                      setEmpForm((p) => ({ ...p, working_days_per_month: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
              </div>

              {/* Compensation & Commission Section */}
              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 space-y-3">
                <div className="font-bold text-slate-700 dark:text-slate-200 uppercase text-[10px] tracking-wider">
                  Salary, Extra Hours and Commission
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-semibold mb-1">Fixed Salary (every month)</label>
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={empForm.basic_salary}
                      onChange={(e) => setEmpForm((p) => ({ ...p, basic_salary: e.target.value }))}
                      className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 font-mono font-bold"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1">Extra Money (every month)</label>
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={empForm.default_allowances}
                      onChange={(e) =>
                        setEmpForm((p) => ({ ...p, default_allowances: e.target.value }))
                      }
                      className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1">Extra Hours Money (per hour)</label>
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={empForm.hourly_overtime_rate}
                      onChange={(e) =>
                        setEmpForm((p) => ({ ...p, hourly_overtime_rate: e.target.value }))
                      }
                      className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 font-mono"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div>
                    <label className="block font-semibold mb-1">How to Give Commission</label>
                    <select
                      value={empForm.commission_type}
                      onChange={(e) =>
                        setEmpForm((p) => ({ ...p, commission_type: e.target.value }))
                      }
                      className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800"
                    >
                      {COMMISSION_TYPES.map((ct) => (
                        <option key={ct.value} value={ct.value}>
                          {ct.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold mb-1">
                      {empForm.commission_type === "fixed_per_invoice"
                        ? "Money on Every Bill"
                        : "Commission Percent (%)"}
                    </label>
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={empForm.commission_rate}
                      onChange={(e) =>
                        setEmpForm((p) => ({ ...p, commission_rate: e.target.value }))
                      }
                      className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1">Sale Goal (every month)</label>
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={empForm.monthly_sales_target}
                      onChange={(e) =>
                        setEmpForm((p) => ({ ...p, monthly_sales_target: e.target.value }))
                      }
                      className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold mb-1">Extra Bonus if Goal Done</label>
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={empForm.target_bonus_amount}
                      onChange={(e) =>
                        setEmpForm((p) => ({ ...p, target_bonus_amount: e.target.value }))
                      }
                      className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 font-mono"
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-semibold mb-1">Salary Usually Paid By</label>
                  <select
                    value={empForm.payment_method}
                    onChange={(e) => setEmpForm((p) => ({ ...p, payment_method: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  >
                    <option value="cash">Cash</option>
                    <option value="bank_transfer">Bank</option>
                    <option value="mobile_wallet">Mobile Wallet (JazzCash / Easypaisa)</option>
                    <option value="cheque">Cheque</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold mb-1">Bank / Wallet Name (if any)</label>
                  <input
                    type="text"
                    value={empForm.bank_name}
                    onChange={(e) => setEmpForm((p) => ({ ...p, bank_name: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Working or Not</label>
                  <select
                    value={empForm.status}
                    onChange={(e) => setEmpForm((p) => ({ ...p, status: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  >
                    <option value="active">Working</option>
                    <option value="on_leave">On Leave</option>
                    <option value="inactive">Not Working</option>
                  </select>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() => setEmployeeModalOpen(false)}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-600 font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEmployee}
                  className="px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold cursor-pointer disabled:opacity-50"
                >
                  {savingEmployee
                    ? "Saving..."
                    : editingEmployee
                    ? "Save Changes"
                    : "Add Employee"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: GIVE ADVANCE / REPAYMENT / EDIT ADVANCE */}
      {advanceModalOpen && (() => {
        const source = PAYMENT_SOURCES.find((x) => x.value === advanceForm.payment_source) || PAYMENT_SOURCES[0];
        const sourceAccounts = matchingTreasuryAccounts(treasuryAccounts, source.method);
        const selectedAccount = sourceAccounts.find((a) => String(a.id) === String(advanceForm.account_id)) || null;
        const giving = advanceForm.type === "advance";
        return (
        <div ref={advanceModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={editingAdvance ? "Change advance money" : giving ? "Give advance" : "Money returned"} className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl max-w-lg w-full max-h-[90dvh] overflow-y-auto p-4 sm:p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-3">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {editingAdvance
                  ? `Change ${giving ? "Money Given" : "Money Returned"}`
                  : giving
                  ? "Give Advance / Add Money"
                  : "Money Returned"}
              </h3>
              <button
                type="button"
                onClick={() => { setAdvanceModalOpen(false); setEditingAdvance(null); }}
                className="p-1 rounded-lg text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                aria-label="Close"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveAdvance} className="space-y-3 text-xs">
              {!editingAdvance && (
                <div>
                  <label className="block font-semibold mb-1">What is happening?</label>
                  <select
                    value={advanceForm.type}
                    onChange={(e) => setAdvanceForm((prev) => ({ ...prev, type: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-semibold"
                  >
                    <option value="advance">Give advance money</option>
                    <option value="repayment">Employee returns money</option>
                  </select>
                </div>
              )}

              <div>
                <label className="block font-semibold mb-1">Employee *</label>
                <select
                  required
                  value={advanceForm.employee_id}
                  onChange={(e) => setAdvanceForm((prev) => ({ ...prev, employee_id: e.target.value }))}
                  className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                >
                  <option value="">-- Choose Employee --</option>
                  {employees.map((emp) => (
                    <option key={emp.id} value={emp.id}>
                      {emp.name} — still to return: {fmtCurrency(emp.advance_balance)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold mb-1">Money Amount *</label>
                  <input
                    type="number"
                    step="any"
                    min="1"
                    required
                    value={advanceForm.amount}
                    onChange={(e) => setAdvanceForm((prev) => ({ ...prev, amount: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Date</label>
                  <ModernDatePicker size="h9" value={advanceForm.date} onChange={(v) => setAdvanceForm((prev) => ({ ...prev, date: v }))} />
                </div>
              </div>

              <fieldset>
                <legend className="block font-semibold mb-1.5">
                  {giving ? "Money comes from *" : "Money goes into *"}
                </legend>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" role="radiogroup" aria-label="Money from or to">
                  {PAYMENT_SOURCES.map((src) => {
                    const checked = advanceForm.payment_source === src.value;
                    return (
                      <label
                        key={src.value}
                        className={`flex items-start gap-2 p-2.5 rounded-xl border cursor-pointer ${
                          checked
                            ? "border-blue-600 bg-blue-50 dark:bg-blue-950/40 ring-1 ring-blue-600"
                            : "border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800"
                        }`}
                      >
                        <input
                          type="radio"
                          name="advance-payment-source"
                          value={src.value}
                          checked={checked}
                          onChange={() => handleAdvanceSourceChange(src.value)}
                          className="mt-0.5"
                        />
                        <span>
                          <span className="block font-bold text-slate-900 dark:text-white">{src.label}</span>
                          {src.value === "cash_drawer" && (
                            <span className="block text-[11px] text-slate-600 dark:text-slate-300">
                              Money there: <strong className="font-mono">{cashAccount ? fmtCurrency(cashAccount.current_balance) : "—"}</strong>
                            </span>
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>

              {source.value === "cash_drawer" ? (
                <p className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200">
                  Cash Drawer and Cash in Hand are the <strong>same cash</strong> — one money
                  {cashAccount ? <> (<strong className="font-mono">{fmtCurrency(cashAccount.current_balance)}</strong>)</> : null}.{" "}
                  {giving
                    ? "This money will be cut from the cash drawer."
                    : "This money will go back into the cash drawer."}
                </p>
              ) : (
                <div>
                  <label className="block font-semibold mb-1">
                    {source.value === "cheque" ? "Cheque is from which bank? *" : `Which ${source.label.toLowerCase()}? *`}
                  </label>
                  <select
                    required
                    value={advanceForm.account_id}
                    onChange={(e) => setAdvanceForm((prev) => ({ ...prev, account_id: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  >
                    <option value="">-- Select {source.label} --</option>
                    {sourceAccounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.name} — Balance {fmtCurrency(acc.current_balance)}
                      </option>
                    ))}
                  </select>
                  {sourceAccounts.length === 0 ? (
                    <p className="mt-1 text-rose-700 dark:text-rose-300 font-semibold">
                      No {source.label.toLowerCase()} added yet. Add it in Accounts first, or choose Cash Drawer.
                    </p>
                  ) : selectedAccount ? (
                    <p className="mt-1 text-slate-600 dark:text-slate-300">
                      {selectedAccount.name} balance: <strong className="font-mono">{fmtCurrency(selectedAccount.current_balance)}</strong>
                      {giving ? " — this money will be cut from it." : " — this money will go into it."}
                    </p>
                  ) : null}
                </div>
              )}

              {source.value === "cheque" && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold mb-1">Cheque Cleared or Not?</label>
                    <select
                      value={advanceForm.cheque_status}
                      onChange={(e) => setAdvanceForm((prev) => ({ ...prev, cheque_status: e.target.value }))}
                      className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                    >
                      <option value="pending">Not cleared yet — money will not move</option>
                      <option value="cleared">Cleared — move money now</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold mb-1">Cheque No. (if any)</label>
                    <input
                      type="text"
                      value={advanceForm.reference_number}
                      onChange={(e) => setAdvanceForm((prev) => ({ ...prev, reference_number: e.target.value }))}
                      className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block font-semibold mb-1">Note</label>
                <input
                  type="text"
                  placeholder="e.g. Kharcha money"
                  value={advanceForm.description}
                  onChange={(e) => setAdvanceForm((prev) => ({ ...prev, description: e.target.value }))}
                  className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                />
              </div>

              {editingAdvance && (
                <p className="text-slate-600 dark:text-slate-300">
                  Saving will correct the money and the employee's still-to-return amount.
                </p>
              )}

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() => { setAdvanceModalOpen(false); setEditingAdvance(null); }}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-600 font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingAdvance}
                  className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white font-bold cursor-pointer disabled:opacity-50"
                >
                  {savingAdvance ? "Saving..." : editingAdvance ? "Save Changes" : giving ? "Give Advance" : "Save Money Returned"}
                </button>
              </div>
            </form>
          </div>
        </div>
        );
      })()}

      {/* MODAL 3: ADJUST UNPAID PAYSLIP */}
      {editingPayslip && (
        <div ref={payslipEditModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Change salary" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl max-w-lg w-full max-h-[90dvh] overflow-y-auto p-4 sm:p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-3">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  Change Salary — {editingPayslip.employee?.name}
                </h3>
                <p className="text-[11px] text-slate-500">
                  Advance money still to return: {fmtCurrency(editingPayslip.employee?.advance_balance)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingPayslip(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSavePayslipEdit} className="space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold mb-1">Fixed Salary</label>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={payslipForm.basic_salary}
                    onChange={(e) =>
                      setPayslipForm((p) => ({ ...p, basic_salary: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Extra Money</label>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={payslipForm.allowances}
                    onChange={(e) =>
                      setPayslipForm((p) => ({ ...p, allowances: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Extra Hours Money</label>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={payslipForm.overtime_pay}
                    onChange={(e) =>
                      setPayslipForm((p) => ({ ...p, overtime_pay: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Sales Commission</label>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={payslipForm.sales_commission}
                    onChange={(e) =>
                      setPayslipForm((p) => ({ ...p, sales_commission: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Extra Bonus (sale goal done)</label>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={payslipForm.target_bonus}
                    onChange={(e) =>
                      setPayslipForm((p) => ({ ...p, target_bonus: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1">Other Bonus</label>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={payslipForm.other_bonus}
                    onChange={(e) =>
                      setPayslipForm((p) => ({ ...p, other_bonus: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1 text-rose-600">
                    Absent Money Cut
                  </label>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    value={payslipForm.absence_deduction}
                    onChange={(e) =>
                      setPayslipForm((p) => ({ ...p, absence_deduction: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold mb-1 text-amber-600">
                    Advance Taken Back From Salary
                  </label>
                  <input
                    type="number"
                    step="any"
                    min="0"
                    max={editingPayslip.employee?.advance_balance ?? undefined}
                    value={payslipForm.advance_deduction}
                    onChange={(e) =>
                      setPayslipForm((p) => ({ ...p, advance_deduction: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold mb-1">Note</label>
                <input
                  type="text"
                  value={payslipForm.notes}
                  onChange={(e) => setPayslipForm((p) => ({ ...p, notes: e.target.value }))}
                  className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() => setEditingPayslip(null)}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-600 font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingPayslip}
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold cursor-pointer disabled:opacity-50"
                >
                  {savingPayslip ? "Saving..." : "Save Salary Changes"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 4: PAY SINGLE PAYSLIP OR PAY ALL RUN */}
      {(payingPayslip || payAllRunModal) && (
        <div ref={payModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Pay salary" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl max-w-md w-full max-h-[90dvh] overflow-y-auto p-4 sm:p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-700 pb-3">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {payingPayslip
                  ? `Pay Salary — ${payingPayslip.employee?.name}`
                  : `Pay Salary to All (${payAllRunModal?.period_month})`}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setPayingPayslip(null);
                  setPayAllRunModal(null);
                }}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <form
              onSubmit={payingPayslip ? handleConfirmPayPayslip : handleConfirmPayAllRun}
              className="space-y-3 text-xs"
            >
              {payingPayslip && (
                <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 space-y-1">
                  <div className="flex justify-between">
                    <span>Total salary before money cut:</span>
                    <strong className="font-mono">{fmtCurrency(payingPayslip.gross_earnings)}</strong>
                  </div>
                  <div className="flex justify-between text-amber-600">
                    <span>Advance taken back from salary:</span>
                    <strong className="font-mono">-{fmtCurrency(payingPayslip.advance_deduction)}</strong>
                  </div>
                  <div className="flex justify-between text-sm font-bold text-emerald-700 dark:text-emerald-300 pt-1 border-t border-emerald-200 dark:border-emerald-800">
                    <span>Salary to give:</span>
                    <span className="font-mono">{fmtCurrency(payingPayslip.net_payable)}</span>
                  </div>
                </div>
              )}

              <div>
                <label className="block font-semibold mb-1">Pay Salary By</label>
                <select
                  value={payForm.payment_method}
                  onChange={(e) =>
                    setPayForm((p) => ({
                      ...p,
                      payment_method: e.target.value,
                      account_id: defaultTreasuryAccountId(treasuryAccounts, e.target.value),
                      cheque_status: "pending",
                    }))
                  }
                  className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                >
                  <option value="cash">Cash Drawer (money cut from drawer)</option>
                  <option value="bank_transfer">Bank</option>
                  <option value="mobile_wallet">Mobile Wallet</option>
                  <option value="cheque">Cheque</option>
                </select>
              </div>

              <div>
                <label className="block font-semibold mb-1">Which Account?</label>
                <select
                  value={payForm.account_id}
                  onChange={(e) => setPayForm((p) => ({ ...p, account_id: e.target.value }))}
                  className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                >
                  <option value="">Usual account</option>
                  {matchingTreasuryAccounts(treasuryAccounts, payForm.payment_method).map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.name} ({fmtCurrency(acc.current_balance)})
                    </option>
                  ))}
                </select>
              </div>

              {payForm.payment_method === "cheque" && (
                <div>
                  <label className="block font-semibold mb-1">Cheque Cleared or Not?</label>
                  <select
                    value={payForm.cheque_status}
                    onChange={(e) => setPayForm((p) => ({ ...p, cheque_status: e.target.value }))}
                    className="w-full h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900"
                  >
                    <option value="pending">Not cleared yet — money will not move</option>
                    <option value="cleared">Cleared — cut money from bank now</option>
                  </select>
                </div>
              )}

              <div>
                <label className="block font-semibold mb-1">Salary Date</label>
                <ModernDatePicker size="h9" value={payForm.date} onChange={(v) => setPayForm((p) => ({ ...p, date: v }))} />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() => {
                    setPayingPayslip(null);
                    setPayAllRunModal(null);
                  }}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-600 font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={processingPayment}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold cursor-pointer disabled:opacity-50"
                >
                  {processingPayment ? "Paying..." : "Pay Salary"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 5: PRINTABLE PAYSLIP VIEW */}
      {printingPayslip && (
        <div ref={printPayslipModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Salary slip" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <div className="bg-white text-slate-900 rounded-2xl max-w-xl w-full max-h-[90dvh] overflow-y-auto p-4 sm:p-6 shadow-2xl space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3 print:hidden">
              <h3 className="text-base font-bold">Salary Slip ({printingPayslip.period_month})</h3>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-600 text-white text-xs font-bold cursor-pointer"
                >
                  <PrintIcon className="w-4 h-4" />
                  <span>Print Salary Slip</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPrintingPayslip(null)}
                  className="p-1 rounded-lg text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  <XMarkIcon className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="border border-slate-300 rounded-xl p-4 sm:p-5 space-y-4 text-xs">
              <div className="flex flex-wrap justify-between items-start gap-2 border-b border-slate-200 pb-3">
                <div>
                  <h2 className="text-lg font-extrabold tracking-tight">SALARY SLIP</h2>
                  <p className="text-slate-500">
                    Salary List No.: <strong>{printingPayslip.run_number}</strong> • Month:{" "}
                    <strong>{printingPayslip.period_month}</strong>
                  </p>
                </div>
                <span
                  className={`px-2.5 py-1 rounded-full text-[11px] font-bold uppercase ${
                    printingPayslip.payment_status === "paid"
                      ? "bg-emerald-100 text-emerald-800"
                      : "bg-amber-100 text-amber-800"
                  }`}
                >
                  {paidLabel(printingPayslip.payment_status)}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 bg-slate-50 p-3 rounded-lg">
                <div>
                  <span className="text-slate-500">Employee:</span>{" "}
                  <strong>{printingPayslip.employee?.name}</strong>
                </div>
                <div>
                  <span className="text-slate-500">Employee No.:</span>{" "}
                  <strong className="font-mono">{printingPayslip.employee?.employee_code}</strong>
                </div>
                <div>
                  <span className="text-slate-500">Job / Post:</span>{" "}
                  <strong>{printingPayslip.employee?.designation}</strong>
                </div>
                <div>
                  <span className="text-slate-500">Attendance:</span>{" "}
                  <strong>
                    {printingPayslip.present_days} Present / {printingPayslip.absent_days} Absent /{" "}
                    {printingPayslip.overtime_hours} extra hours
                  </strong>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <div className="font-bold uppercase text-[10px] text-emerald-700 border-b pb-1">
                    Money Added
                  </div>
                  <div className="flex justify-between">
                    <span>Fixed Salary</span>
                    <span className="font-mono">{fmtCurrency(printingPayslip.basic_salary)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Extra Money</span>
                    <span className="font-mono">{fmtCurrency(printingPayslip.allowances)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Extra Hours Money</span>
                    <span className="font-mono">{fmtCurrency(printingPayslip.overtime_pay)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Sales Commission</span>
                    <span className="font-mono">{fmtCurrency(printingPayslip.sales_commission)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Bonus</span>
                    <span className="font-mono">
                      {fmtCurrency(
                        Number(printingPayslip.target_bonus || 0) +
                          Number(printingPayslip.other_bonus || 0)
                      )}
                    </span>
                  </div>
                  <div className="flex justify-between font-bold border-t pt-1">
                    <span>Total Before Money Cut</span>
                    <span className="font-mono">{fmtCurrency(printingPayslip.gross_earnings)}</span>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="font-bold uppercase text-[10px] text-rose-700 border-b pb-1">
                    Money Cut
                  </div>
                  <div className="flex justify-between">
                    <span>Absent Money Cut</span>
                    <span className="font-mono">
                      {fmtCurrency(printingPayslip.absence_deduction)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>Late / Fine Money Cut</span>
                    <span className="font-mono">
                      {fmtCurrency(printingPayslip.late_or_fine_deduction)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>Advance Taken Back From Salary</span>
                    <span className="font-mono">
                      {fmtCurrency(printingPayslip.advance_deduction)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>Other Money Cut</span>
                    <span className="font-mono">{fmtCurrency(printingPayslip.other_deduction)}</span>
                  </div>
                  <div className="flex justify-between font-bold border-t pt-1">
                    <span>Total Money Cut</span>
                    <span className="font-mono">
                      {fmtCurrency(printingPayslip.total_deductions)}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between p-3 rounded-xl bg-slate-900 text-white text-sm font-bold">
                <span>SALARY TO GIVE</span>
                <span className="font-mono text-base">
                  {fmtCurrency(printingPayslip.net_payable)}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-8 pt-6 text-center text-[11px] text-slate-500">
                <div className="border-t border-slate-300 pt-1">Manager Sign</div>
                <div className="border-t border-slate-300 pt-1">Employee Sign</div>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* MODAL: EMPLOYEE HISTORY */}
      {historyEmployee && (() => {
        const emp = historyData?.employee || historyEmployee;
        const summary = historyData?.summary || {};
        const asList = (v) => (Array.isArray(v) ? v : []);
        const attendance = asList(historyData?.attendance);
        const empAdvances = asList(historyData?.advances);
        const empPayroll = asList(historyData?.payroll);
        const empCommissions = Array.isArray(historyData?.commissions) ? historyData.commissions : historyData?.commissions?.current_month ? [historyData.commissions.current_month] : [];
        let timeline = asList(historyData?.timeline);
        if (timeline.length === 0 && historyData) {
          timeline = [
            ...attendance.map((r) => ({ date: r.date, type: "Attendance", title: `Attendance — ${String(r.status || "").replace(/_/g, " ")}`, amount: r.fine_amount ? -Number(r.fine_amount) : null, note: r.notes })),
            ...empAdvances.map((r) => ({ date: r.date, kind: "advance", advance_type: r.type, is_cancelled: isCancelledAdvance(r), is_deleted: Boolean(r.deleted_at), balance_after: r.balance_after, title: advanceWhatLabel(r), amount: r.type === "advance" ? Number(r.amount) : -Number(r.amount), note: [advanceSourceNote(r, paymentSourceLabel(r)), cleanAdvanceNote(r)].filter(Boolean).join(" · ") })),
            ...empPayroll.map((r) => ({ date: r.paid_at || r.date || (r.period_month ? `${r.period_month}-01` : ""), kind: "payroll", title: `Salary ${r.period_month || ""} — ${paidLabel(r.payment_status || r.status)}`, amount: r.net_payable ?? r.net_salary ?? r.amount, note: r.notes })),
            ...empCommissions.map((r) => ({ date: r.date || r.period_month, type: "Sales Commission", title: "Sales commission", amount: r.commission_earned ?? r.amount ?? r.total_incentive, note: r.formula || r.description })),
          ].sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
        }
        const shownTimeline = visibleHistoryTimeline(timeline, showCancelledHistory, historyMonth);
        const cancelledHistoryCount = timeline.filter((item) => item.is_cancelled || item.is_deleted || item.advance_type === "reversal").length;
        const historyEquation = {
          opening: Number(summary.opening_advance_balance || 0),
          given: Number(summary.given_this_month ?? summary.total_advances_given ?? 0),
          returned: Number(summary.returned_this_month ?? summary.total_repaid ?? 0),
          takenBackFromSalary: Number(summary.taken_back_from_salary_this_month ?? summary.total_recovered_in_payroll ?? 0),
          stillToReturn: Number(summary.advance_balance ?? emp.advance_balance ?? 0),
        };
        return (
        <div ref={historyModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={`History of ${emp.name || "employee"}`} className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <style>{`@media print { body * { visibility: hidden !important; } .hr-history-print, .hr-history-print * { visibility: visible !important; } .hr-history-print { position: absolute !important; inset: 0 auto auto 0 !important; width: 100% !important; max-height: none !important; overflow: visible !important; background: #fff !important; color: #111 !important; } .hr-history-print .print\\:hidden { display: none !important; } }`}</style>
          <div className="hr-history-print bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl max-w-3xl w-full max-h-[90dvh] overflow-y-auto p-4 sm:p-6 shadow-2xl space-y-4 text-slate-900 dark:text-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-700 pb-3">
              <div>
                <h3 className="text-lg font-bold">History — {emp.name}</h3>
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  {[emp.designation, emp.department, emp.joining_date ? `Joined ${String(emp.joining_date).slice(0, 10)}` : ""].filter(Boolean).join(" · ")}
                </p>
                <p className="text-sm text-slate-600 dark:text-slate-300">{historyMonth === "all" ? "All time" : monthLabel(historyMonth)} only. New first, old last.</p>
              </div>
              <div className="flex items-center gap-2 print:hidden">
                <button
                  type="button"
                  onClick={() => window.print()}
                  disabled={loadingHistory || Boolean(historyError)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-600 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  <PrintIcon className="w-4 h-4" /> Print History
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryEmployee(null)}
                  className="p-1 rounded-lg text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                  aria-label="Close history"
                >
                  <XMarkIcon className="w-5 h-5" />
                </button>
              </div>
            </div>

            {loadingHistory ? (
              <p className="py-8 text-center text-sm text-slate-600 dark:text-slate-300">Loading history... please wait</p>
            ) : historyError ? (
              <div className="py-6 text-center space-y-3">
                <p className="text-sm font-semibold text-rose-700 dark:text-rose-300">{historyError}</p>
                <button type="button" onClick={() => handleOpenHistory(historyEmployee)} className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-600 text-xs font-bold cursor-pointer print:hidden">
                  Try Again
                </button>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-end gap-3 print:hidden">
                  <div>
                    <label htmlFor="history-month" className="block text-sm font-bold mb-1">Month</label>
                    <input
                      id="history-month"
                      type="month"
                      value={historyMonth === "all" ? currentMonthIso : historyMonth}
                      onChange={(e) => e.target.value && handleOpenHistory(historyEmployee, e.target.value)}
                      className="h-11 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-base font-bold"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => handleOpenHistory(historyEmployee, "all")}
                    className={`h-11 px-4 rounded-xl text-sm font-bold border cursor-pointer ${historyMonth === "all" ? "bg-blue-600 text-white border-blue-600" : "border-slate-300 dark:border-slate-600"}`}
                  >
                    All time
                  </button>
                  {historyMonth === "all" ? (
                    <button
                      type="button"
                      onClick={() => handleOpenHistory(historyEmployee, currentMonthIso)}
                      className="h-11 px-4 rounded-xl text-sm font-bold border border-slate-300 dark:border-slate-600 cursor-pointer"
                    >
                      This month
                    </button>
                  ) : null}
                </div>
                <div className="rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 px-4 py-3 text-base sm:text-lg">
                  Advance money: {historyMonth === "all" ? null : <>Old advance brought from last month <strong className="font-mono">Rs {fmtCurrency(historyEquation.opening)}</strong>{" + "}</>}Given{historyMonth === "all" ? "" : " this month"} <strong className="font-mono">Rs {fmtCurrency(historyEquation.given)}</strong>
                  {" − "}Returned{historyMonth === "all" ? "" : " this month"} <strong className="font-mono">Rs {fmtCurrency(historyEquation.returned)}</strong>
                  {" − "}Advance taken back from salary{historyMonth === "all" ? "" : " this month"} <strong className="font-mono">Rs {fmtCurrency(historyEquation.takenBackFromSalary)}</strong>
                  {" = "}<strong>Still to return <span className="font-mono">Rs {fmtCurrency(historyEquation.stillToReturn)}</span></strong>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-slate-700 dark:text-slate-200">
                  <span>Salary given: <strong className="font-mono">Rs {fmtCurrency(summary.total_salary_paid || 0)}</strong></span>
                  <span>Commission given: <strong className="font-mono">Rs {fmtCurrency(summary.total_commission_paid || 0)}</strong></span>
                  {summary.attendance_counts && Object.keys(summary.attendance_counts).length > 0 ? (
                    <span>Attendance: {Object.entries(summary.attendance_counts).map(([k, v]) => `${attendanceLabel(k)} ${v}`).join(" · ")}</span>
                  ) : null}
                  {cancelledHistoryCount > 0 ? (
                    <label className="inline-flex items-center gap-2 font-bold cursor-pointer select-none print:hidden">
                      <input type="checkbox" checked={showCancelledHistory} onChange={(e) => setShowCancelledHistory(e.target.checked)} className="w-5 h-5" />
                      Show cancelled ({cancelledHistoryCount})
                    </label>
                  ) : null}
                </div>

                {shownTimeline.length === 0 ? (
                  <p className="py-6 text-center text-sm text-slate-600 dark:text-slate-300">Nothing saved for this employee in this month.</p>
                ) : (
                  <ol className="divide-y divide-slate-200 dark:divide-slate-700 border border-slate-200 dark:border-slate-700 rounded-xl overflow-hidden">
                    {shownTimeline.map((item, i) => {
                      const date = String(item.date || item.created_at || item.paid_at || "").slice(0, 10);
                      const kind = item.kind || item.type || item.category || "Entry";
                      const title = item.title || item.label || historyKindLabel(String(kind));
                      const amount = item.amount ?? item.net_payable ?? item.value;
                      const note = item.note || item.detail || item.details || "";
                      const cancelled = Boolean(item.is_cancelled || item.is_deleted || item.advance_type === "reversal");
                      return (
                        <li key={item.id || `${date}-${kind}-${i}`} className={`flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-3 bg-white dark:bg-slate-800 text-sm ${cancelled ? "opacity-55" : ""}`}>
                          <span className="text-slate-500 dark:text-slate-400 w-24 shrink-0">{date || "—"}</span>
                          <span className="font-semibold flex-1 min-w-44">
                            {title}
                            {note && note !== title ? <span className="block font-normal text-slate-600 dark:text-slate-300">{note}</span> : null}
                          </span>
                          {amount !== null && amount !== undefined && amount !== "" && (
                            <span className="font-mono font-bold whitespace-nowrap">{Number(amount) < 0 ? "−" : "+"}{fmtCurrency(Math.abs(Number(amount)))}</span>
                          )}
                          {item.balance_after !== null && item.balance_after !== undefined ? (
                            <span className="text-slate-600 dark:text-slate-300 whitespace-nowrap">Still to return: <strong className="font-mono">{fmtCurrency(item.balance_after)}</strong></span>
                          ) : null}
                        </li>
                      );
                    })}
                  </ol>
                )}
                {!showCancelledHistory && cancelledHistoryCount > 0 ? (
                  <p className="text-sm text-slate-500 dark:text-slate-400 print:hidden">
                    {cancelledHistoryCount} cancelled {cancelledHistoryCount === 1 ? "entry is" : "entries are"} hidden.
                  </p>
                ) : null}
              </>
            )}
          </div>
        </div>
        );
      })()}
    </div>
  );
}

