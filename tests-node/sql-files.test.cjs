const {test} = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

test('项目 SQL 可以选择目标，重新打开或重启后保留绑定，变更目标会阻止执行', async t => {
  const state = new Map();
  const memento = {
    get: key => state.get(key),
    update: async (key, value) => value ? state.set(key, structuredClone(value)) : state.delete(key),
  };
  const disposable = {dispose() {}};
  let onClose;
  let picks = 0;
  let cancel = false;
  const status = {show() {}, hide() {}, ...disposable};
  const document = {
    uri: {toString: () => 'vscode-remote://server/项目/a.sql'}, languageId: 'sql',
    version: 1, getText: () => 'SELECT 10',
  };
  const editor = {document, selection: {isEmpty:true}};
  const vscode = {
    StatusBarAlignment: {Left:1}, ViewColumn: {Beside:2}, Uri: {from: x => x},
    workspace: {
      getWorkspaceFolder: () => ({}), onDidCloseTextDocument: fn => { onClose = fn; return disposable; },
      registerTextDocumentContentProvider: () => disposable, openTextDocument: async uri => ({uri}),
    },
    window: {
      activeTextEditor: editor, createStatusBarItem: () => status,
      onDidChangeActiveTextEditor: () => disposable, showTextDocument: async () => {},
      showQuickPick: async items => { picks++; return cancel ? undefined : items[0]; },
    },
  };

  const load = Module._load;
  const mock = t.mock.method(Module, '_load', function(request, ...args) {
    return request === 'vscode' ? vscode : load.call(this, request, ...args);
  });
  const {Queries} = require('../extension/out/queries.js');
  mock.mock.restore();
  let connection = {
    kind: 'mysql', id: 2, name: 'dev', host: 'mysql.local', port: 3306, database: 'stock',
    username:'devuser', environment:'development', tls:false,
  };
  const requests = [];
  t.mock.method(require('../extension/out/api.js'), 'api', async (path, method, body) => {
    if (path === '/api/connections') return connection ? [structuredClone(connection)] : [];
    if (path.endsWith('/mysql/databases')) return {items:['stock']};
    assert.equal(path, '/api/connections/2/mysql/query');
    assert.equal(method, 'POST');
    requests.push(body);
    return {columns:['value'], rows:[[10]], affected:null, truncated:false};
  });

  let queries = new Queries(memento);
  assert.match(status.text, /选择连接/);
  cancel = true;
  await queries.execute();
  assert.equal(state.size, 0);
  assert.equal(requests.length, 0);
  cancel = false;
  await queries.execute();
  assert.deepEqual(requests, [{sql:'SELECT 10',database:'stock'}]);
  assert.match(status.text, /开发 · mysql.local:3306 · stock/);
  onClose(document);
  queries.dispose();

  queries = new Queries(memento);
  assert.match(status.text, /mysql.local/);
  await queries.execute();
  assert.equal(picks, 3);
  connection.host = 'report.local';
  await assert.rejects(queries.execute(), /目标已更改/);
  assert.equal(requests.length, 2);
  assert.match(status.text, /report.local/);
  await queries.execute();
  assert.equal(requests.length, 3);
  connection = undefined;
  await assert.rejects(queries.execute(), /原连接已删除/);
  assert.equal(state.size, 0);
  assert.equal(requests.length, 3);
  queries.dispose();
});
