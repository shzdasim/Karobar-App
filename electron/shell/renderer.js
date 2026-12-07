(function () {
  const tabsList = document.getElementById('tabs-list');
  const btnBack = document.getElementById('btn-back');
  const btnForward = document.getElementById('btn-forward');
  const btnReload = document.getElementById('btn-reload');
  const btnHome = document.getElementById('btn-home');
  const btnNewTab = document.getElementById('btn-new-tab');
  const btnNewPos = document.getElementById('btn-new-pos');
  const btnUpdate = document.getElementById('btn-update');

  let currentUpdateState = { status: 'idle' };

  function renderTabs(state) {
    const { tabs = [], activeTabId, canGoBack, canGoForward } = state || {};
    btnBack.disabled = !canGoBack;
    btnForward.disabled = !canGoForward;

    tabsList.innerHTML = '';
    for (const tab of tabs) {
      const el = document.createElement('div');
      el.className = `tab-item${tab.id === activeTabId ? ' active' : ''}${tab.loading ? ' loading' : ''}`;
      el.title = tab.title || 'Karobar App';

      const dot = document.createElement('span');
      dot.className = 'tab-dot';

      const title = document.createElement('span');
      title.className = 'tab-title';
      title.textContent = tab.title || 'Karobar App';

      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'tab-close';
      close.title = 'Close Tab';
      close.innerHTML = '&times;';
      close.addEventListener('click', (e) => {
        e.stopPropagation();
        window.karobarShell.closeTab(tab.id);
      });

      el.addEventListener('click', () => {
        window.karobarShell.switchTab(tab.id);
      });
      el.addEventListener('auxclick', (e) => {
        if (e.button === 1) {
          e.preventDefault();
          window.karobarShell.closeTab(tab.id);
        }
      });

      el.appendChild(dot);
      el.appendChild(title);
      el.appendChild(close);
      tabsList.appendChild(el);
    }
  }

  function renderUpdate(data) {
    currentUpdateState = data || { status: 'idle' };
    btnUpdate.className = 'update-pill';
    if (currentUpdateState.status === 'available') {
      btnUpdate.textContent = `Update v${currentUpdateState.version} Available`;
    } else if (currentUpdateState.status === 'downloading') {
      btnUpdate.classList.add('downloading');
      btnUpdate.textContent = `Updating ${Math.round(currentUpdateState.percent || 0)}%`;
    } else if (currentUpdateState.status === 'downloaded') {
      btnUpdate.classList.add('ready');
      btnUpdate.textContent = `Restart to v${currentUpdateState.version}`;
    } else {
      btnUpdate.classList.add('hidden');
    }
  }

  btnBack.addEventListener('click', () => window.karobarShell.navAction('back'));
  btnForward.addEventListener('click', () => window.karobarShell.navAction('forward'));
  btnReload.addEventListener('click', () => window.karobarShell.navAction('reload'));
  btnHome.addEventListener('click', () => window.karobarShell.navAction('home'));
  btnNewTab.addEventListener('click', () => window.karobarShell.newTab('/'));
  btnNewPos.addEventListener('click', () => window.karobarShell.newTab('/sale-invoices/pos'));

  btnUpdate.addEventListener('click', () => {
    if (currentUpdateState.status === 'available') {
      window.karobarShell.updateAction('download');
    } else if (currentUpdateState.status === 'downloaded') {
      window.karobarShell.updateAction('install');
    }
  });

  window.karobarShell.onTabsUpdated(renderTabs);
  window.karobarShell.onUpdateStatus(renderUpdate);

  window.karobarShell.getState().then(renderTabs);
})();
