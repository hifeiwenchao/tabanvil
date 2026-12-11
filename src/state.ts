import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const derive = promisify(scrypt);
export interface Settings { autoOrigin?: boolean; origin: string; host: string; port: number; cert?: string; key?: string }
export const defaults: Settings = { origin: "http://127.0.0.1:8765", host: "0.0.0.0", autoOrigin: true, port: 8765 };
export function directories() {
  const env = process.env;
  const windows = join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "tabanvil-node");
  return {
    config: resolve(env.TABANVIL_CONFIG_DIR || (process.platform === "win32" ? join(windows,"config") : join(env.XDG_CONFIG_HOME || join(homedir(),".config"),"tabanvil-node"))),
    data: resolve(env.TABANVIL_DATA_DIR || (process.platform === "win32" ? join(windows,"data") : join(env.XDG_DATA_HOME || join(homedir(),".local","share"),"tabanvil-node")))
  };
}

export function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    // Configure only the dedicated application directory. Descendants inherit its DACL.
    const ps = `
$ErrorActionPreference = 'Stop'
$p = $env:TABANVIL_PRIVATE_PATH
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [System.Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
[System.IO.Directory]::SetAccessControl($p, $acl)`;
    execFileSync("powershell.exe", ["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(ps,"utf16le").toString("base64")],
      {env: {...process.env, TABANVIL_PRIVATE_PATH:path}, windowsHide:true, timeout:15000});
  } else if ((statSync(path).mode & 0o077) !== 0) {
    throw new Error("请为 tabanvil 指定权限为 0700 的专用目录：" + path);
  }
}
export function workspacePath(path: string) {
  if (!path || !statSync(path).isDirectory()) throw new Error("工作目录不存在");
  return realpathSync(path);
}
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
async function credentials(password: string) {
  if (typeof password !== "string" || password.length < 6 || password.length > 1024) throw new Error("工作台密码长度应为 6 至 1024 个字符");
  const salt = randomBytes(16);
  const hash = await derive(password, salt, 64) as Buffer;
  return {salt: salt.toString("hex"), hash: hash.toString("hex")};
}
export class State {
  db: DatabaseSync;
  constructor(readonly paths = directories()) {
    privateDirectory(paths.config); privateDirectory(paths.data);
    const file = join(paths.data,"workbench.sqlite");
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY CHECK(id=1), salt TEXT NOT NULL, password TEXT NOT NULL, settings TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workspaces(path TEXT PRIMARY KEY, opened INTEGER);
      CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, expires INTEGER NOT NULL);`);
  }
  settings(): Settings | undefined {
    const row = this.db.prepare("SELECT settings FROM owner WHERE id=1").get();
    return row && JSON.parse(String(row.settings));
  }
  async init(password: string, path: string, settings: Settings) {
    const folder = workspacePath(path);
    const {salt, hash} = await credentials(password);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.settings()) throw new Error("工作台已初始化");
      const dest = join(this.paths.config,"connections.key");
      if (!existsSync(dest)) {
        const temp = dest + "." + randomBytes(12).toString("hex");
        writeFileSync(temp,randomBytes(32),{flag:"wx",mode:0o600,flush:true});
        try { linkSync(temp,dest); } finally { unlinkSync(temp); }
      }
      this.key();
      this.db.prepare("INSERT INTO owner VALUES (1,?,?,?)").run(salt,hash,JSON.stringify(settings));
      this.db.prepare("INSERT OR IGNORE INTO workspaces(path) VALUES (?)").run(folder);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  key() {
    const key=readFileSync(join(this.paths.config,"connections.key"));
    if (key.length !== 32) throw new Error("连接密钥损坏");
    return key;
  }
  async resetPassword(password: string) {
    const {salt, hash} = await credentials(password);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.db.prepare("UPDATE owner SET salt=?,password=? WHERE id=1").run(salt,hash).changes) throw new Error("请先初始化工作台");
      this.db.exec("DELETE FROM sessions; COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  async login(password: string) {
    if (typeof password !== "string" || password.length > 1024) return;
    const row = this.db.prepare("SELECT salt,password FROM owner WHERE id=1").get();
    if (!row) return;
    const actual = await derive(password,Buffer.from(String(row.salt),"hex"),64) as Buffer;
    if (!timingSafeEqual(actual,Buffer.from(String(row.password),"hex"))) return;
    const token = randomBytes(32).toString("hex");
    this.db.prepare("DELETE FROM sessions WHERE expires<=?").run(Date.now());
    const saved = this.db.prepare("INSERT INTO sessions SELECT ?,? FROM owner WHERE id=1 AND salt=? AND password=?")
      .run(digest(token),Date.now()+43200000,row.salt,row.password);
    return saved.changes ? token : undefined;
  }
  valid(token: string) {
    return !!token && !!this.db.prepare("SELECT 1 FROM sessions WHERE token=? AND expires>?").get(digest(token),Date.now());
  }
  revoke(token: string) { this.db.prepare("DELETE FROM sessions WHERE token=?").run(digest(token)); }
}
