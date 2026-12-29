'use strict';
// Phone Upload hub phone page (Malik-approved design 2026-12-27).
// Self-contained, no external assets (shop LAN may have no
// internet). English + Urdu labels, big layman buttons, Graphite
// Signal colours (cyan accent, 5px radius), light + dark.
//
// The page stays good while the shop computer is running: pair once
// (code + desktop approval), then upload any number of times.
// Failed uploads stay in an on-phone queue (IndexedDB, so photos
// survive the browser closing) with a Retry button — the phone
// never has to connect from the start again for a failed upload.
// A new connection is needed only after the computer restarts or
// Admin/Manager disconnects this phone / shows a new QR.
function phoneUploadPageHtml() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Phone Upload — Karobar</title>
<style>
:root{--bg:#f4f6f8;--card:#fff;--text:#1f2937;--muted:#64748b;--border:#d7dee6;--accent:#0e7490;--accent-text:#fff;--ok:#15803d;--warn:#b45309;--bad:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#11161c;--card:#1b232e;--text:#e5edf5;--muted:#94a3b8;--border:#334155;--accent:#22a7c9;--accent-text:#06222b;--ok:#4ade80;--warn:#fbbf24;--bad:#f87171}}
*{box-sizing:border-box}body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;padding:16px;background:var(--bg);color:var(--text)}
h1{font-size:22px;margin:0}.sub{color:var(--muted);margin:4px 0 14px;font-size:14px}
.card{background:var(--card);border:1px solid var(--border);border-radius:5px;padding:14px;margin:0 0 12px}
button{display:block;width:100%;padding:16px;margin:10px 0;font-size:18px;font-weight:700;border:0;border-radius:5px;background:var(--accent);color:var(--accent-text);cursor:pointer}
button.secondary{background:var(--card);color:var(--accent);border:2px solid var(--accent)}
button.small{padding:10px;font-size:16px;margin:6px 0}
button:disabled{opacity:.45}
input[type=text],input[type=tel],textarea{width:100%;padding:14px;font-size:18px;border:1px solid var(--border);border-radius:5px;background:var(--card);color:var(--text);margin:6px 0}
.section{display:flex;justify-content:space-between;align-items:center;gap:10px;text-align:left}
.section .ur{font-size:20px;font-weight:700}
.section .en{font-size:17px;font-weight:700}
.section .hint{font-size:13px;color:var(--muted);font-weight:400}
.pill{display:inline-block;padding:2px 10px;border-radius:999px;font-size:13px;font-weight:700;border:1px solid var(--border)}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}.muted{color:var(--muted)}
#banner{display:none;border-radius:5px;padding:12px;margin:0 0 12px;font-size:15px;background:var(--card);border:1px solid var(--warn)}
.thumbs{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
.thumbs img{width:72px;height:72px;object-fit:cover;border-radius:5px;border:1px solid var(--border)}
.pick{display:block;width:100%;text-align:left;padding:12px;margin:6px 0;font-size:16px;background:var(--card);color:var(--text);border:1px solid var(--border);border-radius:5px}
.licence{font-size:13px;font-weight:700}
.hidden{display:none!important}
.row{display:flex;gap:8px}.row button{flex:1}
label{font-size:14px;color:var(--muted)}
</style></head><body>
<h1>Phone Upload</h1>
<p class="sub">فون سے اپ لوڈ · Send documents to the shop computer</p>
<div id="banner" role="status"></div>

<div id="pairView" class="hidden">
  <div class="card">
    <p><b>Connect this phone (one time)</b><br><span class="muted">فون کو جوڑیں · Type the 6-digit code shown on the computer, then Admin or Manager approves this phone on the computer.</span></p>
    <label for="phoneName">Phone name · فون کا نام</label>
    <input id="phoneName" type="text" placeholder="Counter phone" autocomplete="off">
    <label for="pairCode">6-digit code · کوڈ</label>
    <input id="pairCode" type="tel" inputmode="numeric" maxlength="6" placeholder="123456" autocomplete="off">
    <button id="pairBtn">Connect · جوڑیں</button>
    <p id="pairStatus" class="muted"></p>
  </div>
</div>

<div id="homeView" class="hidden">
  <div class="card">
    <span class="pill ok" id="connPill">Connected · منسلک ہے</span>
    <span class="muted" id="phoneLabel"></span>
    <p class="muted" style="margin:8px 0 0">This page stays good while the shop computer is on. Add it to the home screen for next time.</p>
  </div>
  <div id="intentCard" class="card hidden"></div>
  <button class="section secondary" data-section="purchase_invoice"><span><span class="en">Purchase Invoice</span><br><span class="hint">Supplier bill photos, many pages</span></span><span class="ur">خریداری انوائس</span></button>
  <button class="section secondary" data-section="drug_licence"><span><span class="en">Drug Licence</span><br><span class="hint">Pick customer, then photo</span></span><span class="ur">ڈرگ لائسنس</span></button>
  <button class="section secondary" data-section="ntn_certificate"><span><span class="en">NTN Certificate</span><br><span class="hint">Pick customer, then photo</span></span><span class="ur">این ٹی این سرٹیفکیٹ</span></button>
  <button class="section secondary" data-section="other_document"><span><span class="en">Other Document</span><br><span class="hint">Customer or supplier document</span></span><span class="ur">دیگر دستاویز</span></button>
  <button id="myUploadsBtn" class="secondary">My Uploads · میری اپ لوڈز</button>
</div>

<div id="sendView" class="hidden">
  <div class="card">
    <h1 id="sendTitle" style="font-size:20px"></h1>
    <p class="sub" id="sendHint"></p>
    <div id="partyBox" class="hidden">
      <label id="partyLabel" for="partySearch">Customer · گاہک</label>
      <input id="partySearch" type="text" placeholder="Type name…" autocomplete="off">
      <div id="partyHits"></div>
      <p id="partyPicked"></p>
      <div id="partyKindRow" class="row hidden">
        <button type="button" id="kindCustomer" class="small">Customer · گاہک</button>
        <button type="button" id="kindSupplier" class="small secondary">Supplier · سپلائر</button>
      </div>
    </div>
    <div id="noteBox" class="hidden">
      <label for="noteText">Note (optional) · نوٹ</label>
      <input id="noteText" type="text" placeholder="e.g. Agreement copy" autocomplete="off">
    </div>
    <div class="thumbs" id="thumbs"></div>
    <p id="fileInfo" class="muted"></p>
    <button id="cameraBtn">Take Photo · تصویر لیں</button>
    <button id="galleryBtn" class="secondary">Gallery / PDF · گیلری</button>
    <p id="sendStatus" class="muted" role="status"></p>
    <button id="sendBtn" disabled>Send · بھیجیں</button>
    <button id="backBtn" class="secondary">Back · واپس</button>
  </div>
</div>

<div id="uploadsView" class="hidden">
  <div class="card">
    <h1 style="font-size:20px">My Uploads · میری اپ لوڈز</h1>
    <div id="uploadsList"></div>
    <button id="uploadsBackBtn" class="secondary">Back · واپس</button>
  </div>
</div>

<input id="camera" type="file" accept="image/*" capture="environment" class="hidden">
<input id="gallery" type="file" accept="image/*,.pdf,application/pdf" class="hidden">
<p style="margin-top:18px;font-size:14px"><a href="/api/purchase-ocr/capture-setup" target="_blank" rel="noopener" style="color:var(--accent)">Remove the security warning next time (one-time setup)</a></p>

<script>
var BASE = '/api/phone-upload';
var SECTION_INFO = {
  purchase_invoice: { en:'Purchase Invoice', ur:'خریداری انوائس', hint:'Take a photo of every page. The computer will check it before anything is saved.', party:null, multi:true, maxMb:15 },
  drug_licence: { en:'Drug Licence', ur:'ڈرگ لائسنس', hint:'Pick the customer first, then take a clear photo of the licence.', party:'customer', multi:false, maxMb:10 },
  ntn_certificate: { en:'NTN Certificate', ur:'این ٹی این سرٹیفکیٹ', hint:'Pick the customer first, then take a clear photo of the NTN certificate.', party:'customer', multi:false, maxMb:10 },
  other_document: { en:'Other Document', ur:'دیگر دستاویز', hint:'Pick a customer or supplier, then take a photo of the document.', party:'either', multi:false, maxMb:10 }
};
var pairToken = '';
if (location.pathname.indexOf('/pair/') >= 0) pairToken = location.pathname.split('/').pop();
var deviceToken = '';
try { deviceToken = localStorage.getItem('karobar_phone_upload_token') || ''; } catch (e) {}
var current = { section:null, partyKind:'customer', party:null, files:[] };
var intent = null;

function $(id){ return document.getElementById(id); }
function show(id){
  ['pairView','homeView','sendView','uploadsView'].forEach(function(v){
    $(v).classList.toggle('hidden', v !== id);
  });
}
function banner(text){
  var b = $('banner');
  if (!text) { b.style.display = 'none'; b.textContent = ''; return; }
  b.style.display = 'block'; b.textContent = text;
}
function readJson(r){
  return r.text().then(function(t){
    var d = null;
    try { d = JSON.parse(t); } catch (e) {}
    if (!r.ok) {
      var err = new Error((d && d.message) || 'The computer could not receive it. Use Retry.');
      err.status = r.status; err.code = d && d.code;
      throw err;
    }
    if (!d) throw new Error('The computer sent an unclear reply. Use Retry.');
    return d;
  });
}
function api(path, opts){
  opts = opts || {};
  opts.headers = opts.headers || {};
  if (deviceToken) opts.headers['X-Phone-Token'] = deviceToken;
  var timeoutMs = opts.timeoutMs || 30000;
  delete opts.timeoutMs;
  var timer = null;
  if (window.AbortController) {
    var ctrl = new AbortController();
    opts.signal = ctrl.signal;
    timer = setTimeout(function(){ ctrl.abort(); }, timeoutMs);
  }
  return fetch(BASE + path, opts).then(readJson).catch(function(e){
    if (e && e.name === 'AbortError') {
      throw new Error('The computer did not answer in time. Check Wi-Fi, then use Retry.');
    }
    throw e;
  }).then(function(v){ if (timer) clearTimeout(timer); return v; },
    function(e){ if (timer) clearTimeout(timer); throw e; });
}
function apiJson(path, body){
  return api(path, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body || {}) });
}

