const {test} = require('node:test');
const assert = require('node:assert/strict');
const {browserOrigin} = require('../build/node/backend');

test('自动访问采用本次请求的主机与端口，并接受 IPv4、主机名和 IPv6', () => {
  const base = new URL('http://localhost:8765');
  for (const host of ['192.0.2.11:8765','localhost:8765','work.example:8080','[::1]:8765']) {
    assert.equal(browserOrigin(host,base,true),'http://' + host);
  }
  assert.equal(browserOrigin('Work.Example:80',base,true),'http://work.example');
  for (const host of [undefined,'','work.example/path','user@work.example','work.example:65536','[bad]',' example','work\\example']) {
    assert.equal(browserOrigin(host,base,true),undefined);
  }
});

test('固定 HTTPS 网关仅接受配置的主机和有效端口', () => {
  const base = new URL('https://work.example');
  assert.equal(browserOrigin('work.example:443',base,false),base.origin);
  assert.equal(browserOrigin('localhost:8765',base,false),undefined);
  assert.equal(browserOrigin('work.example:8443',base,false),undefined);
});
