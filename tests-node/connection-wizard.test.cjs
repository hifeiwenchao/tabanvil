const assert = require('node:assert/strict');
const { test } = require('node:test');
const Module = require('node:module');
const api = require('../extension/out/api.js');

function wizard(t, { choices, inputs, rejectFirst }) {
  const requests = [];
  const titles = [];
  const window = {
    async showQuickPick(items, options) {
      titles.push(options.title);
      const label = choices.shift();
      if (label === undefined) return undefined;
      const item = items.find(item => item.label === label);
      assert.ok(item, 'Missing choice ' + label);
      return item;
    },
    async showInputBox(options) {
      const [prompt, answer] = inputs.shift();
      assert.equal(options.prompt, prompt);
      return answer;
    },
    showInformationMessage() {},
  };
  const original = Module._load;
  const stub = t.mock.method(Module, '_load', function(name, ...args) {
    return name === 'vscode' ? {window} : original.call(this, name, ...args);
  });
  const file = require.resolve('../extension/out/connections.js');
  delete require.cache[file];
  const {editConnection} = require(file);
  stub.mock.restore();
  t.mock.method(api, 'api', async (path, method, body) => {
    requests.push({path, method, body: JSON.parse(JSON.stringify(body))});
    if (rejectFirst && requests.length === 1) throw new Error('认证失败');
  });
  return {editConnection, requests, titles};
}

test('新连接测试失败后只修改端口并保留密码和其他草稿字段', async t => {
  const {editConnection, requests, titles} = wizard(t, {
    choices: ['MySQL', '测试', '普通连接', '测试连接', '端口', '测试连接', '保存连接'],
    inputs: [['连接名称','sample'], ['主机地址','localhost'], ['端口','3310'], ['用户名（可留空）','me'],
      ['密码（可留空）','test-password'], ['默认数据库（可留空）','app'], ['端口','3306']],
    rejectFirst: true,
  });
  assert.equal(await editConnection(), true);
  assert.ok(titles.some(title => title.includes('认证失败')));
  assert.deepEqual(requests.map(r => r.path), ['/api/connections/test','/api/connections/test','/api/connections']);
  assert.deepEqual(requests[1].body, {...requests[0].body, port: 3306});
  assert.deepEqual(requests[2].body, requests[1].body);
  assert.equal(requests[2].body.password, 'test-password');
});

test('编辑已有连接时测试复用已存密码，取消修改后没有保存操作', async t => {
  const {editConnection, requests} = wizard(t, {
    choices: ['测试连接', '密码', '输入新密码', undefined], inputs: [['新密码', 'temporary-only']], rejectFirst: true,
  });
  assert.equal(await editConnection({id: 4, name: 'Cache', kind: 'redis', host: 'localhost', port: 6379,
    database: '1', username: '', environment: 'unspecified', tls: false, has_password: true}), false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.id, 4);
  assert.equal(Object.hasOwn(requests[0].body, 'password'), false);
});