// ---- On-phone queue (IndexedDB): photos survive browser close ----
function idb(){
  return new Promise(function(resolve, reject){
    var req = indexedDB.open('karobar-phone-upload', 1);
    req.onupgradeneeded = function(){ req.result.createObjectStore('queue', { keyPath:'clientId' }); };
    req.onsuccess = function(){ resolve(req.result); };
    req.onerror = function(){ reject(req.error); };
  });
}
function serializeItem(item){
  var copy = {};
  Object.keys(item).forEach(function(k){ if (k !== 'files') copy[k] = item[k]; });
  copy.files = [];
  var chain = Promise.resolve();
  (item.files || []).forEach(function(f){
    chain = chain.then(function(){
      var blob = f.blob;
      var toBuf = blob && blob.arrayBuffer ? blob.arrayBuffer()
        : new Promise(function(resolve){
            var r = new FileReader();
            r.onload = function(){ resolve(r.result); };
            r.onerror = function(){ resolve(new ArrayBuffer(0)); };
            r.readAsArrayBuffer(blob);
          });
      return toBuf.then(function(buf){
        copy.files.push({ name: f.name, type: (blob && blob.type) || 'image/jpeg', data: buf });
      });
    });
  });
  return chain.then(function(){ return copy; });
}
function deserializeItem(item){
  if (item && item.files) {
    item.files = item.files.map(function(f){
      if (f.blob) return f;
      return { name: f.name, blob: new Blob([f.data || new ArrayBuffer(0)],
        { type: f.type || 'image/jpeg' }) };
    });
  }
  return item;
}
function queuePut(item){
  return serializeItem(item).then(function(copy){
    return idb().then(function(db){
      return new Promise(function(resolve, reject){
        var done = false;
        var timer = setTimeout(function(){
          if (!done) { done = true; reject(new Error('queue timeout')); }
        }, 8000);
        var tx = db.transaction('queue', 'readwrite');
        tx.objectStore('queue').put(copy);
        tx.oncomplete = function(){ if (!done) { done = true; clearTimeout(timer); resolve(); } };
        tx.onerror = function(){ if (!done) { done = true; clearTimeout(timer); reject(tx.error); } };
        tx.onabort = tx.onerror;
      });
    });
  });
}
// Queueing keeps photos safe for Retry, but a phone storage hiccup
// must never stop the send itself reaching the computer.
function queuePutSafe(item){
  return queuePut(item).catch(function(){ return null; });
}
function queueAll(){
  return idb().then(function(db){
    return new Promise(function(resolve, reject){
      var req = db.transaction('queue').objectStore('queue').getAll();
      req.onsuccess = function(){ resolve((req.result || []).map(deserializeItem)); };
      req.onerror = function(){ reject(req.error); };
    });
  }).catch(function(){ return []; });
}
function queueDelete(clientId){
  return idb().then(function(db){
    return new Promise(function(resolve){
      var tx = db.transaction('queue', 'readwrite');
      tx.objectStore('queue').delete(clientId);
      tx.oncomplete = resolve; tx.onerror = resolve;
    });
  }).catch(function(){});
}
function newClientId(){
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return 'up-' + Date.now() + '-' + Math.random().toString(16).slice(2);
}

