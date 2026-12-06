(function () {
  let currentStep = 1;
  let busy = false;
  let initInfo = null;
  let installDir = '';
  let verifiedLicense = null;
  let selectedDump = null;
  let importSummaryText = 'Skipped (Fresh Database)';

  const $ = (id) => document.getElementById(id);
  const btnBack = $('btn-back');
  const btnNext = $('btn-next');
  const btnSkip = $('btn-skip');

  function showStatus(step, type, msg) {
    const el = $(`step${step}-status`);
    if (!el) return;
    if (!msg) {
      el.className = 'status-banner hidden';
      el.textContent = '';
      return;
    }
    el.className = `status-banner ${type}`;
    el.textContent = msg;
  }

  function setStep(step) {
    currentStep = step;
    document.querySelectorAll('.step-panel').forEach((p) => p.classList.remove('active'));
    $(`panel-${step}`).classList.add('active');

    document.querySelectorAll('.step-item').forEach((item) => {
      const s = Number(item.dataset.step);
      item.classList.remove('active', 'done');
      if (s < step) item.classList.add('done');
      else if (s === step) item.classList.add('active');
    });

    btnBack.disabled = step === 1 || step >= 5 || busy;
    btnSkip.classList.toggle('hidden', step !== 5);
    updateNextButton();
  }

  function updateNextButton() {
    if (busy) {
      btnNext.disabled = true;
      return;
    }
    if (currentStep === 1) {
      btnNext.textContent = 'Continue';
      btnNext.disabled = !($('chk-privacy').checked && $('chk-terms').checked);
    } else if (currentStep === 2) {
      btnNext.textContent = 'Initialize & Continue';
      btnNext.disabled = !installDir.trim();
    } else if (currentStep === 3) {
      btnNext.textContent = 'Activate & Continue';
      btnNext.disabled = !verifiedLicense;
    } else if (currentStep === 4) {
      btnNext.textContent = 'Create Admin & Continue';
      const name = $('admin-name').value.trim();
      const email = $('admin-email').value.trim();
      const pw = $('admin-password').value;
      const cf = $('admin-confirm').value;
      btnNext.disabled = !(name && email.includes('@') && pw.length >= 6 && pw === cf);
    } else if (currentStep === 5) {
      btnNext.textContent = selectedDump ? 'Import & Continue' : 'Continue';
      btnNext.disabled = !selectedDump;
    } else if (currentStep === 6) {
      btnNext.textContent = 'Launch Karobar App';
      btnNext.disabled = false;
    }
  }

  function updatePathPreview(dir) {
    installDir = dir;
    $('input-install-dir').value = dir;
    const sep = dir.includes('\\') ? '\\' : '/';
    const clean = dir.replace(/[\\/]+$/, '');
    $('preview-db').textContent = `${clean}${sep}karobar.sqlite`;
    $('preview-storage').textContent = `${clean}${sep}storage`;
    $('preview-backups').textContent = `${clean}${sep}backups`;
    updateNextButton();
  }

  async function verifyCurrentLicense() {
    const key = $('input-license-key').value.trim();
    const pill = $('license-verify-pill');
    const details = $('license-details');
    showStatus(3, null, '');
    verifiedLicense = null;

    if (!key) {
      pill.classList.add('hidden');
      details.classList.add('hidden');
      updateNextButton();
      return;
    }

    const res = await window.karobarSetup.verifyLicense(key);
    pill.classList.remove('hidden', 'ok', 'err');
    if (res.ok) {
      verifiedLicense = { key, ...res };
      pill.classList.add('ok');
      pill.textContent = `Valid ${res.tierLabel} License`;
      $('lic-tier').textContent = res.tierLabel;
      $('lic-binding').textContent = res.bindingType === 'machine_bound' ? 'Machine-ID Bound' : 'Open (Any Machine)';
      $('lic-expires').textContent = res.expiresAt ? new Date(res.expiresAt).toLocaleDateString() : 'Lifetime';
      $('lic-customer').textContent = res.customer || 'Licensed User';
      details.classList.remove('hidden');
    } else {
      pill.classList.add('err');
      pill.textContent = res.reason || 'Invalid License';
      details.classList.add('hidden');
    }
    updateNextButton();
  }

  // ---- Event Listeners ----

  $('btn-min').addEventListener('click', () => window.karobarSetup.windowControl('minimize'));
  $('btn-close').addEventListener('click', () => window.karobarSetup.windowControl('close'));

  $('chk-privacy').addEventListener('change', updateNextButton);
  $('chk-terms').addEventListener('change', updateNextButton);

  $('btn-browse-dir').addEventListener('click', async () => {
    const res = await window.karobarSetup.chooseDirectory();
    if (!res.canceled && res.path) {
      updatePathPreview(res.path);
    }
  });

  $('btn-copy-machine').addEventListener('click', async () => {
    if (!initInfo?.machineId) return;
    await navigator.clipboard.writeText(initInfo.machineId);
    const btn = $('btn-copy-machine');
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy ID'; }, 1500);
  });

  $('btn-load-lic').addEventListener('click', async () => {
    const res = await window.karobarSetup.pickLicenseFile();
    if (!res.canceled && res.content) {
      $('input-license-key').value = res.content;
      await verifyCurrentLicense();
    }
  });

  $('btn-verify-license').addEventListener('click', verifyCurrentLicense);
  $('input-license-key').addEventListener('input', () => {
    verifiedLicense = null;
    updateNextButton();
  });

  ['admin-name', 'admin-email', 'admin-password', 'admin-confirm'].forEach((id) => {
    $(id).addEventListener('input', updateNextButton);
  });

  $('btn-pick-dump').addEventListener('click', async () => {
    const res = await window.karobarSetup.pickDumpFile();
    if (!res.canceled && res.filePath) {
      selectedDump = res;
      const mb = (res.sizeBytes / (1024 * 1024)).toFixed(2);
      $('dump-filename').textContent = res.fileName;
      $('dump-filesize').textContent = `${mb} MB — ready to import (users & licenses excluded)`;
      showStatus(5, null, '');
      updateNextButton();
    }
  });

  window.karobarSetup.onImportProgress((data) => {
    const box = $('import-progress-box');
    box.classList.remove('hidden');
    if (data.phase === 'starting') {
      $('import-progress-label').textContent = `Importing ${data.totalTables} table(s)…`;
      $('import-progress-pct').textContent = '5%';
      $('import-progress-fill').style.width = '5%';
    } else if (data.total_rows > 0) {
      const pct = Math.min(99, Math.round(((data.processed_rows || 0) / data.total_rows) * 100));
      $('import-progress-label').textContent = `Importing ${data.current_table || ''} (${data.inserted || 0} inserted, ${data.updated || 0} updated)…`;
      $('import-progress-pct').textContent = `${pct}%`;
      $('import-progress-fill').style.width = `${pct}%`;
    }
  });

  btnBack.addEventListener('click', () => {
    if (currentStep > 1 && currentStep < 5) {
      setStep(currentStep - 1);
    }
  });

  btnSkip.addEventListener('click', () => {
    importSummaryText = 'Skipped (Fresh Database)';
    $('sum-import').textContent = importSummaryText;
    setStep(6);
  });

  btnNext.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    updateNextButton();

    try {
      if (currentStep === 1) {
        setStep(2);
      } else if (currentStep === 2) {
        showStatus(2, 'info', 'Initializing SQLite database and schema…');
        await window.karobarSetup.initDatabase(installDir);
        showStatus(2, null, '');
        $('sum-dir').textContent = installDir;
        setStep(3);
      } else if (currentStep === 3) {
        showStatus(3, 'info', 'Activating license…');
        const act = await window.karobarSetup.activateLicense(installDir, verifiedLicense.key);
        if (!act.ok) {
          showStatus(3, 'error', act.reason || 'License activation failed.');
          return;
        }
        $('sum-tier').textContent = `${act.tier_label} (${act.binding_type === 'machine_bound' ? 'Machine-ID Bound' : 'Open'})`;
        showStatus(3, null, '');
        setStep(4);
      } else if (currentStep === 4) {
        const name = $('admin-name').value.trim();
        const email = $('admin-email').value.trim();
        const password = $('admin-password').value;
        showStatus(4, 'info', 'Creating administrator account and starting local server…');
        const res = await window.karobarSetup.createAdmin(installDir, { name, email, password });
        if (!res.ok) {
          showStatus(4, 'error', 'Could not create admin user.');
          return;
        }
        $('sum-admin').textContent = `${res.user.name} (${res.user.email})`;
        showStatus(4, null, '');
        setStep(5);
      } else if (currentStep === 5) {
        showStatus(5, 'info', 'Importing database dump (excluding users & licenses)…');
        const res = await window.karobarSetup.inspectAndImportDump(selectedDump.filePath);
        $('import-progress-pct').textContent = '100%';
        $('import-progress-fill').style.width = '100%';
        const totals = res.totals || { inserted: 0, updated: 0, skipped: 0 };
        importSummaryText = `${totals.inserted} inserted, ${totals.updated} updated (${totals.skipped} skipped)`;
        $('sum-import').textContent = importSummaryText;
        showStatus(5, 'success', res.message || 'Import complete!');
        setStep(6);
      } else if (currentStep === 6) {
        await window.karobarSetup.completeAndLaunch();
      }
    } catch (err) {
      showStatus(currentStep, 'error', err?.message || String(err));
    } finally {
      busy = false;
      updateNextButton();
    }
  });

  // ---- Boot ----
  (async function boot() {
    initInfo = await window.karobarSetup.getInitInfo();
    document.body.classList.add(`platform-${initInfo.platform}`);
    $('app-version').textContent = `v${initInfo.version}`;
    $('sidebar-machine-id').textContent = initInfo.machineId;
    $('license-machine-id').textContent = initInfo.machineId;
    updatePathPreview(initInfo.defaultInstallDir);
    setStep(1);
  })();
})();
