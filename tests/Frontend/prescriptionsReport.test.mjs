// Prescriptions report page (2026-12-13): registered in the Reports
// center under Inventory next to Narcotics, gated on
// report.prescriptions.view, wired to GET /api/reports/prescriptions
// (+ export.csv) with the full filter set, thumbnail/PDF table,
// matched-drug quantities, invoice links, viewer modal/lightbox,
// counts summary and ReportPagination.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const page = read('resources/js/pages/Reports/PrescriptionsReport.jsx');
const index = read('resources/js/pages/Reports/index.jsx');

test('registered under inventory next to Narcotics with view permission', () => {
  assert.match(index, /const PrescriptionsReport = lazy\(\(\) => import\('\.\/PrescriptionsReport\.jsx'\)\)/);
  const narcotics = index.indexOf("key: 'narcotics'");
  const prescriptions = index.indexOf("key: 'prescriptions'");
  assert.ok(narcotics > -1 && prescriptions > narcotics, 'prescriptions listed after narcotics');
  assert.match(
    index,
    /\{ key: 'prescriptions', category: 'inventory', label: 'Prescriptions', icon: ClipboardDocumentListIcon, perms: \['report\.prescriptions\.view'\] \}/
  );
  assert.match(index, /\{activeKey === 'prescriptions' && <PrescriptionsReport \/>\}/);
});

