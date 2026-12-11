import { createConnection, type Connection, type FieldPacket, type ResultSetHeader, type RowDataPacket } from 'mysql2';
import { isUtf8 } from 'node:buffer';
import { ConnectionError, type ConnectionSpec } from './connection-types';

const MAX_ROWS = 200;
const MAX_CELL = 4096;

async function withMysql<T>(spec: ConnectionSpec, database: string, operation: (db: Connection) => Promise<T>): Promise<T> {
  const db = createConnection({
    host: spec.host, port: spec.port, user: spec.username, password: spec.password,
    database: database || undefined, charset: 'utf8mb4', connectTimeout: 5000,
    supportBigNumbers: true, bigNumberStrings: false, rowsAsArray: true, dateStrings: true,
    multipleStatements: false, flags: ['-LOCAL_FILES'], jsonStrings: true,
    ssl: spec.tls ? { rejectUnauthorized: true, verifyIdentity: true } : undefined,
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation(db), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ConnectionError(400, 'MySQL 请求超时')), 15000);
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
    db.destroy();
  }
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
export function mysqlQuery(spec: ConnectionSpec, database: string | undefined, sql: string) {
  return withMysql(spec, database ?? spec.database, async db => {
    // An explicit LIMIT can override SQL_SELECT_LIMIT, so the stream also enforces the preview bound.
    await db.promise().query('SET SESSION SQL_SELECT_LIMIT=' + (MAX_ROWS + 1));
    const query = db.query(sql);
    let columns: string[] = [];
    query.on('fields', (fields?: FieldPacket[]) => { if (fields && !columns.length) columns = fields.map(f => f.name); });
    const rows: unknown[][] = [];
    let affected: number | null = null;
    let truncated = false;
    for await (const record of query.stream({ highWaterMark: 1 })) {
      if (!Array.isArray(record)) {
        if (!columns.length) affected = (record as ResultSetHeader).affectedRows;
        continue;
      }
      if (rows.length === MAX_ROWS) {
        truncated = true;
        break;
      }
      const cells = record.map(previewCell);
      if (cells.some(cell => cell.clipped)) truncated = true;
      rows.push(cells.map(cell => cell.value));
    }
    return { columns, rows, affected, truncated };
  });
}
