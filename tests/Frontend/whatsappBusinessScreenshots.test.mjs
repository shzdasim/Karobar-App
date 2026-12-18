import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
const r=(p)=>fs.readFileSync(new URL(`../../${p}`,import.meta.url),'utf8');
test('Malik screenshots: five floating tabs and grouped Business screens',()=>{
 const ios=r('resources/js/components/WhatsAppIos.jsx'), page=r('resources/js/pages/WhatsApp.jsx'), popup=r('resources/js/components/WhatsAppPopup.jsx');
 const order=['updates','calls','tools','chats','settings'].map(id=>ios.indexOf(`id: "${id}"`));
 assert.ok(order.every((v,i)=>v>=0&&(i===0||v>order[i-1])));
 assert.match(ios,/rounded-full.*backdrop-blur|backdrop-blur.*rounded-full/s); assert.match(ios,/#E5E5EA/);
 assert.match(page,/WA_TABS/); assert.match(popup,/WA_TABS/);
 for(const label of ['Last 7 days performance','Conversations started','Catalog views','Status views','Grow your business','Catalog','Business broadcasts','Quick replies','Short link']) assert.ok(r('resources/js/components/WhatsAppToolsTab.jsx').includes(label),label);
 for(const label of ['Updates','My status','Recent updates','Recent','Favorites']) assert.ok(r('resources/js/components/WhatsAppCallsStatus.jsx').includes(label),label);
 for(const label of ['All','Unread','Favorites','Groups']) assert.ok(r('resources/js/components/WhatsAppInbox.jsx').includes(label),label);
 for(const label of ['Business tools','Live location','Starred messages','Communities','Linked devices','Account','Privacy','Appearance','Notifications','Storage and data','Help']) assert.ok(r('resources/js/components/WhatsAppSettingsTab.jsx').includes(label),label);
});
