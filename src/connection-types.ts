export type ConnectionKind = 'mysql' | 'redis';
export type Environment = 'unspecified' | 'development' | 'test' | 'staging' | 'production';

export interface ConnectionSettings {
  kind: ConnectionKind;
  name: string;
  host: string;
  port: number;
  username: string;
  database: string;
  tls: boolean;
  environment: Environment;
}

export interface ConnectionSpec extends ConnectionSettings { password: string }

export class ConnectionError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
