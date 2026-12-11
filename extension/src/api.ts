export type Kind = 'mysql' | 'redis';
export const environments = {
  unspecified: '未标记环境', development: '开发', test: '测试', staging: '预发布', production: '生产',
} as const;

export interface Connection {
  id: number;
  name: string;
  kind: Kind;
  host: string;
  port: number;
  environment: keyof typeof environments;
  username: string;
  database: string;
  tls: boolean;
  has_password: boolean;
}

export interface Workspace {
  path: string;
  name: string;
  last_opened_at: number | null;
}
export interface RedisKey {key: string; token: string}
export interface TransactionState {
  transaction: boolean;
  autocommit: boolean;
  database: string;
}
export interface QueryResult extends TransactionState {
  columns: string[];
  rows: unknown[][];
  affected: number | null;
  truncated: boolean;
}

export class ApiError extends Error {
  constructor(message:string, readonly state?:TransactionState) { super(message); }
}

export function connectionUrl(id: number) { return '/api/connections/' + id; }
export function queryString(values: Record<string, string>) { return '?' + new URLSearchParams(values); }
export function target(c: Connection, database: string) {
  const host = c.host.includes(':') && !c.host.startsWith('[') ? '[' + c.host + ']' : c.host;
  return [environments[c.environment] ?? environments.unspecified, host + ':' + c.port, database || '未指定库'].join(' · ');
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const {TABANVIL_INTERNAL_ORIGIN: origin, TABANVIL_EXTENSION_TOKEN: token} = process.env;
  if (!origin || !token) throw new Error('工作台服务尚未就绪。请从 tabanvil 启动编辑器。');
  const response = await fetch(new URL(path, origin), {
    method,
    headers: {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({})) as {detail?: string; state?:TransactionState};
    throw new ApiError(typeof error.detail === 'string' ? error.detail : '工作台请求失败（' + response.status + '）', error.state);
  }
  return response.status === 204 ? undefined as T : await response.json() as T;
}
