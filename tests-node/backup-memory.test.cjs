const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createCipheriv,createDecipheriv,randomBytes} = require('node:crypto');
const {State,defaults} = require('../build/node/state');
const {createBackup,restoreBackup,verifyBackup} = require('../build/node/backup');
const {linuxMemoryReport} = require('../build/node/memory');

test('Linux 资源诊断报告真实可用内存、swap、服务占用及未知值', () => {
  const info = 'MemAvailable:    400000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n';
  const report = linuxMemoryReport(info,'10485760').join('\n');
  for (const match of [/390 MiB/,/0 MiB \/ 0 MiB/,/10 MiB/,/卡顿/]) assert.match(report,match);
  assert.doesNotMatch(linuxMemoryReport('','18446744073709551615').join('\n'),/卡顿|NaN/);
});

test('备份恢复保留工作区、登录、加密连接和编辑器数据，拒绝损坏或覆盖', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'tabanvil-backup-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const paths = {config:path.join(tmp,'config'),data:path.join(tmp,'data')};
  const target = {config:path.join(tmp,'restored-config'),data:path.join(tmp,'restored-data')};
  const folder = path.join(tmp,'backup');
  const source = new State(paths);
  const iv = randomBytes(12);
  let session;
  try {
    await source.init('111111',tmp,defaults);
    session = await source.login('111111');
    const enc = createCipheriv('aes-256-gcm',source.key(),iv);
    const encrypted = Buffer.concat([enc.update('saved-password'),enc.final()]);
    source.db.exec('CREATE TABLE connections(secret TEXT NOT NULL)');
    source.db.prepare('INSERT INTO connections VALUES (?)').run(Buffer.concat([iv,enc.getAuthTag(),encrypted]).toString('base64'));
    fs.mkdirSync(path.join(paths.data,'editor'));
    fs.writeFileSync(path.join(paths.data,'editor','setting'),'内容');
    await createBackup(folder,paths);
    assert.ok(source.valid(session));
  } finally { source.db.close(); }
  await verifyBackup(folder);
  await restoreBackup(folder,target);
  const restored = new State(target);
  try {
    assert.ok(await restored.login('111111'));
    assert.equal(restored.valid(session),false);
    assert.equal(restored.db.prepare('SELECT path FROM workspaces').get().path,fs.realpathSync(tmp));
    const secret = Buffer.from(restored.db.prepare('SELECT secret FROM connections').get().secret,'base64');
    const dec = createDecipheriv('aes-256-gcm',restored.key(),secret.subarray(0,12));
    dec.setAuthTag(secret.subarray(12,28));
    assert.equal(Buffer.concat([dec.update(secret.subarray(28)),dec.final()]).toString(),'saved-password');
    assert.equal(fs.readFileSync(path.join(target.data,'editor','setting'),'utf8'),'内容');
  } finally { restored.db.close(); }
  await assert.rejects(restoreBackup(folder,target),/空目录/);
  await assert.rejects(createBackup(path.join(paths.config,'backup'),paths),/独立/);
  fs.appendFileSync(path.join(folder,'config','connections.key'),'x');
  await assert.rejects(verifyBackup(folder),/校验失败/);
});
