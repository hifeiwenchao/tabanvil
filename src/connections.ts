import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Router, type Express, type Request, type Response, type NextFunction } from 'express';
import { ConnectionError, type ConnectionSettings, type ConnectionSpec, type Environment } from './connection-types';
import { MysqlEditorSessions, MysqlStatementError, mysqlObjects, mysqlQuery, testMysql } from './drivers-mysql';
import { redisKeys, redisValue, testRedis } from './drivers-redis';

interface Saved extends Omit<ConnectionSettings, 'tls'> { id: number; tls: number; secret: string }
type Body = Record<string, unknown>;
function invalid(): never { throw new ConnectionError(422, '参数格式有误，请检查输入'); }
function object(value: unknown): Body {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Body;
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) invalid();
  return value;
}
function idParam(value: unknown): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) invalid();
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) invalid();
  return id;
}
function databaseIndex(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{1,10}$/.test(value) || Number(value) > 2147483647) invalid();
  return Number(value);
}
function settings(body: Body): ConnectionSettings {
  const { kind, port } = body;
  if (kind !== 'mysql' && kind !== 'redis') invalid();
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) invalid();
  const name = text(body.name, 128).trim();
  const host = text(body.host, 253).trim();
  if (!name || !host || /\s|\x00/.test(host)) invalid();
  const environment = text(body.environment ?? 'unspecified', 25);
  if (!['unspecified', 'development', 'test', 'staging', 'production'].includes(environment)) invalid();
  const database = text(body.database ?? '', 256);
  if (kind === 'redis' && database) databaseIndex(database);
  const tls = body.tls ?? false;
  if (typeof tls !== 'boolean') invalid();
  return { kind, name, host, port, username: text(body.username ?? '', 256),
    database, environment: environment as Environment, tls };
}
function encrypt(password: string, key: Buffer): string {
  if (!password) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}