test('page gates on report.prescriptions and follows report design', () => {
  assert.match(page, /canFor\("report\.prescriptions"\)/);
  assert.match(page, /You don't have permission to view this report\./);
  assert.match(page, /className="report-page"/);
  assert.match(page, /className="products-panel"/);
  assert.match(page, /className="products-heading"/);
  assert.match(page, /className="products-filter-panel"/);
  assert.match(page, /className="report-filters"/);
  assert.match(page, /className="index-table report-table report-table-wide"/);
  assert.match(page, /import ReportPagination from "\.\/ReportPagination\.jsx"/);
  assert.match(page, /<ReportPagination/);
});

test('fetch sends the full API filter contract with paging', () => {
  assert.match(page, /axios\.get\("\/api\/reports\/prescriptions"/);
  for (const param of [
    'product_id', 'q', 'patient', 'doctor', 'customer', 'invoice_no',
    'from', 'to', 'source', 'file_type',
  ]) {
    assert.match(page, new RegExp(`params\\.${param} =`), `param ${param}`);
  }
  assert.match(page, /params\.controlled_only = 1/);
  assert.match(page, /page: pageArg, per_page: pageSizeArg/);
  // response shape { data, total, page, per_page, last_page }
  assert.match(page, /res\?\.data/);
  assert.match(page, /res\?\.total/);
  assert.match(page, /res\?\.last_page/);
  assert.match(page, /res\?\.per_page/);
});

test('CSV export hits export.csv with the same filters, no paging', () => {
  assert.match(page, /axios\.get\("\/api\/reports\/prescriptions\/export\.csv"/);
  assert.match(page, /params: buildParams\(filters\)/);
  assert.match(page, /responseType: "blob"/);
  assert.match(page, /Export CSV/);
});

test('filters UI: product autocomplete, people, invoice, dates, selects, toggle', () => {
  assert.match(page, /import ProductSearchInput from "@\/components\/ProductSearchInput\.jsx"/);
  assert.match(page, /<ProductSearchInput/);
  assert.match(page, /axios\.get\("\/api\/products\/search"/);
  assert.match(page, /import ModernDatePicker from "@\/components\/ModernDatePicker\.jsx"/);
  assert.equal(page.split('<ModernDatePicker').length - 1, 2, 'from + to date pickers');
  for (const label of [
    'Search', 'Drug / Product', 'Patient', 'Doctor', 'Customer',
    'Invoice No', 'From Date', 'To Date', 'Source', 'File Type',
    'Controlled only', 'Quick range',
  ]) {
    assert.ok(page.includes(label), `filter label ${label}`);
  }
  assert.match(page, /<option value="upload">Upload<\/option>/);
  assert.match(page, /<option value="whatsapp">WhatsApp<\/option>/);
  assert.match(page, /<option value="image">Images<\/option>/);
  assert.match(page, /<option value="pdf">PDFs<\/option>/);
  assert.match(page, /type="checkbox"[\s\S]*?checked=\{controlledOnly\}/);
  assert.match(page, />\s*Search\s*</);
  assert.match(page, /<span>Reset<\/span>/);
  assert.match(page, /resetFilters/);
});

test('table: thumb, invoice link, people, matched drugs, uploader, actions', () => {
  for (const head of [
    'Prescription', 'Invoice', 'Patient', 'Doctor', 'Customer',
    'Matched Drugs', 'Uploaded', 'Actions',
  ]) {
    assert.ok(page.includes(`<th>${head}</th>`), `column ${head}`);
  }
  // image thumbnail + PDF icon, both click to view
  assert.match(page, /isImageRow\(row\) && row\.url/);
  assert.match(page, /<img[\s\S]*?src=\{row\.url\}/);
  assert.match(page, /isPdfRow\(row\)/);
  assert.match(page, /onClick=\{\(\) => openViewer\(row\)\}/);
  // invoice number + date link to the invoice show page
  assert.match(page, /`\/sale-invoices\/\$\{row\.invoice_id\}`/);
  assert.match(page, /row\.posted_no/);
  assert.match(page, /formatDate\(row\.invoice_date\)/);
  // people + matched drugs with quantity and controlled badge
  assert.match(page, /row\.patient_name/);
  assert.match(page, /row\.doctor_name/);
  assert.match(page, /row\.customer_name/);
  assert.match(page, /row\.matched_drugs\.map/);
  assert.match(page, /drug\.name/);
  assert.match(page, /drug\.quantity/);
  assert.match(page, /drug\.is_controlled/);
  assert.match(page, />\s*Controlled\s*</);
  // uploaded by / when / source badge
  assert.match(page, /row\.uploaded_by_name/);
  assert.match(page, /formatWhen\(row\.created_at\)/);
  assert.match(page, /sourceLabel\(row\.source\)/);
  // view + download actions
  assert.match(page, /title="View prescription"/);
  assert.match(page, /download=\{row\.download_name/);
});

test('viewer: PDF modal + image lightbox with download and Escape', () => {
  assert.match(page, /import PdfViewerModal from "@\/components\/PdfViewerModal\.jsx"/);
  assert.match(page, /<PdfViewerModal/);
  assert.match(page, /role="dialog"/);
  assert.match(page, /aria-modal="true"/);
  assert.match(page, /e\.key === "Escape"/);
});

test('counts summary, pagination wiring and empty state', () => {
  assert.match(page, /report-kpis report-kpis-4/);
  assert.match(page, /label="Total Prescriptions"/);
  assert.match(page, /label="Controlled Matches"/);
  assert.match(page, /onPageChange=\{\(p\) => fetchReport\(p, pageSize\)\}/);
  assert.match(page, /onPageSizeChange=\{\(size\) => fetchReport\(1, size\)\}/);
  assert.match(page, /No prescriptions match the current filters\./);
  assert.match(page, /Loading prescriptions…/);
});

test('readable text: workspace theme vars, no washed-out grays', () => {
  assert.match(page, /text-\[var\(--workspace-ink\)\]/);
  assert.match(page, /var\(--workspace-muted\)/);
  assert.match(page, /var\(--workspace-border\)/);
  assert.ok(!/text-gray-(300|400)\b/.test(page), 'no low-contrast gray text');
  // badges pair a light bg with dark text and a dark-mode counterpart
  assert.match(page, /bg-red-100[^"]*text-red-800[^"]*dark:bg-red-900\/40[^"]*dark:text-red-200/);
  assert.match(page, /bg-emerald-100[^"]*text-emerald-800[^"]*dark:bg-emerald-900\/40[^"]*dark:text-emerald-200/);
});
