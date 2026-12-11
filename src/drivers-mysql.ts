import { randomUUID } from "node:crypto";
import { createConnection, type Connection, type FieldPacket, type ResultSetHeader, type RowDataPacket } from 'mysql2';
import { isUtf8 } from 'node:buffer';
import { ConnectionError, type ConnectionSpec } from './connection-types';

const MAX_ROWS = 200;
const MAX_CELL = 4096;

function connect(spec: ConnectionSpec, database: string) {
  return createConnection({
    host: spec.host, port: spec.port, user: spec.username, password: spec.password,
    database: database || undefined, charset: 'utf8mb4', connectTimeout: 5000,
    supportBigNumbers: true, bigNumberStrings: false, rowsAsArray: true, dateStrings: true,
    multipleStatements: false, flags: ['-LOCAL_FILES'], jsonStrings: true,
    ssl: spec.tls ? { rejectUnauthorized: true, verifyIdentity: true } : undefined,
  });
}

async function bounded<T>(db: Connection, operation: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        db.destroy();
        reject(new ConnectionError(410, 'MySQL 请求超时，会话已关闭。请核对上次操作结果后重新选择连接'));
      }, 15000);
    })]);
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ER_ACCESS_DENIED_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR')
      throw new ConnectionError(400, 'MySQL 拒绝访问，请检查账号、密码和数据库权限');
    if (code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED')
      throw new ConnectionError(400, 'MySQL 账号需要安全认证，请启用 TLS 并信任服务端证书');
    const errno = (error as { errno?: number }).errno;
    throw new ConnectionError(400, 'MySQL 请求失败，请检查地址、TLS、SQL 或数据库权限' +
      (Number.isInteger(errno) ? `（错误码 ${errno}）` : ''));
  } finally {
    clearTimeout(timer);
  }
}

async function withMysql<T>(spec: ConnectionSpec, database: string, operation: (db: Connection) => Promise<T>) {
  const db = connect(spec, database);
  try { return await bounded(db, () => operation(db)); } finally { db.destroy(); }
}
export async function testMysql(spec: ConnectionSpec) {
  await withMysql(spec, spec.database, db => db.promise().ping());
}
export function mysqlObjects(spec: ConnectionSpec, database?: string) {
  return withMysql(spec, database ?? '', async db => {
    const [rows] = await db.promise().query<RowDataPacket[]>(database === undefined ? 'SHOW DATABASES' : 'SHOW TABLES');
    return rows.map(row => String(row[0]));
  });
}
function previewCell(value: unknown): { value: unknown; clipped: boolean } {
  if (typeof value === 'string') return { value: value.slice(0, MAX_CELL), clipped: value.length > MAX_CELL };
  if (Buffer.isBuffer(value)) {
    const bytes = value.subarray(0, MAX_CELL);
    return { value: isUtf8(bytes) ? bytes.toString() : 'base64:' + bytes.toString('base64'), clipped: value.length > MAX_CELL };
  }
  return { value, clipped: false };
}
async function readQuery(db: Connection, sql: string, schemaChanged?: (database:string) => void) {
  const query = db.query(sql);
  let columns: string[] = [];
  query.on('fields', (fields?: FieldPacket[]) => { if (fields && !columns.length) columns = fields.map(f => f.name); });
  const rows: unknown[][] = [];
  let affected: number | null = null;
  let truncated = false;
  for await (const record of query.stream({ highWaterMark: 1 })) {
    if (!Array.isArray(record)) {
      const header = record as ResultSetHeader;
      if (!columns.length) affected = header.affectedRows;
      if (header.stateChanges?.schema) schemaChanged?.(header.stateChanges.schema);
      continue;
    }
    if (rows.length === MAX_ROWS) {
      truncated = true;
      // One-shot requests can close the socket immediately. An editor session
      // must consume the remaining packets before it can run the next command.
      if (!schemaChanged) break;
      continue;
    }
    const cells = record.map(previewCell);
    if (cells.some(cell => cell.clipped)) truncated = true;
    rows.push(cells.map(cell => cell.value));
  }
  return { columns, rows, affected, truncated };
}

