const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const {State} = require('../build/node/state.js');
const {defaults} = require('../build/node/state.js');
const {localTarget} = require('../build/node/pages.js');
const {settingsFrom} = require('../build/node/settings.js');
const {gitStatus} = require('../build/node/workspaces.js');

test('初次初始化、重启登录、会话撤销和密钥复用', async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'tabanvil-state-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const dirs={config:path.join(tmp,'config'),data:path.join(tmp,'data')};
  const first=new State(dirs);
  const password='123456';
  await assert.rejects(first.init('12345',tmp,defaults), /6 至 1024/);
  await first.init(password,tmp,defaults);
  const key=first.key();
  if (process.platform === 'win32') {
    const check = `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($path in @($env:TABANVIL_TEST_CONFIG, $env:TABANVIL_TEST_DATA)) {
  $acl = [System.IO.Directory]::GetAccessControl($path)
  if (-not $acl.AreAccessRulesProtected) { throw 'Directory still inherits access from its parent' }
}
foreach ($path in @($env:TABANVIL_TEST_KEY, $env:TABANVIL_TEST_DB)) {
  $acl = [System.IO.File]::GetAccessControl($path)
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid -or -not $rules[0].IsInherited) {
    throw 'Private file did not inherit the owner-only DACL'
  }
}`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(check, 'utf16le').toString('base64')], {
      env: { ...process.env, TABANVIL_TEST_CONFIG: dirs.config, TABANVIL_TEST_DATA: dirs.data,
        TABANVIL_TEST_KEY: path.join(dirs.config, 'connections.key'), TABANVIL_TEST_DB: path.join(dirs.data, 'workbench.sqlite') },
    });
  }
  await assert.rejects(first.init(password,tmp,defaults),/已初始化/);
  const token=await first.login(password);
  assert.equal(first.valid(token),true);
  first.db.close();
  const second=new State(dirs);
  try{
    assert.deepEqual(second.key(),key);
    assert.equal(await second.login('wrong'),undefined);
    assert.equal(second.valid(token),true);
    second.revoke(token);
    assert.equal(second.valid(token),false);
  }finally{second.db.close();}
});
test('内网地址和书签目标',()=>{
  assert.throws(()=>settingsFrom({origin:'http://192.0.2.7:8765'}),/allow-http/);
  assert.equal(settingsFrom({origin:'http://192.0.2.7:8765',allowHttp:true}).host,'192.0.2.7');
  const saved=settingsFrom({origin:'http://192.0.2.7:8765',allowHttp:true});
  assert.deepEqual(settingsFrom({origin:saved.origin},saved),saved);
  assert.throws(()=>settingsFrom({host:'0.0.0.0'},saved),/allow-http/);
  assert.equal(localTarget('/?folder=%2B&windowId=1','https://host'), '/?folder=%2B&windowId=1');
  for(const target of ['https://elsewhere','//elsewhere','/\\example','/tabanvil/login']) assert.equal(localTarget(target,'https://host'),'/');
});
test('工作目录 Git 分支与已有更改',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tabanvil-git-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  execFileSync('git',['init','-q','-b','work',dir]);
  fs.writeFileSync(path.join(dir,'文件 1'),'x');
  assert.deepEqual(await gitStatus(dir),{branch:'work',changed_files:1});
});