// iPhone photos are often HEIC and very large: convert to a
// right-sized JPEG on the phone (orientation applied), like the
// invoice capture page. PDFs go as-is; the computer checks the
// real file type either way.
function prepare(file){
  if (!file.type || file.type.indexOf('image/') !== 0) return Promise.resolve(file);
  function draw(source, w, h){
    return new Promise(function(resolve){
      try {
        var scale = Math.min(1, 3200 / Math.max(w, h));
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(function(blob){ resolve(blob && blob.size ? blob : file); }, 'image/jpeg', 0.9);
      } catch (e) { resolve(file); }
    });
  }
  if (window.createImageBitmap) {
    return createImageBitmap(file, { imageOrientation:'from-image' })
      .then(function(bitmap){ return draw(bitmap, bitmap.width, bitmap.height); })
      .catch(function(){ return file; });
  }
  return Promise.resolve(file);
}
function preparedName(file, body){
  var name = (file.name || 'phone-photo.jpg').replace(/\\.(heic|heif)$/i, '.jpg');
  if (body && body.type === 'image/jpeg') name = name.replace(/\\.[^.]+$/, '') + '.jpg';
  if (body && body.type === 'image/png') name = name.replace(/\\.[^.]+$/, '') + '.png';
  return name;
}

// Send one queued item. Any failure keeps the item in the queue
// with its photos; Retry sends the same item again (the computer
// recognises it and never makes a duplicate).
function sendItem(item, onProgress){
  item.state = 'sending'; item.error = '';
  return queuePutSafe(item).then(function(){
    return apiJson('/phone/uploads', {
      client_upload_id: item.clientId, section: item.section,
      customer_id: item.customerId, supplier_id: item.supplierId, note: item.note
    });
  }).then(function(start){
    item.serverId = start.id;
    var received = start.received_pages || [];
    var chain = Promise.resolve();
    item.files.forEach(function(f, i){
      var pageNo = i + 1;
      if (received.indexOf(pageNo) >= 0 && start.status !== 'receiving') return;
      chain = chain.then(function(){
        if (onProgress) onProgress(pageNo, item.files.length);
        return api('/phone/uploads/' + item.serverId + '/files?page_no=' + pageNo +
          '&name=' + encodeURIComponent(f.name), {
          method:'POST', headers:{'Content-Type':'application/octet-stream'}, body:f.blob,
          timeoutMs: 180000
        });
      });
    });
    return chain.then(function(){
      return apiJson('/phone/uploads/' + item.serverId + '/finish', {});
    });
  }).then(function(done){
    item.state = 'sent'; item.serverStatus = done.status; item.error = '';
    return queuePutSafe(item).then(function(){ return item; });
  }).catch(function(e){
    item.state = 'failed';
    item.error = (e && e.message) || 'Could not reach the computer. Check Wi-Fi, then use Retry.';
    if (e && e.code === 'phone_not_connected') {
      item.error = 'This phone was disconnected on the computer, or the computer restarted. Your uploads are safe here. Ask Admin or Manager to open Phone Upload on the computer and connect this phone again, then use Retry.';
    }
    return queuePutSafe(item).then(function(){ throw item; });
  });
}
function retryAll(){
  return queueAll().then(function(items){
    var failed = items.filter(function(i){ return i.state === 'failed' || i.state === 'queued'; });
    var chain = Promise.resolve();
    failed.forEach(function(item){
      chain = chain.then(function(){ return sendItem(item).catch(function(){}); });
    });
    return chain;
  });
}
window.addEventListener('online', function(){ banner(''); retryAll().then(renderUploadsIfOpen); });

