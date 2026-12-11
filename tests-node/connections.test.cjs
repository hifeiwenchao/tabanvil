const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const express = require('express');
const { mountConnections } = require('../build/node/connections.js');

const fixtures = [];
async function start(path = ':memory:', key = randomBytes(32)) {
  const db = new DatabaseSync(path);
  const app = express();
  app.use(express.json());
  mountConnections(app, db, key);
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const close = async () => {
    if (!server.listening) return;
    await new Promise(resolve => server.close(resolve));
    db.close();
  };
  fixtures.push(close);
  const root = 'http://127.0.0.1:' + server.address().port + '/api/connections';
  return { db, close, request: async (path = '', method = 'GET', value) => {
    const res = await fetch(root + path, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
    });
    return { status: res.status, data: res.status === 204 ? null : await res.json() };
  } };
}
afterEach(async () => {
  for (const close of fixtures.splice(0)) await close();
});
const draft = { kind: 'mysql', host: '127.0.0.1', port: 3306, name: 'dev', password: 'local-example-only' };

test('connection CRUD keeps authenticated ciphertext private and permits explicit clearing', async () => {
  const { db, request } = await start();
  const saved = await request('', 'POST', draft);
  assert.equal(saved.status, 201);
  assert.equal(saved.data.has_password, true);
  assert.equal(saved.data.password, undefined);
  const { id } = saved.data;
  const ciphertext = db.prepare('SELECT secret FROM connections WHERE id=?').get(id).secret;
  assert.ok(ciphertext.length > 20);
  assert.ok(!ciphertext.includes(draft.password));
  const { password, ...updated } = draft;
  await request('/' + id, 'PUT', { ...updated, name: 'new' });
  assert.equal(db.prepare('SELECT secret FROM connections WHERE id=?').get(id).secret, ciphertext);
  assert.equal((await request()).data[0].name, 'new');
  assert.equal((await request('/' + id, 'PUT', { ...updated, password: '' })).data.has_password, false);
  assert.equal((await request('/' + id, 'DELETE')).status, 204);
  assert.equal((await request('/' + id, 'PUT', updated)).status, 404);
});
test('rejects invalid settings, kind mismatches and malformed binary-key tokens', async () => {
  const { request } = await start();
  assert.equal((await request('', 'POST', { ...draft, port: 0 })).status, 422);
  assert.equal((await request('', 'POST', { ...draft, kind: 'redis', database: '-1' })).status, 422);
  const { id } = (await request('', 'POST', { ...draft, kind: 'redis' })).data;
  assert.equal((await request('/' + id + '/mysql/databases')).status, 400);
  assert.equal((await request('/' + id + '/redis/value?db=0&token=***')).status, 422);
});
test('saved credentials survive restart and tampered ciphertext fails closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabanvil-connections-'));
  const path = join(dir, 'connections.sqlite3');
  const key = randomBytes(32);
  try {
    const first = await start(path, key);
    const { id } = (await first.request('', 'POST', draft)).data;
    const encrypted = first.db.prepare('SELECT secret FROM connections WHERE id=?').get(id).secret;
    await first.close();
    const second = await start(path, key);
    assert.equal((await second.request()).data[0].has_password, true);
    await second.close();
    const damaged = await start(path, key);
    try {
      const bytes = Buffer.from(encrypted, 'base64');
      bytes[bytes.length - 1] ^= 1;
      damaged.db.prepare('UPDATE connections SET secret=? WHERE id=?').run(bytes.toString('base64'), id);
      const result = await damaged.request('/' + id + '/test', 'POST');
      assert.equal(result.status, 500);
      assert.doesNotMatch(JSON.stringify(result), /local-example-only/);
    } finally { await damaged.close(); }
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

// Optional fixture endpoints must be disposable test services (never application data).
const mysqlPort = Number(process.env.TABANVIL_TEST_MYSQL_PORT);
test('MySQL connector queries a real database and preserves the account permissions', { skip: !mysqlPort }, async () => {
  const { request } = await start();
  // Populate MySQL 8's authentication cache on this loopback-only disposable server.
  const fixture = await require('mysql2/promise').createConnection({ host:'127.0.0.1', port:mysqlPort,
    user:'root', password:'tabanvil-fixture-pass', allowPublicKeyRetrieval:true });
  await fixture.end();
  const profile = { ...draft, username:'root', password:'tabanvil-fixture-pass', port:mysqlPort, database:'workbench' };
  const id = (await request('', 'POST', profile)).data.id;
  const url = '/' + id;
  const sessions = url + '/mysql/sessions';
  const open = async () => {
    const response = await request(sessions, 'POST', {database:'workbench'});
    assert.equal(response.status, 201, JSON.stringify(response.data));
    return sessions + '/' + response.data.id;
  };
  assert.deepEqual((await request(url + '/test', 'POST')).data, { ok: true });
  assert.equal((await request('/test', 'POST', { ...profile, password:'wrong' })).status, 400);
  assert.ok((await request(url + '/mysql/databases')).data.items.includes('workbench'));
  const query = sql => request(url + '/mysql/query', 'POST', { sql });
  assert.equal((await query('START TRANSACTION')).status, 400);
  assert.deepEqual((await query("SELECT 42 AS n, NULL AS nothing_here")).data.rows, [[42, null]]);
  assert.deepEqual((await query("SELECT 42 AS n")).data.columns, ['n']);
  assert.equal((await query("SELECT 1; SELECT 2")).status, 400);
  const table = 'test_' + randomBytes(8).toString('hex');
  await query('CREATE TABLE ' + table + '(v VARCHAR(20))');
  try {
    assert.ok((await request(url + '/mysql/tables?database=workbench')).data.items.includes(table));
    assert.equal((await query("INSERT INTO " + table + " VALUES ('ok')")).data.affected, 1);
    const editor = await open();
    const second = await open();
    const execute = (url, sql) => request(url + '/query', 'POST', {sql});
    assert.equal((await execute(editor, 'START TRANSACTION')).data.transaction, true);
    assert.equal((await execute(editor, "UPDATE " + table + " SET v='temporary'")).data.transaction, true);
    assert.deepEqual((await execute(editor, 'SELECT v FROM ' + table)).data.rows, [['temporary']]);
    assert.deepEqual((await execute(second, 'SELECT v FROM ' + table)).data.rows, [['ok']]);
    const bad = await execute(editor, 'INVALID SQL');
    assert.equal(bad.data.state.transaction, true);
    assert.equal((await execute(editor, 'ROLLBACK')).data.transaction, false);
    assert.deepEqual((await execute(editor, 'SELECT v FROM ' + table)).data.rows, [['ok']]);
    await execute(editor, 'START TRANSACTION');
    await execute(editor, "UPDATE " + table + " SET v='committed'");
    assert.equal((await execute(editor, 'COMMIT')).data.transaction, false);
    assert.deepEqual((await execute(second, 'SELECT v FROM ' + table)).data.rows, [['committed']]);
    assert.equal((await execute(second, 'USE information_schema')).data.database, 'information_schema');
    assert.equal((await execute(second, 'USE workbench')).data.database, 'workbench');
    assert.equal((await execute(editor, 'SET autocommit=0')).data.autocommit, false);
    await execute(editor, "UPDATE " + table + " SET v='discarded'");
    assert.equal((await request(editor, 'DELETE')).status, 204);
    assert.equal((await execute(editor, "UPDATE " + table + " SET v='bad'")).status, 410);
    assert.deepEqual((await execute(second, 'SELECT v FROM ' + table)).data.rows, [['committed']]);
    const thread = (await execute(second, 'SELECT CONNECTION_ID()')).data.rows[0][0];
    await query('KILL CONNECTION ' + Number(thread));
    assert.equal((await execute(second, 'SELECT 1')).status, 410);
    const large = await query("WITH RECURSIVE seq AS (SELECT 1 AS n UNION ALL SELECT n+1 FROM seq WHERE n<220) SELECT * FROM seq LIMIT 220");
    assert.equal(large.data.rows.length, 200);
    assert.equal(large.data.truncated, true);
  } finally { await query('DROP TABLE ' + table); }
});
const redisPort = Number(process.env.TABANVIL_TEST_REDIS_PORT);
test('Redis scans binary keys and previews six data types from a selected database', { skip: !redisPort }, async () => {
  const { createClient } = require('redis');
  const { request } = await start();
  const profile = { ...draft, kind:'redis', password:'tabanvil-fixture-pass', port:redisPort, database:'7' };
  const url = '/' + (await request('', 'POST', profile)).data.id;
  assert.deepEqual((await request(url + '/test', 'POST')).data, { ok: true });
  assert.equal((await request('/test', 'POST', { ...profile, password:'bad!' })).status, 400);
  const setup = createClient({ password:profile.password, database:7, socket:{ host:profile.host, port:redisPort } });
  await setup.connect();
  const prefix = 'tabanvil-test-' + randomBytes(6).toString('hex');
  const binaryKey = Buffer.concat([Buffer.from(prefix), Buffer.from([255,0])]);
  const keys = [binaryKey, ...['list','set','hash','zset','stream'].map(t => Buffer.from(prefix + t))];
  try {
    const commands = [
      ['SET', keys[0], Buffer.alloc(4200, 255), 'EX', '45'], ['RPUSH', keys[1], 'a','b'],
      ['SADD',keys[2],'x'], ['HSET',keys[3],'f','v'], ['ZADD',keys[4],'4','m'],
      ['XADD',keys[5],'*','field','entry'],
    ];
    for (const cmd of commands) await setup.sendCommand(cmd);
    let cursor = '0';
    const listed = [];
    do {
      const page = await request(url + '/redis/keys?pattern=' + prefix + '*&cursor=' + cursor);
      assert.equal(page.status, 200);
      listed.push(...page.data.keys);
      cursor = page.data.cursor;
    } while (cursor !== '0');
    assert.equal(listed.length, 6);
    const read = key => request(url + '/redis/value?token=' + key.toString('base64url'));
    const first = await read(keys[0]);
    assert.equal(first.data.type, 'string');
    assert.ok(first.data.truncated && first.data.ttl > 0 && first.data.value.startsWith('base64:'));
    assert.deepEqual((await read(keys[1])).data.value, ['a','b']);
    assert.deepEqual((await read(keys[2])).data.value, ['x']);
    assert.deepEqual((await read(keys[3])).data.value, [['f','v']]);
    assert.deepEqual((await read(keys[4])).data.value, [['m','4']]);
    assert.deepEqual((await read(keys[5])).data.value[0][1], [['field','entry']]);
    assert.equal((await request(url + '/redis/value?db=0&token=' + keys[0].toString('base64url'))).status, 404);
  } finally { await setup.sendCommand(['DEL', ...keys]); setup.destroy(); }
});