const previewLimit = 'SET SESSION SQL_SELECT_LIMIT=' + (MAX_ROWS + 1);

export function mysqlQuery(spec: ConnectionSpec, database: string | undefined, sql: string) {
  return withMysql(spec, database ?? spec.database, async db => {
    await db.promise().query(previewLimit);
    const result = await readQuery(db, sql);
    const {transaction, autocommit} = transactionState(db);
    if (transaction || !autocommit) throw new ConnectionError(400, '事务需要持续的 MySQL 会话，请使用 SQL 编辑器或会话接口');
    return result;
  });
}

interface EditorSession {
  db: Connection;
  profile: number;
  database: string;
  busy: boolean;
  expiry?: NodeJS.Timeout;
}

function transactionState(db: Connection) {
  // mysql2 records MySQL's OK/EOF flags, including implicit commits.
  const flags = (db as Connection & {serverStatus:number}).serverStatus;
  return {transaction:Boolean(flags & 1), autocommit:Boolean(flags & 2)};
}

export class MysqlStatementError extends ConnectionError {
  constructor(error: ConnectionError, readonly state: ReturnType<typeof transactionState> & {database:string}) {
    super(error.status, error.message);
  }
}

export class MysqlEditorSessions {
  private sessions = new Map<string, EditorSession>();

  private idle(id: string, session: EditorSession) {
    session.busy = false;
    session.expiry = setTimeout(() => this.close(id, session.profile), 30 * 60_000);
    session.expiry.unref();
  }

  close(id: string, profile: number) {
    const session = this.sessions.get(id);
    if (session && session.profile === profile) {
      this.sessions.delete(id);
      clearTimeout(session.expiry);
      session.db.destroy();
    }
  }

  closeProfile(profile: number) {
    for (const id of this.sessions.keys()) this.close(id, profile);
  }

  async open(profile: number, spec: ConnectionSpec, database: string) {
    if (this.sessions.size >= 32) throw new ConnectionError(429, '打开的 MySQL 会话过多，请关闭空闲的 SQL 编辑器');
    const id = randomUUID();
    const db = connect(spec, database);
    const session: EditorSession = {db, profile, database, busy:true};
    this.sessions.set(id, session);
    db.on('error', () => this.close(id, profile));
    db.once('end', () => this.close(id, profile));
    try {
      await bounded(db, () => db.promise().query(previewLimit));
      if (!this.sessions.has(id)) throw this.lost();
      this.idle(id, session);
      return {id};
    } catch (error) {
      this.close(id, profile);
      throw error;
    }
  }

  private lost() {
    return new ConnectionError(410, 'MySQL 会话已结束或过期。请核对上次操作结果，再重新选择连接');
  }

  async execute(id: string, profile: number, sql: string) {
    const session = this.sessions.get(id);
    if (!session || session.profile !== profile) throw this.lost();
    if (session.busy) throw new ConnectionError(409, '当前 SQL 会话正在执行查询');
    session.busy = true;
    clearTimeout(session.expiry);
    try {
      const result = await bounded(session.db, () => readQuery(session.db, sql, name => { session.database = name; }));
      if (!this.sessions.has(id)) throw this.lost();
      return {...result, ...transactionState(session.db), database:session.database};
    } catch (error) {
      if (this.sessions.has(id) && error instanceof ConnectionError && error.status === 400) {
        // ERR packets omit status flags. A deadlock, for example, may roll back the transaction.
        try { await bounded(session.db, () => session.db.promise().query('DO 0')); }
        catch { this.close(id, profile); }
        if (this.sessions.has(id)) throw new MysqlStatementError(error, {...transactionState(session.db), database:session.database});
      }
      this.close(id, profile);
      throw this.lost();
    } finally {
      if (this.sessions.has(id)) this.idle(id, session);
    }
  }
}