export function decryptConnectionPassword(secret: string, key: Buffer): string {
  if (!secret) return '';
  try {
    const bytes = Buffer.from(secret, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
  } catch {
    throw new ConnectionError(500, '无法读取连接密码，请检查密钥或重新填写密码');
  }
}
function visible(row: Saved) {
  const { secret, ...profile } = row;
  return { ...profile, tls: !!profile.tls, has_password: !!secret };
}
function route(fn: (request: Request, response: Response) => unknown) {
  return async (request: Request, response: Response, next: NextFunction) => {
    try { await fn(request, response); } catch (error) { next(error); }
  };
}
export function mountConnections(app: Express, db: DatabaseSync, key: Buffer, sessions = new MysqlEditorSessions()): void {
  if (key.length !== 32) throw new Error('连接加密密钥必须为 32 字节');
  db.exec(`CREATE TABLE IF NOT EXISTS connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL,
    host TEXT NOT NULL, port INTEGER NOT NULL, username TEXT NOT NULL, database TEXT NOT NULL,
    tls INTEGER NOT NULL, environment TEXT NOT NULL, secret TEXT NOT NULL)`);
  const router = Router();
  function row(id: unknown): Saved {
    const found = db.prepare('SELECT * FROM connections WHERE id=?').get(idParam(id));
    if (!found) throw new ConnectionError(404, '连接不存在');
    return found as unknown as Saved;
  }
  function load(id: unknown, kind?: string): ConnectionSpec {
    const saved = row(id);
    if (kind && saved.kind !== kind) throw new ConnectionError(400, '连接类型不匹配');
    return { ...visible(saved), password: decryptConnectionPassword(saved.secret, key) };
  }
  function save(req: Request, res: Response) {
    const body = object(req.body);
    const profile = settings(body);
    const previous = req.params.id ? row(req.params.id) : undefined;
    const secret = body.password == null ? (previous?.secret ?? '') : encrypt(text(body.password, 16384), key);
    const binding = { ...profile, tls: Number(profile.tls), secret };
    let id;
    if (previous) {
      db.prepare(`UPDATE connections SET kind=$kind,name=$name,host=$host,port=$port,username=$username,
        database=$database,tls=$tls,environment=$environment,secret=$secret WHERE id=$id`)
        .run({ ...binding, id: previous.id });
      id = previous.id;
      sessions.closeProfile(previous.id);
    } else {
      const result = db.prepare(`INSERT INTO connections (kind,name,host,port,username,database,tls,environment,secret)
        VALUES ($kind,$name,$host,$port,$username,$database,$tls,$environment,$secret)`).run(binding);
      id = Number(result.lastInsertRowid);
    }
    res.status(previous ? 200 : 201).json(visible(row(id)));
  }
  async function test(spec: ConnectionSpec) {
    if (spec.kind === 'mysql') await testMysql(spec);
    else await testRedis(spec);
  }
  router.get('/', route((_req, res) => res.json(db.prepare('SELECT * FROM connections ORDER BY id').all()
    .map(item => visible(item as unknown as Saved)))));
  router.post('/', route(save));
  router.put('/:id', route(save));
  router.delete('/:id', route((req, res) => {
    const deleted = db.prepare('DELETE FROM connections WHERE id=?').run(idParam(req.params.id));
    if (!deleted.changes) throw new ConnectionError(404, '连接不存在');
    sessions.closeProfile(idParam(req.params.id));
    res.status(204).end();
  }));
  router.post('/test', route(async (req, res) => {
    const body = object(req.body);
    const profile = settings(body);
    const password = body.password == null && body.id != null ? load(body.id).password : text(body.password ?? '', 16384);
    await test({ ...profile, password });
    res.json({ ok: true });
  }));
  router.post('/:id/test', route(async (req, res) => {
    await test(load(req.params.id));
    res.json({ ok: true });
  }));
  router.get('/:id/mysql/databases', route(async (req, res) =>
    res.json({ items: await mysqlObjects(load(req.params.id, 'mysql')) })));
  router.get('/:id/mysql/tables', route(async (req, res) =>
    res.json({ items: await mysqlObjects(load(req.params.id, 'mysql'), text(req.query.database, 256)) })));
  router.post('/:id/mysql/query', route(async (req, res) => {
    const body = object(req.body);
    const sql = text(body.sql, 1_000_000);
    if (!sql.trim()) invalid();
    res.json(await mysqlQuery(load(req.params.id, 'mysql'),
      body.database == null ? undefined : text(body.database, 256), sql));
  }));
  router.post('/:id/mysql/sessions', route(async (req, res) => {
    const spec = load(req.params.id, 'mysql');
    res.status(201).json(await sessions.open(idParam(req.params.id), spec, text(object(req.body).database, 256)));
  }));
  router.post('/:id/mysql/sessions/:session/query', route(async (req, res) => {
    const sql = text(object(req.body).sql, 1_000_000);
    if (!sql.trim()) invalid();
    res.json(await sessions.execute(text(req.params.session, 36), idParam(req.params.id), sql));
  }));
  router.delete('/:id/mysql/sessions/:session', route((req, res) => {
    sessions.close(text(req.params.session, 36), idParam(req.params.id));
    res.sendStatus(204);
  }));
  router.get('/:id/redis/keys', route(async (req, res) => {
    const spec = load(req.params.id, 'redis');
    const cursor = text(req.query.cursor ?? '0', 20);
    if (!/^\d+$/.test(cursor) || BigInt(cursor) > 18446744073709551615n) invalid();
    res.json(await redisKeys(spec, databaseIndex(req.query.db ?? (spec.database || '0')),
      text(req.query.pattern ?? '*', 4096), cursor));
  }));
  router.get('/:id/redis/value', route(async (req, res) => {
    const spec = load(req.params.id, 'redis');
    const token = text(req.query.token, 1_000_000);
    if (!/^[A-Za-z0-9_-]*={0,2}$/.test(token)) invalid();
    const binary = Buffer.from(token, 'base64url');
    if (binary.toString('base64url') !== token.replace(/=+$/, '')) invalid();
    res.json(await redisValue(spec, databaseIndex(req.query.db ?? (spec.database || '0')), binary));
  }));
  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof MysqlStatementError) res.status(error.status).json({detail:error.message, state:error.state});
    else if (error instanceof ConnectionError) res.status(error.status).json({ detail: error.message });
    else res.status(500).json({ detail: '连接操作失败' });
  });
  app.use('/api/connections', router);
}