// ---- Pairing ----
var pairPoll = null;
function startPair(){
  var name = $('phoneName').value.trim() || 'Counter phone';
  var code = $('pairCode').value.trim();
  if (!pairToken) {
    $('pairStatus').textContent = 'Open Phone Upload on the computer and connect this phone from the QR shown there.';
    return;
  }
  if (code.length !== 6) { $('pairStatus').textContent = 'Type the 6-digit code shown on the computer.'; return; }
  $('pairBtn').disabled = true;
  $('pairStatus').textContent = 'Asking the computer…';
  apiJson('/phone/pair', { pair_token: pairToken, code: code, phone_name: name })
    .then(function(d){
      $('pairStatus').textContent = 'Waiting for approval on the computer… Admin or Manager, please approve "' + d.phone_name + '".';
      var poll = function(){
        api('/phone/pair/' + d.pending_id + '?secret=' + encodeURIComponent(d.secret))
          .then(function(s){
            if (s.status === 'approved') {
              deviceToken = s.device_token;
              try { localStorage.setItem('karobar_phone_upload_token', deviceToken); } catch (e) {}
              try { history.replaceState(null, '', BASE + '/app'); } catch (e) {}
              banner('');
              loadHome();
              retryAll();
              return;
            }
            if (s.status === 'rejected' || s.status === 'expired') {
              $('pairBtn').disabled = false;
              $('pairStatus').textContent = s.message || 'Not approved. Please try again.';
              return;
            }
            pairPoll = setTimeout(poll, 1500);
          })
          .catch(function(){
            $('pairStatus').textContent = 'Cannot reach the computer. Check both are on the same Wi-Fi.';
            pairPoll = setTimeout(poll, 3000);
          });
      };
      poll();
    })
    .catch(function(e){
      $('pairBtn').disabled = false;
      $('pairStatus').textContent = e.message;
    });
}
$('pairBtn').onclick = startPair;

