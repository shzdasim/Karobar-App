// Encryption backup/restore stress (Malik 2026-12-14): multiple encrypted
// backups with markers, restore newest->oldest, license/session survive,
// wrong secrets, tamper, plain old, scheduled, upload, change/disable, large DB.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PORT = 3482;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `enc-stress-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratch, 'storage');
process.env.KAROBAR_UPLOAD_DIR = path.join(scratch, 'storage', 'uploads');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratch, 'karobar.sqlite');
process.env.PORT = String(PORT);
process.env.no_proxy = '127.0.0.1,localhost'; process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
const backupService = require('../src/services/backupService.js');
const { pool } = require('../src/db.js');
const PW = 'stress password one'; const PW2 = 'stress password two';
let server, agent, bearer, recovery, plainId; const backups = [];
async function api(p, { method='GET', body=null }={}) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method,
    headers:{ Authorization:`Bearer ${bearer}`, ...(body?{'Content-Type':'application/json'}:{}) },
    body: body?JSON.stringify(body):undefined });
  const text = await r.text(); let json={}; try{json=JSON.parse(text)}catch{}
  return { status:r.status, json };
}
async function markers() {
  const [rows] = await pool.query("SELECT name FROM categories WHERE name LIKE 'ENCSTRESS-%' ORDER BY name");
  return rows.map(r=>r.name);
}
before(async () => {
  const env={...process.env};
  execFileSync('node',['server/src/migrate.js'],{cwd:REPO_ROOT,env,stdio:'pipe'});
  execFileSync('node',['server/src/seed.js'],{cwd:REPO_ROOT,env,stdio:'pipe'});
  const mod = await import('../src/index.js'); server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for(let i=0;i<100;i++){ try{ if((await fetch(`http://127.0.0.1:${PORT}/api/system/version`)).ok) break;}catch{} await new Promise(r=>setTimeout(r,200)); }
  const r = await fetch(`http://127.0.0.1:${PORT}/api/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:'password'})});
  bearer=(await r.json()).token; assert.ok(bearer);
});
after(async () => {
  backupService.stopBackupScheduler();
  try{agent?.stopSupervisor()}catch{}
  try{const {stopBookerWatcher}=await import('../src/services/bookerWatcher.js');stopBookerWatcher()}catch{}
  try{server?.closeAllConnections?.()}catch{}
  try{await new Promise(r=>server?.close(r))}catch{}
  await pool.end().catch(()=>{});
  // Large-DB test leaves ~130MB in tmpfs; without cleanup repeated
  // full-suite runs fill /tmp and restores fail 'disk is full'.
  try{fs.rmSync(scratch,{recursive:true,force:true})}catch{}
});
test('plain old backup, then enable encryption', async () => {
  const plain = await api('/api/backups',{method:'POST',body:{type:'database'}});
  assert.equal(plain.status,201); plainId=plain.json.backup.id; assert.equal(plain.json.backup.encrypted,false);
  const setup = await api('/api/backups/encryption/setup',{method:'POST',body:{password:PW,password_confirmation:PW}});
  recovery=setup.json.recovery_key; assert.ok(recovery);
  const confirm = await api('/api/backups/encryption/confirm',{method:'POST',body:{recovery_key:recovery}});
  assert.equal(confirm.json.status.enabled,true);
});
test('five encrypted backups with markers, alternating manual/scheduled', async () => {
  for(let i=1;i<=5;i++){
    await pool.query(`INSERT INTO categories (name) VALUES ('ENCSTRESS-${i}')`);
    let b;
    if(i%2===0){ const s=await backupService.runScheduledBackup(pool,{force:true}); b=s.backup; }
    else { const c=await api('/api/backups',{method:'POST',body:{type:'database'}}); assert.equal(c.status,201,JSON.stringify(c.json)); b=c.json.backup; }
    assert.equal(b.encrypted,true,`backup ${i}`); assert.match(b.filename,/\.enc$/);
    const t=await api(`/api/backups/${b.id}/test-restore`,{method:'POST',body:{}});
    assert.equal(t.json.result.ok,true,`restore-test ${i}`);
    backups.push(b);
  }
  // License inserted AFTER all backups must survive every restore.
  await pool.query("INSERT INTO licenses (license_key,payload,valid,status,expires_at) VALUES ('ENCSTRESS-LIC','{}',1,'active','2027-12-01')");
});
test('wrong password and wrong recovery rejected, data untouched', async () => {
  for(const secret of ['wrong password here','AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AA']){
    const r=await api(`/api/backups/${backups[4].id}/restore`,{method:'POST',body:{password:'password',encryption_secret:secret}});
    assert.equal(r.status,422,secret);
  }
  assert.deepEqual(await markers(),['ENCSTRESS-1','ENCSTRESS-2','ENCSTRESS-3','ENCSTRESS-4','ENCSTRESS-5']);
});
test('restore each newest to oldest: markers exact, license+session survive', async () => {
  for(let i=5;i>=1;i--){
    const secret = i%2===0 ? recovery : PW; // alternate password / recovery
    const r=await api(`/api/backups/${backups[i-1].id}/restore`,{method:'POST',body:{password:'password',encryption_secret:secret}});
    assert.equal(r.status,200,`restore ${i}: ${JSON.stringify(r.json)}`);
    const expected=Array.from({length:i},(_,k)=>`ENCSTRESS-${k+1}`);
    assert.deepEqual(await markers(),expected,`markers after restore ${i}`);
    const [lic]=await pool.query("SELECT license_key FROM licenses WHERE license_key='ENCSTRESS-LIC'");
    assert.equal(lic.length,1,`license survives restore ${i}`);
    const st=await api('/api/backups/encryption');
    assert.equal(st.status,200,'session survives'); assert.equal(st.json.encryption.enabled,true);
  }
});
test('tampered header and ciphertext rejected', async () => {
  const c=await api('/api/backups',{method:'POST',body:{type:'database'}});
  const fp=backupService.resolveBackupPath(c.json.backup.path);
  const orig=fs.readFileSync(fp);
  for(const pos of [30, orig.length-5]){
    const buf=Buffer.from(orig); buf[pos]^=0xff; fs.writeFileSync(fp,buf);
    const r=await api(`/api/backups/${c.json.backup.id}/restore`,{method:'POST',body:{password:'password',encryption_secret:PW}});
    assert.equal(r.status,422,`tamper at ${pos}`);
    assert.deepEqual(await markers(),['ENCSTRESS-1']);
  }
  fs.writeFileSync(fp,orig);
});
test('plain old backup restores, encryption config preserved', async () => {
  const r=await api(`/api/backups/${plainId}/restore`,{method:'POST',body:{password:'password'}});
  assert.equal(r.status,200,JSON.stringify(r.json));
  assert.deepEqual(await markers(),[]);
  const st=await api('/api/backups/encryption'); assert.equal(st.json.encryption.enabled,true);
  const [lic]=await pool.query("SELECT license_key FROM licenses WHERE license_key='ENCSTRESS-LIC'");
  assert.equal(lic.length,1);
});
test('upload .enc restores; change password keeps old files open; disable keeps old open', async () => {
  await pool.query("INSERT INTO categories (name) VALUES ('ENCSTRESS-UP')");
  const c=await api('/api/backups',{method:'POST',body:{type:'database'}});
  const bytes=fs.readFileSync(backupService.resolveBackupPath(c.json.backup.path));
  const up=await api('/api/backups/upload',{method:'POST',body:{filename:'moved.sqlite.enc',content_base64:bytes.toString('base64')}});
  assert.equal(up.status,201,JSON.stringify(up.json));
  await pool.query("INSERT INTO categories (name) VALUES ('ENCSTRESS-AFTER')");
  const r=await api('/api/backups/upload/restore',{method:'POST',body:{file_id:up.json.backup.id,password:'password',encryption_secret:PW}});
  assert.equal(r.status,200,JSON.stringify(r.json));
  assert.deepEqual(await markers(),['ENCSTRESS-UP']);
  const change=await api('/api/backups/encryption/change-password',{method:'POST',body:{secret:PW,new_password:PW2}});
  assert.equal(change.status,200,JSON.stringify(change.json));
  // Old file opens with OLD password, not new.
  const oldOk=await api(`/api/backups/${backups[0].id}/test-restore`,{method:'POST',body:{encryption_secret:PW}});
  assert.equal(oldOk.json.result.ok,true,'old file + old password');
  const oldBad=await api(`/api/backups/${backups[0].id}/test-restore`,{method:'POST',body:{encryption_secret:PW2}});
  assert.equal(oldBad.status,422,'old file rejects new password');
  const c2=await api('/api/backups',{method:'POST',body:{type:'database'}});
  const newOk=await api(`/api/backups/${c2.json.backup.id}/test-restore`,{method:'POST',body:{encryption_secret:PW2}});
  assert.equal(newOk.json.result.ok,true,'new file + new password');
  const dis=await api('/api/backups/encryption/disable',{method:'POST',body:{password:'password'}});
  assert.equal(dis.json.encryption.enabled,false);
  const c3=await api('/api/backups',{method:'POST',body:{type:'database'}});
  assert.equal(c3.json.backup.encrypted,false,'plain after disable');
  const still=await api(`/api/backups/${backups[0].id}/test-restore`,{method:'POST',body:{encryption_secret:recovery}});
  assert.equal(still.json.result.ok,true,'old encrypted opens after disable');
});
test('large DB encrypted backup + restore exact', async () => {
  // Re-enable with PW2 for a large encrypted cycle.
  const setup=await api('/api/backups/encryption/setup',{method:'POST',body:{password:PW2,password_confirmation:PW2}});
  const rec2=setup.json.recovery_key;
  const confirm=await api('/api/backups/encryption/confirm',{method:'POST',body:{recovery_key:rec2}});
  assert.equal(confirm.json.status.enabled,true,JSON.stringify(confirm.json));
  await pool.query('CREATE TABLE IF NOT EXISTS enc_big (id INTEGER PRIMARY KEY, data BLOB)');
  await pool.query('DELETE FROM enc_big');
  const chunk=crypto.randomBytes(1024*1024);
  for(let i=0;i<40;i++) await pool.query('INSERT INTO enc_big (data) VALUES (?)',[chunk]);
  const [cnt]=await pool.query('SELECT COUNT(*) AS c, SUM(LENGTH(data)) AS s FROM enc_big');
  assert.equal(Number(cnt[0].c),40); assert.equal(Number(cnt[0].s),40*1024*1024);
  const t0=Date.now();
  const c=await api('/api/backups',{method:'POST',body:{type:'database'}});
  assert.equal(c.status,201,JSON.stringify(c.json)); assert.equal(c.json.backup.encrypted,true);
  const size=fs.statSync(backupService.resolveBackupPath(c.json.backup.path)).size;
  assert.ok(size>40*1024*1024,`enc size ${size}`);
  await pool.query('DELETE FROM enc_big');
  const r=await api(`/api/backups/${c.json.backup.id}/restore`,{method:'POST',body:{password:'password',encryption_secret:PW2}});
  assert.equal(r.status,200,JSON.stringify(r.json));
  const [cnt2]=await pool.query('SELECT COUNT(*) AS c, SUM(LENGTH(data)) AS s FROM enc_big');
  assert.equal(Number(cnt2[0].c),40); assert.equal(Number(cnt2[0].s),40*1024*1024);
  console.log(`large enc backup ${size} bytes, cycle ${Date.now()-t0}ms`);
});
