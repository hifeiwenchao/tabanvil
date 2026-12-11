const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {randomBytes} = require('node:crypto');
const {probeService, serviceProof} = require('../build/node/service-health');

test('本机登录探测验证后台实例，用网关 Host 探测实际监听端口', async t => {
  const key = randomBytes(32);
  let managed = false;
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.host, 'work.internal');
    assert.equal(req.url, '/tabanvil/login');
    if (managed) res.setHeader('X-Tabanvil-Proof', serviceProof(key, req.headers['x-tabanvil-challenge']));
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const settings = {origin:'https://work.internal', host:'0.0.0.0', port:server.address().port};
  assert.match(await probeService(settings, key), /端口已响应/);
  managed = true;
  assert.equal(await probeService(settings, key), undefined);
  assert.match(await probeService(settings, randomBytes(32)), /端口已响应/);
});