// ---- Home ----
function loadHome(){
  show('homeView');
  api('/phone/me').then(function(me){
    $('phoneLabel').textContent = me.phone_name ? '· ' + me.phone_name : '';
    if (!me.enabled) banner('Phone Upload is turned off on the computer. Ask Admin or Manager. Your queued uploads stay safe on this phone.');
    intent = me.intent || null;
    renderIntent();
  }).catch(function(e){
    if (e && e.code === 'phone_not_connected') {
      banner('This phone is not connected now (computer restarted, or disconnected on the computer). Queued uploads are safe below in My Uploads. Ask Admin or Manager to open Phone Upload on the computer and connect this phone again, then use Retry.');
      show('pairView');
      $('pairStatus').textContent = 'Connect again with the code shown on the computer.';
      return;
    }
    banner('Cannot reach the shop computer. Check this phone and the computer are on the same Wi-Fi, and the computer is on. Queued uploads are safe on this phone.');
    $('connPill').textContent = 'Not connected · منسلک نہیں';
    $('connPill').className = 'pill bad';
  });
}
function renderIntent(){
  var card = $('intentCard');
  if (!intent || !SECTION_INFO[intent.section]) { card.classList.add('hidden'); return; }
  var info = SECTION_INFO[intent.section];
  card.classList.remove('hidden');
  card.innerHTML = '';
  var p = document.createElement('p');
  p.innerHTML = '<b>Computer asked for:</b> ' + info.en + (intent.label ? ' — ' + intent.label : '');
  var btn = document.createElement('button');
  btn.textContent = 'Send ' + info.en + ' · ' + info.ur;
  btn.onclick = function(){ openSection(intent.section, intent); };
  card.appendChild(p); card.appendChild(btn);
}
Array.prototype.forEach.call(document.querySelectorAll('[data-section]'), function(btn){
  btn.onclick = function(){ openSection(btn.getAttribute('data-section'), null); };
});
$('myUploadsBtn').onclick = function(){ show('uploadsView'); renderUploads(); };
$('uploadsBackBtn').onclick = loadHome;
$('backBtn').onclick = loadHome;

