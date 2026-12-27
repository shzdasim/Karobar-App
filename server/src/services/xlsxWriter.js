// Minimal real .xlsx (OOXML) writer — Distribution Module 4 principal
// Excel pack. No new dependency (no exceljs/xlsx in the tree, nothing
// paid): a zip container written with node:zlib deflate + CRC32, and
// SpreadsheetML sheets with inline strings, numbers, a bold header
// style, frozen panes, auto-filters, print titles and column widths.
// Opens in Excel and LibreOffice; totals are written as VALUES (the
// same numbers the preview endpoint returns), never formulas that
// could disagree with the report definitions.
'use strict';

const zlib = require('zlib');

// ---- CRC32 (zip) ----
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// Zip with deflate (method 8). Fixed DOS date (2026-01-01) so the
// same pack data produces byte-stable files.
function zipStore(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, compressed);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4); // version made by
    cen.writeUInt16LE(20, 6); // version needed
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(compressed.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

const escXml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
  // XML 1.0 forbids most control chars; strip them from cell text.
  // eslint-disable-next-line no-control-regex
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');

function colLetter(index) { // 0-based
  let s = '';
  let i = index + 1;
  while (i > 0) {
    const rem = (i - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    i = Math.floor((i - 1) / 26);
  }
  return s;
}

// Sheet spec: {
//   name, titleRows: [string...] (shop/company/period header lines),
//   columns: [{ header, width, format: 'text'|'money'|'qty'|'int' }],
//   rows: [[cell...]] (string|number|null),
//   totalsRow: [cell...] | null,
//   freezeBelowHeader: true (default), filter: true (default)
// }
const STYLE = { normal: 0, title: 1, header: 2, money: 3, qty: 4, totalText: 5, totalMoney: 6, totalQty: 7 };

function cellXml(value, colIdx, rowIdx, styleIdx) {
  const ref = `${colLetter(colIdx)}${rowIdx}`;
  if (value === null || value === undefined || value === '') {
    return styleIdx ? `<c r="${ref}" s="${styleIdx}"/>` : '';
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${ref}"${styleIdx ? ` s="${styleIdx}"` : ''}><v>${value}</v></c>`;
  }
  return `<c r="${ref}" t="inlineStr"${styleIdx ? ` s="${styleIdx}"` : ''}>`
    + `<is><t xml:space="preserve">${escXml(value)}</t></is></c>`;
}

function sheetXml(sheet) {
  const cols = sheet.columns || [];
  const titleRows = sheet.titleRows || [];
  const headerRowIdx = titleRows.length + 1;
  const firstDataRow = headerRowIdx + 1;
  const rows = sheet.rows || [];
  const lastDataRow = firstDataRow + rows.length - 1;
  const totalsRowIdx = sheet.totalsRow ? firstDataRow + rows.length : null;
  const lastRow = totalsRowIdx || Math.max(lastDataRow, headerRowIdx);
  const lastCol = colLetter(Math.max(cols.length - 1, 0));

  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>');
  out.push('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">');
  out.push(`<dimension ref="A1:${lastCol}${lastRow}"/>`);
  out.push('<sheetViews><sheetView workbookViewId="0">');
  if (sheet.freezeBelowHeader !== false) {
    out.push(`<pane ySplit="${headerRowIdx}" topLeftCell="A${firstDataRow}" activePane="bottomLeft" state="frozen"/>`);
    out.push(`<selection pane="bottomLeft" activeCell="A${firstDataRow}" sqref="A${firstDataRow}"/>`);
  }
  out.push('</sheetView></sheetViews>');
  out.push('<sheetFormatPr defaultRowHeight="15"/>');
  if (cols.length) {
    out.push('<cols>');
    cols.forEach((c, i) => {
      out.push(`<col min="${i + 1}" max="${i + 1}" width="${Number(c.width) || 16}" customWidth="1"/>`);
    });
    out.push('</cols>');
  }
  out.push('<sheetData>');
  titleRows.forEach((line, i) => {
    out.push(`<row r="${i + 1}">${cellXml(line, 0, i + 1, STYLE.title)}</row>`);
  });
  out.push(`<row r="${headerRowIdx}">`
    + cols.map((c, i) => cellXml(c.header, i, headerRowIdx, STYLE.header)).join('')
    + '</row>');
  rows.forEach((row, ri) => {
    const rIdx = firstDataRow + ri;
    const cells = cols.map((c, ci) => {
      const v = row[ci];
      const style = typeof v === 'number'
        ? (c.format === 'money' ? STYLE.money : c.format === 'qty' || c.format === 'int' ? STYLE.qty : STYLE.normal)
        : STYLE.normal;
      return cellXml(v, ci, rIdx, style);
    }).join('');
    out.push(`<row r="${rIdx}">${cells}</row>`);
  });
  if (sheet.totalsRow) {
    const cells = cols.map((c, ci) => {
      const v = sheet.totalsRow[ci];
      const style = typeof v === 'number'
        ? (c.format === 'money' ? STYLE.totalMoney : STYLE.totalQty)
        : STYLE.totalText;
      return cellXml(v, ci, totalsRowIdx, style);
    }).join('');
    out.push(`<row r="${totalsRowIdx}">${cells}</row>`);
  }
  out.push('</sheetData>');
  if (sheet.filter !== false && cols.length && rows.length) {
    out.push(`<autoFilter ref="A${headerRowIdx}:${lastCol}${lastDataRow}"/>`);
  }
  out.push(`<pageSetup orientation="${sheet.orientation || 'landscape'}" paperSize="9" fitToWidth="1" fitToHeight="0"/>`);
  out.push('<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>');
  out.push('</worksheet>');
  return out.join('');
}

const STYLES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  + '<numFmts count="2">'
  + '<numFmt numFmtId="164" formatCode="#,##0.00"/>'
  + '<numFmt numFmtId="165" formatCode="#,##0.###"/>'
  + '</numFmts>'
  + '<fonts count="3">'
  + '<font><sz val="11"/><name val="Calibri"/></font>'
  + '<font><b/><sz val="13"/><name val="Calibri"/></font>'
  + '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>'
  + '</fonts>'
  + '<fills count="3">'
  + '<fill><patternFill patternType="none"/></fill>'
  + '<fill><patternFill patternType="gray125"/></fill>'
  + '<fill><patternFill patternType="solid"><fgColor rgb="FF0E7490"/><bgColor rgb="FF0E7490"/></patternFill></fill>'
  + '</fills>'
  + '<borders count="2">'
  + '<border><left/><right/><top/><bottom/><diagonal/></border>'
  + '<border><left/><right/><top style="thin"><color rgb="FF161D21"/></top><bottom style="double"><color rgb="FF161D21"/></bottom><diagonal/></border>'
  + '</borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="8">'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' // 0 normal
  + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0"/>' // 1 title
  + '<xf numFmtId="0" fontId="2" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' // 2 header
  + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' // 3 money
  + '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' // 4 qty
  + '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>' // 5 total text
  + '<xf numFmtId="164" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>' // 6 total money
  + '<xf numFmtId="165" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>' // 7 total qty
  + '</cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
  + '</styleSheet>';

function safeSheetName(name, used) {
  let base = String(name || 'Sheet').replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31) || 'Sheet';
  let candidate = base;
  let i = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` ${i++}`;
    candidate = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

// buildXlsx(sheets, { title }) -> Buffer (a valid .xlsx)
function buildXlsx(sheets, { title = 'Karobar' } = {}) {
  if (!Array.isArray(sheets) || !sheets.length) throw new Error('At least one sheet is required.');
  const used = new Set();
  const named = sheets.map((s) => ({ ...s, name: safeSheetName(s.name, used) }));

  const workbookXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<workbookPr/>'
    + '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="18000" windowHeight="9000"/></bookViews>'
    + '<sheets>'
    + named.map((s, i) => `<sheet name="${escXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')
    + '</sheets>'
    // Print titles: repeat title+header rows on every printed page.
    + '<definedNames>'
    + named.map((s, i) => {
      const headerRow = (s.titleRows || []).length + 1;
      return `<definedName name="_xlnm.Print_Titles" localSheetId="${i}">`
        + `'${escXml(s.name.replace(/'/g, "''"))}'!$1:$${headerRow}</definedName>`;
    }).join('')
    + '</definedNames>'
    + '</workbook>';

  const workbookRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + named.map((s, i) => `<Relationship Id="rId${i + 1}" `
      + 'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
      + `Target="worksheets/sheet${i + 1}.xml"/>`).join('')
    + `<Relationship Id="rId${named.length + 1}" `
    + 'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '</Relationships>';

  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + named.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" `
      + 'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
    + '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
    + '</Types>';

  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
    + '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
    + '</Relationships>';

  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const coreXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
    + 'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
    + 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    + `<dc:title>${escXml(title)}</dc:title><dc:creator>Karobar App</dc:creator>`
    + `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>`
    + `<dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>`
    + '</cp:coreProperties>';
  const appXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
    + '<Application>Karobar App</Application></Properties>';

  return zipStore([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'docProps/core.xml', data: coreXml },
    { name: 'docProps/app.xml', data: appXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRels },
    { name: 'xl/styles.xml', data: STYLES_XML },
    ...named.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s) })),
  ]);
}

module.exports = { buildXlsx, crc32, _zipStore: zipStore, _sheetXml: sheetXml, _colLetter: colLetter };
