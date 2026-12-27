// Distribution Module 1 — customer + invoice frontend slice.
// Licence status helper units + wiring assertions (retail gating, product
// modal reuse untouched, enforce PIN retry, print licence/NTN never CNIC).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  customerTypeLabel,
  distributionCompleteness,
  distributionSnapshotFromCustomer,
  documentSlotLabel,
  isLicenceEnforceBlock,
  licenceInfoForCustomer,
  licenceStatus,
  licenceWarningText,
  normalizeCustomerTypes,
  normalizeDistributionContext,
  validateDocumentFile,
} from '../../resources/js/components/distribution/licenceStatus.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const TODAY = new Date('2026-12-27T12:00:00');

const pharmacy = (over = {}) => ({
  name: 'Demo Pharmacy 1',
  distribution_customer_type: 'Retail Pharmacy',
  drug_licence_no: '05-000-00000',
  drug_licence_expiry: '2027-06-30',
  tax_number: '0000000-0',
  ...over,
});

test('licence status: valid / expiring / expired / missing', () => {
  assert.equal(licenceStatus(pharmacy(), { today: TODAY }).status, 'valid');
  const expiring = licenceStatus(pharmacy({ drug_licence_expiry: '2027-01-20' }), { today: TODAY });
  assert.equal(expiring.status, 'expiring');
  assert.equal(expiring.daysLeft, 24);
  assert.match(expiring.badgeLabel, /expires in 24 days/);
  assert.equal(licenceStatus(pharmacy({ drug_licence_expiry: '2026-12-27' }), { today: TODAY }).badgeLabel, 'Licence expires today');
  assert.equal(licenceStatus(pharmacy({ drug_licence_expiry: '2026-12-26' }), { today: TODAY }).status, 'expired');
  assert.equal(licenceStatus(pharmacy({ drug_licence_no: '' }), { today: TODAY }).status, 'missing');
  // Warn window is configurable.
  assert.equal(
    licenceStatus(pharmacy({ drug_licence_expiry: '2027-02-15' }), { today: TODAY, warnDays: 60 }).status,
    'expiring'
  );
  assert.equal(
    licenceStatus(pharmacy({ drug_licence_expiry: '2027-02-15' }), { today: TODAY, warnDays: 30 }).status,
    'valid'
  );
});

test('doctor uses registration with the Settings label; institute uses institute licence', () => {
  const doctor = {
    distribution_customer_type: 'Doctor',
    registration_no: '00000-P',
    registration_expiry: '2028-01-31',
    drug_licence_no: 'SHOULD-NOT-USE',
  };
  const info = licenceInfoForCustomer(doctor, { doctorLabel: 'PMDC Registration' });
  assert.equal(info.number, '00000-P');
  assert.equal(licenceStatus(doctor, { today: TODAY }).badgeLabel, 'PMDC valid');
  assert.equal(documentSlotLabel('licence', doctor, {}), 'PMDC Registration Copy');
  assert.equal(documentSlotLabel('ntn_certificate', doctor, {}), 'NTN Certificate');

  const institute = { distribution_customer_type: 'Institute / Hospital', drug_licence_no: 'INS-1' };
  assert.equal(licenceInfoForCustomer(institute).label, 'Institute Pharmacy Licence');
  assert.equal(documentSlotLabel('licence', institute, {}), 'Institute Licence Copy');
});

test('licence warning text covers expiring, expired, missing and NTN', () => {
  assert.equal(licenceWarningText(pharmacy(), { today: TODAY }), null);
  assert.match(
    licenceWarningText(pharmacy({ drug_licence_expiry: '2027-01-20' }), { today: TODAY }),
    /expires in 24 days/
  );
  assert.match(
    licenceWarningText(pharmacy({ drug_licence_no: '', tax_number: '' }), { today: TODAY }),
    /no Drug Licence number on file\. NTN is missing\./
  );
});

test('completeness counts type-aware fields and lists what is missing', () => {
  const full = distributionCompleteness({
    distribution_customer_type: 'Retail Pharmacy',
    proprietor_name: 'Demo Owner',
    address: 'Main Bazaar',
    town_id: 3,
    mobile: '0300-0000000',
    drug_licence_no: '05-000-00000',
    drug_licence_expiry: '2027-06-30',
    tax_number: '0000000-0',
    distribution_salesman_id: 2,
  });
  assert.equal(full.percent, 100);
  assert.deepEqual(full.missing, []);

  const empty = distributionCompleteness({ distribution_customer_type: 'Doctor' });
  assert.ok(empty.percent < 20);
  assert.ok(empty.missing.includes('Specialisation'));
  assert.ok(empty.missing.includes('PMDC Registration number'));
});

