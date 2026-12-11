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
  const source = 'SELECT 1;\n\nSELECT 10;\nSELECT 100;';
  class Selection {
    constructor(start, end) { this.start = start; this.end = this.active = end; this.isEmpty = start === end; }
    isEqual(other) { return this.start === other.start && this.end === other.end; }
  }
  const document = {
    uri: {toString: () => 'vscode-remote://server/项目/a.sql'}, languageId: 'sql',
    version: 1, getText: range => range ? source.slice(range.start, range.end) : source,
    offsetAt: pos => pos, positionAt: offset => offset,
  };
  const caret = source.indexOf('10');
  const editor = {document, selection: new Selection(caret, caret)};
  const vscode = {
    Selection,
    StatusBarAlignment: {Left:1}, ViewColumn: {Beside:2}, Uri: {from: x => x},
    workspace: {
      getWorkspaceFolder: () => ({}), onDidCloseTextDocument: fn => { onClose = fn; return disposable; },
      registerTextDocumentContentProvider: () => disposable, openTextDocument: async uri => ({uri}),
    },
    window: {
      activeTextEditor: editor, createStatusBarItem: () => status,
      onDidChangeActiveTextEditor: () => disposable, showTextDocument: async () => {},
      showQuickPick: async items => { picks++; return cancel ? undefined : items[0]; },
      showWarningMessage: async (_message, _options, action) => action,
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
  const opened = [], closed = [];
  t.mock.method(require('../extension/out/api.js'), 'api', async (path, method, body) => {
    if (path === '/api/connections') return connection ? [structuredClone(connection)] : [];
    if (path.endsWith('/mysql/databases')) return {items:['stock']};
    if (path.endsWith('/mysql/sessions')) { opened.push(body); return {id:String(opened.length)}; }
    if (method === 'DELETE') { closed.push(path); return; }
    assert.equal(path, '/api/connections/2/mysql/sessions/' + opened.length + '/query');
    assert.equal(method, 'POST');
    requests.push(body);
    return {columns:['value'], rows:[[10]], affected:null, truncated:false, transaction:false, autocommit:true, database:'stock'};
  });

  let queries = new Queries(memento);
  assert.match(status.text, /选择连接/);
  cancel = true;
  await queries.execute();
  assert.equal(state.size, 0);
  assert.equal(requests.length, 0);
  cancel = false;
  await queries.execute();
  assert.deepEqual(requests, [{sql:'SELECT 10;'}]);
  assert.deepEqual(opened, [{database:'stock'}]);
  assert.equal(document.getText(editor.selection), 'SELECT 10;');
  assert.match(status.text, /开发 · mysql.local:3306 · stock/);
  onClose(document);
  assert.equal(closed.length, 1);
  queries.dispose();

  queries = new Queries(memento);
  assert.match(status.text, /mysql.local/);
  editor.selection = new Selection(0, 8);
  await queries.execute();
  assert.equal(requests.at(-1).sql, 'SELECT 1');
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

test('光标识别 MySQL 的引号、注释和语句边界', () => {
  const {statementAt} = require('../extension/out/sql-statement.js');
  const selected = (text, cursor) => {
    const range = statementAt(text, cursor);
    return range && text.slice(range.start, range.end);
  };
  for (const statement of [
    "SELECT 'it''s;ok', 'a\\\';b';",
    'SELECT "a;""b", `table;``name`;',
    'SELECT /* a;b */ 1;',
    'SELECT 1 # a;b\r\n + 2;',
    'SELECT 1 -- a;b\n + 3;',
    'SELECT 5--1;',
    '/*!40101 SET @name=";"; */;',
  ]) {
    const text = '-- header;\r\n' + statement + '\nSELECT 8;';
    assert.equal(selected(text, text.indexOf(statement)), statement);
    assert.equal(selected(text, text.lastIndexOf('8')), 'SELECT 8;');
  }

  const text = 'SELECT 1;\n\n-- comment;\n/* header; */\nSELECT 2;SELECT 3';
  assert.equal(selected(text, text.indexOf(';')), 'SELECT 1;');
  assert.equal(selected(text, text.indexOf(';') + 1), 'SELECT 1;');
  assert.equal(selected(text, text.indexOf('\n\n') + 1), undefined);
  assert.equal(selected(text, text.indexOf('comment')), undefined);
  assert.equal(selected(text, text.indexOf('header')), undefined);
  assert.equal(selected(text, text.indexOf('SELECT 3')), 'SELECT 3');
  assert.equal(selected(text, text.length), 'SELECT 3');
  assert.equal(selected('; ;', 1), undefined);
  assert.equal(selected('SELECT 1;  SELECT 2;', 10), undefined);
  assert.equal(selected('SELECT 1 /* comment; */ + 5;', 16), undefined);
  const routine = 'DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; DELETE FROM t; END$$';
  assert.throws(() => selected(routine, routine.indexOf('DELETE')), /DELIMITER.*选中/);
});
