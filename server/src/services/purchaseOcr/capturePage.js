'use strict';
// Self-contained phone page for QR capture. No external assets (shop
// LAN may have no internet), big plain English labels, native
// camera via <input capture="environment">. Served over HTTPS from
// the shop computer (iPhone Safari refuses plain HTTP LAN pages).
// kind 'invoice' (default, multi-page OCR) or 'document' (single
// customer licence/NTN document, stored on Send — no OCR). Same
// page, same native camera; only wording, endpoint base and the
// finish behaviour differ.
function capturePageHtml({ code, kind = 'invoice', label = '' }) {
  const doc = kind === 'document';
  const base = doc ? '/api/document-capture/' : '/api/purchase-ocr/capture/';
  const safeLabel = String(label || 'Document').replace(/[<>&"]/g, '');
  const title = doc ? `Send ${safeLabel} Photo` : 'Send Invoice Photo';
  const sub = doc
    ? `Send the ${safeLabel.toLowerCase()} photo to the shop computer. It will be saved on the customer record.`
    : 'Send the supplier invoice photo to the shop computer.';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Karobar</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;padding:20px;background:#f0fdfa;color:#134e4a}
h1{font-size:22px;margin:0 0 4px}.sub{color:#3f6212;margin:0 0 16px}
.code{font-size:34px;font-weight:800;letter-spacing:6px;background:#fff;border:2px dashed #0d9488;border-radius:14px;padding:10px;text-align:center}
button{display:block;width:100%;padding:18px;margin:12px 0;font-size:19px;font-weight:700;border:0;border-radius:14px;background:#0d9488;color:#fff}
button.secondary{background:#fff;color:#0f766e;border:2px solid #0d9488}
button:disabled{opacity:.45}
#status{background:#fff;border-radius:12px;padding:12px;font-size:16px;min-height:24px}
#thumbs{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
#thumbs img{width:72px;height:72px;object-fit:cover;border-radius:10px;border:2px solid #99f6e4}
input[type=file]{display:none}
</style></head><body>
<h1>${title}</h1>
<p class="sub">${sub}</p>
<p>Check this code on the computer:</p>
<div class="code" id="code">${code}</div>
<p id="status">Waiting for approval on the computer…</p>
<div id="thumbs"></div>
<button id="cameraBtn" disabled>Take Photo</button>
<button id="galleryBtn" class="secondary" disabled>Choose from Gallery or PDF</button>
<button id="sendBtn" disabled>${doc ? 'Send Document' : 'Send'}</button>
<input id="camera" type="file" accept="image/*" capture="environment">
<input id="gallery" type="file" accept="image/*,.pdf,application/pdf"${doc ? '' : ' multiple'}>
<p style="margin-top:20px;font-size:14px"><a href="/api/purchase-ocr/capture-setup" target="_blank" rel="noopener" style="color:#0f766e">Remove the security warning next time (one-time setup)</a></p>
<script>
var token = location.pathname.split('/').pop();
var BASE = '${base}';
var DOC = ${doc ? 'true' : 'false'};
var pages = 0, approved = false;
var statusEl = document.getElementById('status');
function setStatus(t){ statusEl.textContent = t; }
function poll(){
  fetch(BASE + token + '/status', {credentials:'same-origin'})
    .then(readJson)
    .then(function(d){
      if (d.approved && !approved) {
        approved = true;
        document.getElementById('cameraBtn').disabled = false;
        document.getElementById('galleryBtn').disabled = false;
        setStatus(DOC ? 'Approved. Take a clear photo of the document now.' : 'Approved. Take a photo of the invoice now.');
      }
      if (!approved) setTimeout(poll, 1500);
    })
    .catch(function(){ setStatus('Cannot reach the computer. Please check that both devices are on the same Wi-Fi network.'); setTimeout(poll, 3000); });
}
poll();
document.getElementById('cameraBtn').onclick = function(){ document.getElementById('camera').click(); };
document.getElementById('galleryBtn').onclick = function(){ document.getElementById('gallery').click(); };
function readJson(r){
  return r.text().then(function(t){
    var d = null;
    try { d = JSON.parse(t); } catch (e) { /* Safari hides this as a pattern error */ }
    if (!r.ok) throw new Error((d && d.message) || 'The computer could not receive the photo. Please try again.');
    if (!d) throw new Error('The computer sent an unclear reply. Please try again.');
    return d;
  });
}
// iPhone photos are often HEIC and can be very large. Safari can
// decode them, so convert to a right-sized JPEG on the phone first.
// Orientation MUST be applied during conversion: drawing the raw
// sensor pixels to canvas strips EXIF orientation and sends a
// sideways invoice the computer cannot read (2026-12-24). Ask the
// browser for an orientation-corrected bitmap; if that fails, send
// a JPEG/PNG original unchanged (the server applies EXIF itself).
// PDFs and anything the browser cannot decode go as-is; the server
// still checks the real file type, and auto-rotates as a backstop.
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
        canvas.toBlob(function(blob){
          resolve(blob && blob.size ? blob : file);
        }, 'image/jpeg', 0.9);
      } catch (e) { resolve(file); }
    });
  }
  if (window.createImageBitmap) {
    return createImageBitmap(file, {imageOrientation:'from-image'})
      .then(function(bitmap){ return draw(bitmap, bitmap.width, bitmap.height); })
      .catch(function(){ return file; });
  }
  var url = URL.createObjectURL(file);
  return new Promise(function(resolve){
    var img = new Image();
    img.onload = function(){
      URL.revokeObjectURL(url);
      draw(img, img.naturalWidth, img.naturalHeight).then(resolve);
    };
    img.onerror = function(){ URL.revokeObjectURL(url); resolve(file); };
    img.src = url;
  });
}
function upload(file){
  setStatus('Sending photo…');
  return prepare(file).then(function(body){
    var name = (file.name || (DOC ? 'document-photo' : 'invoice-photo')).replace(/\.(heic|heif)$/i, '.jpg');
    if (DOC && body && body.type === 'image/jpeg') name = name.replace(/\.[^.]+$/, '') + '.jpg';
    if (DOC && body && body.type === 'image/png') name = name.replace(/\.[^.]+$/, '') + '.png';
    return fetch(BASE + token + '/upload?name=' + encodeURIComponent(name), {
      method:'POST', credentials:'same-origin',
      headers:{'Content-Type':'application/octet-stream'}, body:body
    }).then(readJson);
  })
  .then(function(d){
    pages = d.pages_received;
    if (file.type && file.type.indexOf('image/') === 0) {
      var img = document.createElement('img'); img.src = URL.createObjectURL(file);
      document.getElementById('thumbs').appendChild(img);
    }
    document.getElementById('sendBtn').disabled = pages === 0;
    setStatus(DOC ? 'Photo received. Press Send Document, or take the photo again to replace it.'
      : 'Page ' + pages + ' received. Add more pages, or press Send.');
  }).catch(function(e){ setStatus(e.message + ' Please try again.'); });
}
function onPick(input){
  var files = Array.prototype.slice.call(input.files || []);
  input.value = '';
  files.reduce(function(p, f){ return p.then(function(){ return upload(f); }); }, Promise.resolve());
}
document.getElementById('camera').onchange = function(){ onPick(this); };
document.getElementById('gallery').onchange = function(){ onPick(this); };
function pollResult(){
  fetch(BASE + token + '/status', {credentials:'same-origin'})
    .then(readJson)
    .then(function(d){
      if (d.status === 'done') { setStatus('Done. Please check the invoice on the computer.'); return; }
      if (d.status === 'error') { setStatus(d.error || 'The invoice could not be read. Please show a new QR code and try again.'); return; }
      var p = d.progress;
      setStatus(p && p.pages > 1
        ? p.stage + ' — page ' + p.page + ' of ' + p.pages + '. Please wait…'
        : 'The computer is reading the invoice. Please wait…');
      setTimeout(pollResult, 2000);
    })
    .catch(function(){ setTimeout(pollResult, 3000); });
}
document.getElementById('sendBtn').onclick = function(){
  this.disabled = true;
  setStatus(DOC ? 'Sending document…' : 'The computer is reading the invoice…');
  fetch(BASE + token + '/finish', {method:'POST', credentials:'same-origin'})
    .then(function(r){ return r.json().then(function(d){ if(!r.ok) throw new Error(d.message || 'Failed'); return d; }); })
    .then(function(){
      if (DOC) {
        // Document finish is synchronous and the QR is one-time:
        // no result poll (the token is already dead).
        document.getElementById('cameraBtn').disabled = true;
        document.getElementById('galleryBtn').disabled = true;
        setStatus('Done. The document is saved on the customer record. You can close this page.');
        return;
      }
      pollResult();
    })
    .catch(function(e){ setStatus(e.message); document.getElementById('sendBtn').disabled = false; });
};
</script></body></html>`;
}

function captureErrorHtml(message) {
  const safe = String(message || '').replace(/[<>&"]/g, '');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Karobar</title><style>body{font-family:system-ui,sans-serif;padding:24px;background:#fef2f2;color:#7f1d1d}
h1{font-size:20px}</style></head><body><h1>${safe}</h1>
<p>Please show a new QR code on the computer.</p></body></html>`;
}

// One-time phone setup: install this shop computer's capture CA so
// Safari/Chrome stop showing "This Connection Is Not Private" for
// the QR page. Optional — tapping through the warning also works.
// Only do this on a phone that belongs to the shop, from the QR
// shown on the shop computer itself.
function captureSetupHtml({ caName = 'Karobar Capture CA', caFingerprint = '' } = {}) {
  const safeName = String(caName).replace(/[<>&"]/g, '');
  const safeFp = String(caFingerprint).replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Phone Setup — Karobar</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;padding:20px;background:#f0fdfa;color:#134e4a;line-height:1.5}
h1{font-size:22px;margin:0 0 4px}h2{font-size:18px;margin:22px 0 6px}
.sub{color:#3f6212;margin:0 0 8px}
a.btn{display:block;text-align:center;padding:18px;margin:14px 0;font-size:19px;font-weight:700;border-radius:14px;background:#0d9488;color:#fff;text-decoration:none}
ol{padding-left:22px}li{margin:8px 0;font-size:16px}
.fp{font-size:12px;word-break:break-all;background:#fff;border-radius:10px;padding:10px}
</style></head><body>
<h1>Phone Setup (One Time)</h1>
<p class="sub">After this setup, the invoice QR code will open on this phone without a security warning.</p>
<p>Only do this setup from the QR code shown on your own shop computer, and only on a phone that belongs to the shop.</p>
<a class="btn" href="/api/purchase-ocr/capture-ca.mobileconfig">Download Setup File</a>
<h2>iPhone</h2>
<ol>
<li>Tap <b>Download Setup File</b> above, then tap <b>Allow</b>.</li>
<li>Open <b>Settings</b>. Tap <b>Profile Downloaded</b> near the top, then <b>Install</b>. Enter your phone passcode if asked, then tap <b>Install</b> again and <b>Done</b>.</li>
<li>Open <b>Settings &rarr; General &rarr; About &rarr; Certificate Trust Settings</b>.</li>
<li>Turn on <b>${safeName}</b>, then tap <b>Continue</b>.</li>
<li>Scan the invoice QR code again. It should open with no warning.</li>
</ol>
<h2>Android</h2>
<ol>
<li>Tap <b>Download Setup File</b> above. If the phone cannot open it, download the <a href="/api/purchase-ocr/capture-ca.crt">certificate file</a> instead.</li>
<li>Open <b>Settings &rarr; Security &rarr; Encryption &amp; credentials &rarr; Install a certificate &rarr; CA certificate</b> and choose the downloaded file. Menu names can differ by phone brand.</li>
<li>Scan the invoice QR code again. It should open with no warning.</li>
</ol>
<p>You can remove this setup at any time: iPhone <b>Settings &rarr; General &rarr; VPN &amp; Device Management</b>, remove the ${safeName} profile.</p>
<p class="fp">Shop computer certificate fingerprint:<br>${safeFp}</p>
</body></html>`;
}

function documentCapturePageHtml({ code, label }) {
  return capturePageHtml({ code, kind: 'document', label });
}

module.exports = { capturePageHtml, documentCapturePageHtml, captureErrorHtml, captureSetupHtml };
