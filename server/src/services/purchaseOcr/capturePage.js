'use strict';
// Self-contained phone page for QR capture. No external assets (shop
// LAN may have no internet), big plain English labels, native
// camera via <input capture="environment"> (works over plain HTTP;
// getUserMedia would need HTTPS the phone trusts).
function capturePageHtml({ code }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Send Invoice Photo — Karobar</title>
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
<h1>Send Invoice Photo</h1>
<p class="sub">Send the supplier invoice photo to the shop computer.</p>
<p>Check this code on the computer:</p>
<div class="code" id="code">${code}</div>
<p id="status">Waiting for approval on the computer…</p>
<div id="thumbs"></div>
<button id="cameraBtn" disabled>Take Photo</button>
<button id="galleryBtn" class="secondary" disabled>Choose from Gallery or PDF</button>
<button id="sendBtn" disabled>Send</button>
<input id="camera" type="file" accept="image/*" capture="environment">
<input id="gallery" type="file" accept="image/*,.pdf,application/pdf" multiple>
<script>
var token = location.pathname.split('/').pop();
var pages = 0, approved = false;
var statusEl = document.getElementById('status');
function setStatus(t){ statusEl.textContent = t; }
function poll(){
  fetch('/api/purchase-ocr/capture/' + token + '/status', {credentials:'same-origin'})
    .then(function(r){ return r.json(); })
    .then(function(d){
      if (d.approved && !approved) {
        approved = true;
        document.getElementById('cameraBtn').disabled = false;
        document.getElementById('galleryBtn').disabled = false;
        setStatus('Approved. Take a photo of the invoice now.');
      }
      if (!approved) setTimeout(poll, 1500);
    })
    .catch(function(){ setStatus('Cannot reach the computer. Please check that both devices are on the same Wi-Fi network.'); setTimeout(poll, 3000); });
}
poll();
document.getElementById('cameraBtn').onclick = function(){ document.getElementById('camera').click(); };
document.getElementById('galleryBtn').onclick = function(){ document.getElementById('gallery').click(); };
function upload(file){
  setStatus('Sending photo…');
  return fetch('/api/purchase-ocr/capture/' + token + '/upload?name=' + encodeURIComponent(file.name || 'invoice-photo.jpg'), {
    method:'POST', credentials:'same-origin',
    headers:{'Content-Type':'application/octet-stream'}, body:file
  }).then(function(r){ return r.json().then(function(d){ if(!r.ok) throw new Error(d.message || 'Upload failed'); return d; }); })
  .then(function(d){
    pages = d.pages_received;
    if (file.type && file.type.indexOf('image/') === 0) {
      var img = document.createElement('img'); img.src = URL.createObjectURL(file);
      document.getElementById('thumbs').appendChild(img);
    }
    document.getElementById('sendBtn').disabled = pages === 0;
    setStatus('Page ' + pages + ' received. Add more pages, or press Send.');
  }).catch(function(e){ setStatus(e.message + ' Please try again.'); });
}
function onPick(input){
  var files = Array.prototype.slice.call(input.files || []);
  input.value = '';
  files.reduce(function(p, f){ return p.then(function(){ return upload(f); }); }, Promise.resolve());
}
document.getElementById('camera').onchange = function(){ onPick(this); };
document.getElementById('gallery').onchange = function(){ onPick(this); };
document.getElementById('sendBtn').onclick = function(){
  this.disabled = true;
  setStatus('The computer is reading the invoice…');
  fetch('/api/purchase-ocr/capture/' + token + '/finish', {method:'POST', credentials:'same-origin'})
    .then(function(r){ return r.json().then(function(d){ if(!r.ok) throw new Error(d.message || 'Failed'); return d; }); })
    .then(function(){ setStatus('Done. Please check the invoice on the computer.'); })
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

module.exports = { capturePageHtml, captureErrorHtml };