// ---- Send one section ----
function openSection(section, prefill){
  var info = SECTION_INFO[section];
  current = { section: section, partyKind:'customer', party:null, files:[] };
  $('sendTitle').textContent = info.en + ' · ' + info.ur;
  $('sendHint').textContent = info.hint;
  $('thumbs').innerHTML = ''; $('fileInfo').textContent = ''; $('sendStatus').textContent = '';
  $('noteText').value = '';
  $('partySearch').value = ''; $('partyHits').innerHTML = ''; $('partyPicked').textContent = '';
  $('partyBox').classList.toggle('hidden', !info.party);
  $('partyKindRow').classList.toggle('hidden', info.party !== 'either');
  $('noteBox').classList.toggle('hidden', section !== 'other_document');
  $('gallery').multiple = Boolean(info.multi);
  updateSendBtn();
  show('sendView');
  if (prefill && (prefill.customer_id || prefill.supplier_id)) {
    current.partyKind = prefill.supplier_id ? 'supplier' : 'customer';
    current.party = { id: prefill.customer_id || prefill.supplier_id, name: prefill.label || '' };
    $('partyPicked').innerHTML = '<b>Picked:</b> ' + (prefill.label || '');
    updateKindButtons();
    updateSendBtn();
  }
  if (info.party) searchParty('');
}
function updateKindButtons(){
  $('kindCustomer').className = 'small' + (current.partyKind === 'customer' ? '' : ' secondary');
  $('kindSupplier').className = 'small' + (current.partyKind === 'supplier' ? '' : ' secondary');
  $('partyLabel').textContent = current.partyKind === 'supplier' ? 'Supplier · سپلائر' : 'Customer · گاہک';
}
$('kindCustomer').onclick = function(){ current.partyKind = 'customer'; current.party = null; $('partyPicked').textContent=''; updateKindButtons(); searchParty($('partySearch').value); updateSendBtn(); };
$('kindSupplier').onclick = function(){ current.partyKind = 'supplier'; current.party = null; $('partyPicked').textContent=''; updateKindButtons(); searchParty($('partySearch').value); updateSendBtn(); };
var searchTimer = null;
$('partySearch').oninput = function(){
  clearTimeout(searchTimer);
  var q = this.value;
  searchTimer = setTimeout(function(){ searchParty(q); }, 250);
};
function licenceText(status){
  if (status === 'valid') return '<span class="licence ok">Licence OK</span>';
  if (status === 'expiring') return '<span class="licence warn">Licence expiring soon</span>';
  if (status === 'expired') return '<span class="licence bad">Licence expired</span>';
  return '<span class="licence bad">Licence missing</span>';
}
function searchParty(q){
  var kind = current.partyKind === 'supplier' ? 'suppliers' : 'customers';
  api('/phone/' + kind + '?q=' + encodeURIComponent(q || ''))
    .then(function(rows){
      var box = $('partyHits'); box.innerHTML = '';
      if (!rows.length) { box.innerHTML = '<p class="muted">No name found. Check spelling.</p>'; return; }
      rows.forEach(function(r){
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'pick';
        b.innerHTML = '<b></b>' + (r.town ? ' <span class="muted">· ' + r.town + '</span>' : '') +
          (r.licence_status ? '<br>' + licenceText(r.licence_status) : '');
        b.querySelector('b').textContent = r.name;
        b.onclick = function(){
          current.party = r;
          $('partyPicked').innerHTML = '<b>Picked:</b> ';
          $('partyPicked').appendChild(document.createTextNode(r.name + (r.town ? ' · ' + r.town : '')));
          box.innerHTML = '';
          updateSendBtn();
        };
        box.appendChild(b);
      });
    })
    .catch(function(e){
      $('partyHits').innerHTML = '<p class="bad">' + ((e && e.message) || 'Cannot reach the computer.') + '</p>';
    });
}
function updateSendBtn(){
  var info = SECTION_INFO[current.section];
  var ok = current.files.length > 0 && (!info.party || current.party);
  $('sendBtn').disabled = !ok;
  $('fileInfo').textContent = current.files.length
    ? current.files.length + (current.files.length === 1 ? ' photo ready.' : ' pages ready.')
    : '';
}
$('cameraBtn').onclick = function(){ $('camera').click(); };
$('galleryBtn').onclick = function(){ $('gallery').click(); };
function onPick(input){
  var picked = Array.prototype.slice.call(input.files || []);
  input.value = '';
  var info = SECTION_INFO[current.section];
  var chain = Promise.resolve();
  picked.forEach(function(file){
    chain = chain.then(function(){
      return prepare(file).then(function(body){
        if (body.size > info.maxMb * 1024 * 1024) {
          $('sendStatus').textContent = 'Photo too big — max ' + info.maxMb + ' MB. Please take it again or choose a smaller photo.';
          return;
        }
        var entry = { name: preparedName(file, body), blob: body };
        if (info.multi) current.files.push(entry);
        else current.files = [entry];
        var thumbs = $('thumbs');
        if (!info.multi) thumbs.innerHTML = '';
        if (body.type && body.type.indexOf('image/') === 0) {
          var img = document.createElement('img');
          img.src = URL.createObjectURL(body);
          thumbs.appendChild(img);
        }
        updateSendBtn();
      });
    });
  });
}
$('camera').onchange = function(){ onPick(this); };
$('gallery').onchange = function(){ onPick(this); };
$('sendBtn').onclick = function(){
  var info = SECTION_INFO[current.section];
  var item = {
    clientId: newClientId(), section: current.section,
    customerId: current.party && current.partyKind === 'customer' ? current.party.id : null,
    supplierId: current.party && current.partyKind === 'supplier' ? current.party.id : null,
    targetLabel: current.party ? current.party.name : null,
    note: $('noteText').value.trim() || null,
    files: current.files, state:'queued', error:'', createdAt: Date.now()
  };
  $('sendBtn').disabled = true;
  $('sendBtn').textContent = 'Sending… · بھیجا جا رہا ہے';
  $('sendStatus').textContent = 'Sending to the computer… keep this page open.';
  queuePutSafe(item).then(function(){
    return sendItem(item, function(pageNo, total){
      $('sendStatus').textContent = 'Sending page ' + pageNo + ' of ' + total +
        '… keep this page open.';
      $('sendBtn').textContent = 'Sending page ' + pageNo + '/' + total + '…';
    });
  })
    .then(function(sent){
      $('sendBtn').textContent = 'Send · بھیجیں';
      $('sendStatus').textContent = sent.serverStatus === 'approved'
        ? 'Done. Saved on the computer.'
        : 'Sent. Waiting for approval on the computer. See My Uploads.';
      current.files = []; $('thumbs').innerHTML = ''; updateSendBtn();
    })
    .catch(function(failed){
      $('sendStatus').innerHTML = '';
      var p = document.createElement('p');
      p.className = 'bad';
      p.textContent = 'Not sent yet. ' + (failed.error || 'Check Wi-Fi.') + ' It is safe in My Uploads.';
      var btn = document.createElement('button');
      btn.textContent = 'Retry · دوبارہ کوشش';
      btn.onclick = function(){
        btn.disabled = true;
        btn.textContent = 'Sending… · بھیجا جا رہا ہے';
        sendItem(failed, function(pageNo, total){
          btn.textContent = 'Sending page ' + pageNo + '/' + total + '…';
        }).then(function(){
          $('sendStatus').textContent = 'Sent. Waiting for approval on the computer.';
        }).catch(function(){
          btn.disabled = false;
          btn.textContent = 'Retry · دوبارہ کوشش';
        });
      };
      $('sendStatus').appendChild(p); $('sendStatus').appendChild(btn);
      $('sendBtn').textContent = 'Send · بھیجیں';
      $('sendBtn').disabled = false;
    });
};

