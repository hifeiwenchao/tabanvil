const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {State, defaults} = require('../build/node/state');
const {accessAddresses} = require('../build/node/addresses');
const {mountConnections} = require('../build/node/connections');
const express = require('express');
const {once} = require('node:events');

test('自动地址过滤和去重，保留回环和显式网关限制', () => {
  const lan = {family:'IPv4', internal:false, address:'10.0.0.5'};
  const interfaces = {eth:[lan], vpn:[lan,{...lan,address:'10.8.0.8'}], lo:[{...lan,internal:true}], v6:[{...lan,family:'IPv6'}]};
  const choices = accessAddresses(defaults, {docker0:[{...lan,address:'172.17.0.1'}],eth0:[lan]});
  assert.deepEqual(choices.slice(1).map(a => a.label), ['内网访问（eth0）','容器网桥（docker0）']);
  const urls = settings => accessAddresses(settings, interfaces).map(a => a.url);
  assert.deepEqual(urls(defaults), [defaults.origin, 'http://10.0.0.5:8765', 'http://10.8.0.8:8765']);
  assert.deepEqual(urls({...defaults,host:'127.0.0.1'}), [defaults.origin]);
  assert.deepEqual(urls({...defaults,origin:'https://gateway.example',autoOrigin:false}), ['https://gateway.example']);
});

test('本机 passwd 轮换密码和会话，保留项目与加密连接', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'tabanvil-passwd-'));
  const state = new State({config:path.join(dir,'config'), data:path.join(dir,'data')});
  const server = express();
  server.use(express.json());
  await state.init('123456',dir,defaults);
  const key = state.key();
  mountConnections(server,state.db,key);
  const listener = server.listen(0,'127.0.0.1');
  await once(listener,'listening');
  t.after(async () => {
    await new Promise(resolve => listener.close(resolve));
    state.db.close();
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const response = await fetch('http://127.0.0.1:'+listener.address().port+'/api/connections',{
    method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'保存的连接',kind:'redis',host:'localhost',port:6379,password:'test-secret'})
  });
  assert.equal(response.status,201);
  const saved = () => state.db.prepare('SELECT * FROM connections').all();
  const profiles = saved();
  assert.ok(profiles[0].secret && profiles[0].secret !== 'test-secret');
  const session = await state.login('123456');
  const reset = input => spawnSync(process.execPath,[require.resolve('../build/node/cli'),'passwd','--password-stdin'],{
    env:{...process.env,TABANVIL_CONFIG_DIR:state.paths.config,TABANVIL_DATA_DIR:state.paths.data},input,encoding:'utf8'
  });
  assert.equal(reset('12345\n').status,1);
  assert.ok(state.valid(session));
  const pending = state.login('123456');
  const result = reset('000000\r\n');
  assert.equal(result.status,0,result.stderr);
  assert.equal(await pending,undefined);
  assert.equal(state.valid(session),false);
  assert.equal(await state.login('123456'),undefined);
  assert.ok(await state.login('000000'));
  assert.deepEqual(state.key(),key);
  assert.deepEqual(saved(),profiles);
  assert.equal(state.db.prepare('SELECT path FROM workspaces').get().path,fs.realpathSync(dir));
});
