import { isUtf8 } from 'node:buffer';
import { createClient, RESP_TYPES } from 'redis';
import { ConnectionError, type ConnectionSpec } from './connection-types';

const MAX_ITEMS = 50;
const MAX_BYTES = 4096;
type Reply = Buffer | string | number | Reply[];
type Command = (command: (string | Buffer)[]) => Promise<Reply>;

async function withRedis<T>(spec: ConnectionSpec, database: number, run: (send: Command) => Promise<T>) {
  const socket = { host: spec.host, port: spec.port, connectTimeout: 5000, reconnectStrategy: false as const };
  const client = createClient({
    username: spec.username || undefined, password: spec.password || undefined, database,
    socket: spec.tls ? { ...socket, tls: true, rejectUnauthorized: true } : socket,
  });
  // Errors from active commands are reported through their promise, and this listener
  // consumes the companion error event emitted when the socket closes.
  client.on('error', () => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    const operation = async () => {
      await client.connect();
      return run(args => client.sendCommand<Reply>(args, {
        typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer },
      }));
    };
    return await Promise.race([operation(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ConnectionError(400, 'Redis 请求超时')), 10000);
    })]);
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    if (error instanceof Error && /WRONGPASS|NOAUTH/.test(error.message))
      throw new ConnectionError(400, 'Redis 拒绝访问，请检查账号和密码');
    throw new ConnectionError(400, 'Redis 请求失败，请检查地址、TLS、逻辑库和命令权限');
  } finally {
    clearTimeout(timer);
    if (client.isOpen) client.destroy();
  }
}
export async function testRedis(spec: ConnectionSpec) {
  await withRedis(spec, Number(spec.database || 0), send => send(['PING']));
}
function display(bytes: Buffer) {
  return isUtf8(bytes) ? bytes.toString() : 'base64:' + bytes.toString('base64');
}
export function redisKeys(spec: ConnectionSpec, db: number, pattern: string, cursor: string) {
  return withRedis(spec, db, async send => {
    const [next, keys] = await send(['SCAN', cursor, 'MATCH', pattern, 'COUNT', String(MAX_ITEMS)]) as [Buffer, Buffer[]];
    return { cursor: String(next), keys: keys.map(key => ({ key: display(key), token: key.toString('base64url') })) };
  });
}
export function redisValue(spec: ConnectionSpec, db: number, key: Buffer) {
  return withRedis(spec, db, async send => {
    const [typeReply, ttlReply] = await Promise.all([send(['TYPE', key]), send(['TTL', key])]);
    const type = String(typeReply);
    const ttl = Number(ttlReply);
    if (type === 'none' || ttl === -2) throw new ConnectionError(404, '键已过期或已删除');
    let truncated = false;
    const bytes = (item: Buffer) => {
      if (item.length > MAX_BYTES) truncated = true;
      return display(item.subarray(0, MAX_BYTES));
    };
    function limit<T>(items: T[], count = MAX_ITEMS) {
      if (items.length > count) truncated = true;
      return items.slice(0, count);
    }
    function pairs(flat: Buffer[]) {
      const items = limit(flat, MAX_ITEMS * 2);
      const result: string[][] = [];
      for (let i = 0; i < items.length; i += 2) result.push([bytes(items[i]), bytes(items[i + 1])]);
      return result;
    }
    let value: unknown = null;
    if (type === 'string') value = bytes(await send(['GETRANGE', key, '0', String(MAX_BYTES)]) as Buffer);
    else if (type === 'list') value = limit(await send(['LRANGE', key, '0', String(MAX_ITEMS)]) as Buffer[]).map(bytes);
    else if (type === 'hash' || type === 'set') {
      const [cursor, items] = await send([type === 'hash' ? 'HSCAN' : 'SSCAN', key, '0', 'COUNT', String(MAX_ITEMS)]) as [Buffer, Buffer[]];
      truncated = String(cursor) !== '0';
      value = type === 'hash' ? pairs(items) : limit(items).map(bytes);
    } else if (type === 'zset') {
      value = pairs(await send(['ZRANGE', key, '0', String(MAX_ITEMS), 'WITHSCORES']) as Buffer[]);
    } else if (type === 'stream') {
      const entries = await send(['XRANGE', key, '-', '+', 'COUNT', String(MAX_ITEMS + 1)]) as [Buffer, Buffer[]][];
      value = limit(entries).map(([id, fields]) => [bytes(id), pairs(fields)]);
    }
    return { type, ttl, value, truncated };
  });
}