// ---- My Uploads ----
function statusText(item, server){
  if (item.state === 'failed') return '<span class="pill bad">Failed · ناکام</span>';
  if (item.state === 'sending' || item.state === 'queued') return '<span class="pill warn">Sending…</span>';
  var s = server ? server.status : item.serverStatus;
  if (s === 'approved') return '<span class="pill ok">Approved · منظور</span>';
  if (s === 'rejected') return '<span class="pill bad">Rejected · مسترد</span>';
  return '<span class="pill warn">Waiting · انتظار</span>';
}
function renderUploadsIfOpen(){
  if (!$('uploadsView').classList.contains('hidden')) renderUploads();
}
function renderUploads(){
  var list = $('uploadsList');
  list.innerHTML = '<p class="muted">Loading…</p>';
  queueAll().then(function(items){
    items.sort(function(a, b){ return (b.createdAt || 0) - (a.createdAt || 0); });
    var ids = items.map(function(i){ return i.clientId; }).join(',');
    return api('/phone/uploads?client_ids=' + encodeURIComponent(ids))
      .then(function(serverRows){ return { items: items, serverRows: serverRows }; })
      .catch(function(){ return { items: items, serverRows: [] }; });
  }).then(function(data){
    var byClient = {};
    data.serverRows.forEach(function(r){ byClient[r.client_upload_id] = r; });
    list.innerHTML = '';
    if (!data.items.length && !data.serverRows.length) {
      list.innerHTML = '<p class="muted">Nothing sent yet.</p>';
      return;
    }
    var seen = {};
    data.items.forEach(function(item){
      seen[item.clientId] = true;
      var server = byClient[item.clientId];
      var info = SECTION_INFO[item.section] || { en:item.section, ur:'' };
      var div = document.createElement('div');
      div.className = 'card';
      var html = '<b>' + info.en + '</b> ' + statusText(item, server);
      if (item.targetLabel) html += '<br><span class="muted"></span>';
      div.innerHTML = html;
      if (item.targetLabel) div.querySelector('.muted').textContent = item.targetLabel;
      if (item.state === 'failed') {
        var ep = document.createElement('p'); ep.className = 'bad'; ep.textContent = item.error || '';
        var rb = document.createElement('button');
        rb.textContent = 'Retry · دوبارہ کوشش';
        rb.onclick = function(){
          rb.disabled = true;
          sendItem(item).then(renderUploads).catch(renderUploads);
        };
        div.appendChild(ep); div.appendChild(rb);
      }
      if (server && server.status === 'rejected') {
        var rp = document.createElement('p'); rp.className = 'bad';
        rp.textContent = server.reject_reason || 'Please take the photo again.';
        var tb = document.createElement('button');
        tb.textContent = 'Retake · دوبارہ تصویر';
        tb.onclick = function(){
          openSection(item.section, {
            customer_id: item.customerId, supplier_id: item.supplierId,
            label: item.targetLabel
          });
        };
        div.appendChild(rp); div.appendChild(tb);
      }
      list.appendChild(div);
    });
    data.serverRows.forEach(function(r){
      if (seen[r.client_upload_id]) return;
      var info = SECTION_INFO[r.section] || { en:r.section };
      var div = document.createElement('div');
      div.className = 'card';
      div.innerHTML = '<b>' + info.en + '</b> ' + statusText({ state:'sent' }, r) +
        (r.target_label ? '<br><span class="muted"></span>' : '') +
        (r.status === 'rejected' && r.reject_reason ? '<p class="bad reject-reason"></p>' : '');
      if (r.target_label) div.querySelector('.muted').textContent = r.target_label;
      if (r.status === 'rejected') {
        if (r.reject_reason) div.querySelector('.reject-reason').textContent = r.reject_reason;
        var tb2 = document.createElement('button');
        tb2.textContent = 'Retake · دوبارہ تصویر';
        tb2.onclick = function(){
          openSection(r.section, {
            customer_id: r.customer_id, supplier_id: r.supplier_id,
            label: r.target_label
          });
        };
        div.appendChild(tb2);
      }
      list.appendChild(div);
    });
  });
}

