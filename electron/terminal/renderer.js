(function () {
  const views = ['mode', 'discover', 'code', 'waiting', 'screen'];
  const show = (v) => views.forEach((x) =>
    document.getElementById(`view-${x}`).classList.toggle('hidden', x !== v));
  let selected = null;

  function screen(title, message, actions) {
    document.getElementById('screen-title').textContent = title;
    document.getElementById('screen-message').textContent = message;
    const box = document.getElementById('screen-box');
    box.className = 'warn';
    const holder = document.getElementById('screen-actions');
    holder.innerHTML = '';
    (actions || []).forEach(([label, fn, secondary]) => {
      const b = document.createElement('button');
      b.textContent = label;
      if (secondary) b.className = 'secondary';
      b.addEventListener('click', fn);
      holder.appendChild(b);
    });
    show('screen');
  }

  async function discover() {
    show('discover');
    const status = document.getElementById('discover-status');
    const list = document.getElementById('server-list');
    status.textContent = 'Looking for Karobar shop servers on this network…';
    list.innerHTML = '';
    const servers = await window.karobarTerminal.discover();
    if (!servers.length) {
      status.textContent = 'No shop server found. Make sure the main PC is on, Karobar is running there, and server mode is switched on in Server Dashboard. Then search again.';
      return;
    }
    status.textContent = servers.length > 1
      ? 'More than one shop found. Choose YOUR shop — check the name and fingerprint against Server Dashboard on the main PC.'
      : 'Found your shop server. Confirm it, then enter the pairing code.';
    servers.forEach((s) => {
      const b = document.createElement('button');
      b.className = 'server';
      const title = document.createElement('b');
      title.textContent = s.shopName + (s.pairingOpen ? ' — pairing open' : '');
      const fp = document.createElement('div');
      fp.className = 'fp';
      fp.textContent = `Fingerprint: ${s.fingerprint}`;
      b.append(title, fp);
      b.addEventListener('click', () => {
        selected = s;
        document.getElementById('code-shop').textContent = `Join ${s.shopName}`;
        show('code');
      });
      list.appendChild(b);
    });
  }

  document.getElementById('btn-standalone').addEventListener('click', () => window.karobarTerminal.chooseStandalone());
  document.getElementById('btn-terminal').addEventListener('click', discover);
  document.getElementById('btn-rediscover').addEventListener('click', discover);
  document.getElementById('btn-back').addEventListener('click', discover);
  document.getElementById('btn-join').addEventListener('click', async () => {
    const code = document.getElementById('pair-code').value.trim();
    const name = document.getElementById('counter-name').value.trim() || 'Counter';
    const err = document.getElementById('join-error');
    err.textContent = '';
    if (!/^\d{6}$/.test(code)) { err.textContent = 'Enter the 6-digit code from the main PC.'; return; }
    const r = await window.karobarTerminal.join(selected.serverUuid, code, name);
    if (r.state === 'waiting') show('waiting');
    else screen(r.title || 'Could not join', r.message || 'Pairing failed.', [['Try again', discover]]);
  });

  window.karobarTerminal.onState((s) => {
    if (!s) return;
    if (s.state === 'waiting') show('waiting');
    else if (s.screen) {
      const actions = [];
      if (s.screen.screen === 'cert_changed') {
        actions.push(['Admin confirmed — trust new fingerprint', () => window.karobarTerminal.confirmFingerprint()]);
        actions.push(['Pair again instead', async () => { await window.karobarTerminal.resetPairing(); discover(); }, true]);
      } else if (['rejected', 'expired', 'seat_full', 'already_delivered', 'identity_invalid'].includes(s.screen.screen)) {
        actions.push(['Pair again', async () => { await window.karobarTerminal.resetPairing(); discover(); }]);
      } else if (s.screen.screen === 'unreachable') {
        actions.push(['Search again', discover]);
      }
      screen(s.screen.title, s.screen.message, actions);
    }
  });

  window.karobarTerminal.getState().then((s) => {
    if (s && s.state === 'waiting') show('waiting');
    else if (s && s.screen) window.karobarTerminal.onState(() => {});
    else show('mode');
  });
})();
