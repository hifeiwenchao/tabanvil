import {createHash} from "node:crypto";
import {constants,createReadStream} from "node:fs";
import {chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile} from "node:fs/promises";
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {backup, DatabaseSync} from "node:sqlite";
import {decryptConnectionPassword} from "./connections";
import {directories, privateDirectory} from "./state";

type Paths = ReturnType<typeof directories>;
const parts = ["config","data"] as const;

function contains(parent: string, path: string) {
  const child = relative(parent, path);
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep));
}

async function canonical(path: string): Promise<string> {
  try { return await realpath(path); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return join(await canonical(dirname(path)),basename(path));
  }
}

async function checkPaths(folder: string, paths: Paths) {
  const names = await Promise.all([folder,paths.config,paths.data].map(path => canonical(resolve(path))));
  for (const [i, a] of names.entries()) {
    if (names.slice(i+1).some(b => contains(a,b) || contains(b,a))) throw new Error("备份、配置和数据需要使用相互独立的目录");
  }
}

async function hashFile(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// Walk the actual directory. Never use a path supplied by the manifest.
async function tree(root: string, visit: (file: string, kind: "file"|"directory") => Promise<void>, prefix = "", strict = false) {
  for (const entry of await readdir(join(root,prefix),{withFileTypes:true})) {
    const name = join(prefix,entry.name);
    if (entry.isDirectory()) {
      await visit(name,"directory");
      await tree(root,visit,name,strict);
    } else if (entry.isFile()) await visit(name,"file");
    else if (strict) throw new Error("备份中含特殊文件：" + name);
  }
}

async function copyTree(source: string, destination: string, skipDatabase = false) {
  await tree(source, async (name,kind) => {
    const target = join(destination,name);
    if (kind === "directory") { await mkdir(target,{mode:0o700}); return; }
    if (skipDatabase && /^workbench\.sqlite(?:-(?:wal|shm|journal))?$/.test(name)) return;
    await copyFile(join(source,name),target,constants.COPYFILE_EXCL);
    if (process.platform !== "win32") {
      const mode = (await stat(join(source,name))).mode;
      await chmod(target,(mode & 0o100) ? 0o700 : 0o600);
    }
  });
}

async function manifest(folder: string) {
  const entries: [string,string][] = [];
  for (const part of parts) {
    const root = join(folder,part);
    if (!(await lstat(root)).isDirectory()) throw new Error("备份缺少目录：" + part);
    await tree(root,async (name,kind) => {
      const portable = part + "/" + name.split(sep).join("/");
      entries.push([portable,kind === "file" ? await hashFile(join(root,name)) : "directory"]);
    },"",true);
  }
  entries.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify({format:1,entries});
}

export async function verifyBackup(folder: string) {
  const descriptor = join(folder,"manifest.json");
  if (!(await lstat(descriptor)).isFile() || await readFile(descriptor,"utf8") !== await manifest(folder)) throw new Error("备份清单校验失败");
  const key = await readFile(join(folder,"config","connections.key"));
  if (key.length !== 32) throw new Error("备份连接密钥无效");
  const db = new DatabaseSync(join(folder,"data","workbench.sqlite"),{readOnly:true});
  try {
    if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" || !db.prepare("SELECT id FROM owner WHERE id=1").get()) {
      throw new Error("备份数据库校验失败");
    }
    if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='connections'").get()) {
      for (const {secret} of db.prepare("SELECT secret FROM connections").iterate()) decryptConnectionPassword(String(secret),key);
    }
  } finally { db.close(); }
}

export async function createBackup(folder: string, paths: Paths) {
  await checkPaths(folder,paths);
  if ((await lstat(folder).catch(err => {if(err.code!=="ENOENT") throw err;}))) throw new Error("备份目录已存在");
  const staging = await mkdtemp(join(dirname(folder),".tabanvil-backup-"));
  try {
    privateDirectory(staging);
    for (const part of parts) {
      await mkdir(join(staging,part),{mode:0o700});
      await copyTree(paths[part],join(staging,part),part === "data");
    }
    const db = new DatabaseSync(join(paths.data,"workbench.sqlite"),{readOnly:true});
    const snapshot = join(staging,"data","workbench.sqlite");
    try { await backup(db,snapshot); } finally { db.close(); }
    // Restoring a backup must not revive a revoked browser session.
    const copy = new DatabaseSync(snapshot);
    try { copy.exec("PRAGMA journal_mode=DELETE; DELETE FROM sessions"); } finally { copy.close(); }
    await writeFile(join(staging,"manifest.json"),await manifest(staging),{mode:0o600});
    await verifyBackup(staging);
    await rename(staging,folder);
  } finally { await rm(staging,{recursive:true,force:true}); }
}

export async function restoreBackup(folder: string, paths: Paths) {
  await checkPaths(folder,paths);
  await verifyBackup(folder);
  for (const part of parts) {
    const contents = await readdir(paths[part]).catch(err => { if(err.code !== "ENOENT") throw err; return []; });
    if (contents.length) throw new Error("恢复目标必须是空目录：" + paths[part]);
  }
  for (const part of parts) privateDirectory(paths[part]);
  const stages: string[] = [];
  const installed: string[] = [];
  try {
    for (const part of parts) {
      const staging = await mkdtemp(join(paths[part],".restore-"));
      stages.push(staging);
      await copyTree(join(folder,part),staging);
    }
    // Put the database into place last, after credentials and editor files.
    for (const [i,part] of parts.entries()) {
      const names = await readdir(stages[i]);
      names.sort((a,b) => Number(a === "workbench.sqlite") - Number(b === "workbench.sqlite"));
      for (const name of names) {
        const target = join(paths[part],name);
        const source = join(stages[i],name);
        if ((await lstat(source)).isFile()) await link(source,target);
        else await rename(source,target);
        installed.push(target);
      }
    }
  } catch (error) {
    for (const target of installed.reverse()) await rm(target,{recursive:true,force:true});
    throw error;
  } finally { for (const stage of stages) await rm(stage,{recursive:true,force:true}); }
}