test('document validation: JPG/PNG/PDF only, 10 MB max', () => {
  assert.equal(validateDocumentFile({ name: 'licence.pdf', type: 'application/pdf', size: 1024 }), null);
  assert.equal(validateDocumentFile({ name: 'photo.jpg', type: 'image/jpeg', size: 5 * 1024 * 1024 }), null);
  assert.match(validateDocumentFile({ name: 'notes.docx', type: '', size: 10 }), /JPG\/PNG/);
  assert.match(
    validateDocumentFile({ name: 'big.pdf', type: 'application/pdf', size: 11 * 1024 * 1024 }),
    /10 MB/
  );
});

test('context normalisation: retail default, distribution/both, entitlement gate', () => {
  assert.equal(normalizeDistributionContext({}, null).hasDistribution, false);
  assert.equal(normalizeDistributionContext({ businessMode: 'distribution', distributionEntitled: true }).hasDistribution, true);
  assert.equal(normalizeDistributionContext({ businessMode: 'both', distributionEntitled: true }).hasDistribution, true);
  // Paid add-on gate: not entitled hides distribution even in distribution mode.
  assert.equal(normalizeDistributionContext({ businessMode: 'distribution', distributionEntitled: false }).hasDistribution, false);
  const fromApi = normalizeDistributionContext({}, {
    business_mode: 'both',
    licence_mode: 'enforce',
    warn_days: 45,
    customer_types: ['Retail Pharmacy', { value: 'doctor', label: 'Doctor' }],
    doctor_label: 'PMC Registration',
  });
  assert.equal(fromApi.hasDistribution, true);
  assert.equal(fromApi.licenceMode, 'enforce');
  assert.equal(fromApi.warnDays, 45);
  assert.equal(fromApi.doctorLabel, 'PMC Registration');
  assert.equal(fromApi.printLicenceNtn, true);
  assert.equal(normalizeDistributionContext({}, { print_licence_ntn: false }).printLicenceNtn, false);
  assert.equal(normalizeDistributionContext({}, { licence_mode: 'bogus' }).licenceMode, 'warn');
});

test('customer types normalise and label; snapshot copies town/area/salesman', () => {
  const types = normalizeCustomerTypes(['Institute / Hospital']);
  assert.equal(types[0].value, 'Institute / Hospital');
  assert.equal(customerTypeLabel('Retail Pharmacy'), 'Retail Pharmacy');
  assert.deepEqual(
    distributionSnapshotFromCustomer({ town_id: 3, area_id: 9, distribution_salesman_id: 2 }),
    { distribution_town_id: 3, distribution_area_id: 9, distribution_salesman_id: 2 }
  );
});

test('enforce block detection only fires on licence/NTN 422s', () => {
  assert.equal(isLicenceEnforceBlock({ response: { status: 422, data: { requires_licence_override: true } } }), true);
  assert.equal(
    isLicenceEnforceBlock({ response: { status: 422, data: { message: 'Licence expired. Manager PIN override required.' } } }),
    true
  );
  assert.equal(isLicenceEnforceBlock({ response: { status: 422, data: { requires_override: true, message: 'Credit limit exceeded' } } }), false);
  assert.equal(isLicenceEnforceBlock({ response: { status: 500, data: { requires_licence_override: true } } }), false);
});

test('wiring: retail gating, modal reuse, PIN retry, print line without CNIC', () => {
  const customerForm = read('resources/js/pages/Customers/CustomerForm.jsx');
  assert.match(customerForm, /distribution\.hasDistribution && \(/);
  assert.match(customerForm, /Retail mode: payload exactly as before Module 1/);

  const index = read('resources/js/pages/Customers/index.jsx');
  assert.match(index, /Licence \/ Registration/);
  assert.match(index, /data-distribution-customer-filters/);

  const wholesale = read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
  // Existing product entry reused exactly; no new modal wiring.
  assert.match(wholesale, /import ProductSearchInput from "\.\.\/\.\.\/components\/ProductSearchInput\.jsx"/);
  assert.doesNotMatch(wholesale, /ProductSearchModal/);
  assert.match(wholesale, /DistributionInvoiceHeader/);
  assert.match(wholesale, /isLicenceEnforceBlock\(err\)/);
  assert.match(wholesale, /"Distribution Invoice"/);

  const documents = read('resources/js/components/distribution/CustomerDocuments.jsx');
  assert.match(documents, /\/documents/);
  assert.match(documents, /ntn_certificate/);
  // Scan with Phone in both document slots (existing customer only).
  assert.match(documents, /Scan with Phone/);
  assert.match(documents, /data-distribution-document-scan/);
  assert.match(documents, /\/api\/phone-upload\/intent/); // hub shortcut supersedes one-time capture (2026-12-27)
  assert.doesNotMatch(documents, /documents\/capture-session/);
  assert.match(documents, /Save the customer first to scan with phone/);

  const show = read('resources/js/pages/SaleInvoice/Show.jsx');
  assert.match(show, /data-distribution-print-licence/);
  assert.match(show, /NTN: \$\{inv\.customer\.tax_number\}/);
  const licenceLine = show.slice(show.indexOf('data-distribution-print-licence'));
  assert.doesNotMatch(licenceLine.slice(0, 600), /cnic/i);
});
