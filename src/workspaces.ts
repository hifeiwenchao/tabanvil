import {execFile} from "node:child_process";
import {stat} from "node:fs/promises";
import {basename, isAbsolute} from "node:path";
import {promisify} from "node:util";
import {type State, workspacePath} from "./state";

const run = promisify(execFile);
type GitStatus = {branch:string; changed_files:number} | {reason:"missing"|"not_repository"|"timeout"|"unavailable"};

export async function gitStatus(path:string): Promise<GitStatus> {
  try {
    if (!(await stat(path)).isDirectory()) return {reason:"missing"};
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {reason:code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unavailable"};
  }
  try {
    const {stdout} = await run("git",["--no-optional-locks","-C",path,"status","--porcelain=v2","--branch","--no-ahead-behind","--untracked-files=all","-z"],{
      timeout:3500,maxBuffer:4194304,windowsHide:true,env:{...process.env,LC_ALL:"C"},
    });
    let branch="", oid="", changed=0;
    const records=stdout.split("\0");
    for(let i=0;i<records.length;i++){
      const record=records[i];
      if(record.startsWith("# branch.head ")) branch=record.slice(14);
      else if(record.startsWith("# branch.oid ")) oid=record.slice(13);
      else if(/^[12u?] /.test(record)){changed++; if(record.startsWith("2 ")) i++;}
    }
    return {branch:branch==="(detached)" ? "HEAD @ "+oid.slice(0,8):branch,changed_files:changed};
  } catch (error) {
    const failure = error as {killed?:boolean; stderr?:string};
    if (failure.killed) return {reason:"timeout"};
    return {reason:failure.stderr?.includes("not a git repository") ? "not_repository" : "unavailable"};
  }
}

const statuses = new Map<string,Promise<GitStatus>>();
let available = 4;
const waiting:Array<() => void> = [];

async function queuedGitStatus(path:string) {
  if (available > 0) available--;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    return await gitStatus(path);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else available++;
  }
}

export function cachedGitStatus(path:string) {
  const previous = statuses.get(path);
  if (previous) return previous;
  const current = queuedGitStatus(path).finally(() => {
    setTimeout(() => statuses.delete(path), 5000).unref();
  });
  statuses.set(path,current);
  return current;
}

export function listWorkspaces(state:State) {
  return state.db.prepare("SELECT path,opened FROM workspaces ORDER BY opened DESC,path").all().map(row => {
    const path=String(row.path);
    return {path,name:basename(path)||path,last_opened_at:row.opened,url:"/?"+new URLSearchParams({folder:path})};
  });
}

export function rememberWorkspace(state:State, folder:string) {
  if (process.platform === "win32") folder = folder.replace(/^\/(?=[a-z]:\/)/i,"");
  if (!isAbsolute(folder)) return;
  let path:string;
  try { path=workspacePath(folder); } catch { return; }
  state.db.prepare("INSERT INTO workspaces(path,opened) VALUES (?,?) ON CONFLICT(path) DO UPDATE SET opened=excluded.opened").run(path,Date.now());
}

export function recentWorkspace(state:State) {
  for (const row of state.db.prepare("SELECT path FROM workspaces ORDER BY opened DESC,path").iterate()) {
    try { return workspacePath(String(row.path)); } catch { /* Try the next available folder. */ }
  }
}
