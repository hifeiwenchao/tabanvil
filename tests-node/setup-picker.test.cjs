const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtemp, mkdir, realpath, rm, writeFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {createServer} = require('node:net');
const {once} = require('node:events');
const {firstRun} = require('../build/node/setup');

test('first-run picker lists development machine directories, warns about installation roots, and protects setup', async t => {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'tabanvil-picker-')));
  t.after(() => rm(temporary, {recursive: true, force: true}));
  const project = join(temporary, '项目 & QA');
  await mkdir(project);
  await writeFile(join(temporary, 'source.txt'), 'file');
  const root = await realpath(process.cwd());
  const calls = [];
  const state = {async init(password, folder) { calls.push({password, folder}); }};
  const originalNoBrowser = process.env.TABANVIL_NO_BROWSER;
  process.env.TABANVIL_NO_BROWSER = '1';
  t.after(() => {
    if (originalNoBrowser === undefined) delete process.env.TABANVIL_NO_BROWSER;
    else process.env.TABANVIL_NO_BROWSER = originalNoBrowser;
  });
  const started = Promise.withResolvers();
  const log = t.mock.method(console, 'log', line => started.resolve(new URL(line.slice(line.indexOf('http:')))));
  const reserved = createServer().listen(0,'127.0.0.1');
  await once(reserved,'listening');
  const port = String(reserved.address().port);
  const launches = [];
  const done = firstRun(state, {host:'127.0.0.1', port}, async (settings, background) => {
    launches.push({settings,background});
  }, root);
  const url = await started.promise;
  log.mock.restore();
  const post = (folder, origin = url.origin) => fetch(url, {
    method: 'POST', headers: {Origin: origin}, body: new URLSearchParams({folder, password: '123456', port})
  });
  try {
    const response = await fetch(url);
    const page = await response.text();
    assert.match(page, /当前从 tabanvil 安装目录启动/);
    assert.ok(page.includes('value="' + port + '"'));
    assert.ok(page.includes('监听地址：127.0.0.1'));
    assert.match(page, /name="folder" required value=""/);
    assert.equal(response.headers.get('referrer-policy'), 'strict-origin');
    const nonce = page.match(/<script nonce="([^"]+)"/)[1];
    assert.ok(response.headers.get('content-security-policy').includes("script-src 'nonce-" + nonce + "'"));
    const browse = async (key, path) => {
      const target = new URL(url);
      target.searchParams.set(key, path);
      return fetch(target);
    };
    const listing = await (await browse('browse', temporary)).json();
    assert.equal(listing.folder, temporary);
    assert.deepEqual(listing.children, [{name: '项目 & QA', path: project}]);
    assert.equal(listing.installation, false);
    assert.equal((await (await browse('resolve', root)).json()).installation, true);
    assert.equal((await browse('browse', join(temporary, 'missing'))).status, 400);
    assert.equal((await fetch(new URL('/setup/wrong?browse=/', url))).status, 403);
    assert.equal((await post(project, 'http://other.invalid')).status, 403);
    const warning = await post(root);
    assert.equal(warning.status, 400);
    assert.match(await warning.text(), /所选目录位于 tabanvil 安装目录中/);
    const occupied = await post(project);
    assert.equal(occupied.status,400);
    assert.match(await occupied.text(), /端口.*已被占用/);
    assert.deepEqual(calls, []);
  } finally {
    await new Promise(resolve => reserved.close(resolve));
    const response = await post(project);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /本机访问/);
    assert.equal(await done, false);
  }
  assert.deepEqual(calls, [{password: '123456', folder: project}]);
  assert.equal(launches[0].settings.host,'127.0.0.1');
  assert.equal(launches[0].settings.port,Number(port));
});

test('后台启动出错可更换并保存监听端口，保留项目、密码和固定网关', async t => {
  const {State} = require('../build/node/state');
  const path = await realpath(await mkdtemp(join(tmpdir(), 'tabanvil-setup-retry-')));
  const state = new State({config:join(path,'config'),data:join(path,'data')});
  t.after(async () => { state.db.close(); await rm(path,{force:true,recursive:true}); });
  t.mock.method(require('node:child_process'),'spawn', () => ({on(){},unref(){}}));
  const ports = [];
  const listeners = [];
  for(let i=0; i<2; i++) {
    const listener=createServer().listen(0,'127.0.0.1');
    await once(listener,'listening');
    ports.push(String(listener.address().port));
    listeners.push(listener);
  }
  await Promise.all(listeners.map(listener=>new Promise(resolve=>listener.close(resolve))));
  const urlReady = Promise.withResolvers();
  const log = t.mock.method(console,'log', line => urlReady.resolve(new URL(line.slice(line.indexOf('http:')))));
  const launches = [];
  const done = firstRun(state,{host:'127.0.0.1',port:ports[0],origin:'https://code.example'},async(settings,background)=>{
    launches.push({settings,background});
    if(launches.length === 1) throw new Error('测试启动失败');
  },await realpath(process.cwd()));
  const url=await urlReady.promise;
  log.mock.restore();
  const post = body=>fetch(url,{method:'POST',headers:{Origin:url.origin},body:new URLSearchParams(body)});
  const failed=await post({folder:path,password:'123456',port:ports[0],background:'yes'});
  assert.equal(failed.status,503);
  const errorPage=await failed.text();
  assert.match(errorPage,/测试启动失败/);
  assert.doesNotMatch(errorPage,/href="https:\/\/code.example"/);
  const key=state.key();
  const recovered=await post({port:ports[1]});
  assert.equal(recovered.status,200);
  assert.match(await recovered.text(),/href="https:\/\/code.example"/);
  assert.equal(await done,true);
  assert.ok(launches.every(call=>call.background && call.settings.host==='127.0.0.1'));
  assert.equal(state.settings().port,Number(ports[1]));
  assert.equal(state.settings().origin,'https://code.example');
  assert.deepEqual(state.key(),key);
  assert.ok(await state.login('123456'));
});