// ---- Start ----
if (deviceToken && !pairToken) {
  loadHome();
  retryAll();
} else if (deviceToken && pairToken) {
  // Already connected phone opened the QR again: go straight home.
  api('/phone/me').then(function(){ loadHome(); retryAll(); })
    .catch(function(){ show('pairView'); });
} else {
  show('pairView');
  if (!pairToken) {
    $('pairStatus').textContent = 'Open Phone Upload on the computer and connect this phone from the QR shown there.';
  }
}
window.addEventListener('offline', function(){
  $('connPill').textContent = 'Not connected · منسلک نہیں';
  $('connPill').className = 'pill bad';
  banner('No connection. Your uploads are safe on this phone. When Wi-Fi is back, use Retry · دوبارہ کوشش.');
});
setInterval(function(){
  if (!$('homeView').classList.contains('hidden')) {
    api('/phone/me').then(function(me){
      $('connPill').textContent = 'Connected · منسلک ہے';
      $('connPill').className = 'pill ok';
      intent = me.intent || null;
      renderIntent();
    }).catch(function(){
      $('connPill').textContent = 'Not connected · منسلک نہیں';
      $('connPill').className = 'pill bad';
    });
  }
}, 8000);
</script></body></html>`;
}

module.exports = { phoneUploadPageHtml };
