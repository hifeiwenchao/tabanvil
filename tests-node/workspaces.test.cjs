const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {State} = require('../build/node/state.js');
const {rememberWorkspace,recentWorkspace,listWorkspaces,cachedGitStatus} = require('../build/node/workspaces.js');

test('切换到未登记目录后可恢复，目录移动后回到上一个项目', async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tabanvil-project-')));
  let restarted;
  t.after(()=>{
    restarted?.db.close();
    fs.rmSync(root,{recursive:true,force:true});
  });
  const dirs={data:path.join(root,'data'),config:path.join(root,'config')};
  const a=path.join(root,'a'), b=path.join(root,'b');
  fs.mkdirSync(a); fs.mkdirSync(b);
  const state=new State(dirs);
  state.db.prepare('INSERT INTO workspaces(path) VALUES (?)').run(a);
  rememberWorkspace(state,b);
  rememberWorkspace(state,path.join(root,'missing'));
  state.db.close();

  restarted=new State(dirs);
  assert.equal(recentWorkspace(restarted),b);
  const pending=cachedGitStatus(b);
  assert.equal(cachedGitStatus(b),pending);
  const rows=listWorkspaces(restarted);
  assert.deepEqual(rows.map(row=>row.path),[b,a]);
  assert.equal(rows[0].last_opened_at>0,true);
  assert.deepEqual(await pending,{reason:'not_repository'});
  fs.rmdirSync(b);
  assert.equal(recentWorkspace(restarted),a);
  assert.deepEqual(await cachedGitStatus(path.join(root,'missing')),{reason:'missing'});
});
