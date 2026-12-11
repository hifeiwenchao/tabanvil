import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {basename} from "node:path";
import {type State} from "./state";
const run = promisify(execFile);
export async function gitStatus(path:string) {
  try {
    const {stdout} = await run("git",["--no-optional-locks","-C",path,"status","--porcelain=v2","--branch","--no-ahead-behind","--untracked-files=all","-z"],{timeout:3500,maxBuffer:4194304,windowsHide:true});
    let branch="", oid="", changed=0;
    const records=stdout.split("\0");
    for(let i=0;i<records.length;i++){
      const record=records[i];
      if(record.startsWith("# branch.head ")) branch=record.slice(14);
      else if(record.startsWith("# branch.oid ")) oid=record.slice(13);
      else if(/^[12u?] /.test(record)){changed++; if(record.startsWith("2 ")) i++;}
    }
    return {branch:branch==="(detached)" ? "HEAD @ "+oid.slice(0,8):branch,changed_files:changed};
  } catch {return null;}
}
export async function listWorkspaces(state:State) {
  const rows=state.db.prepare("SELECT path,opened FROM workspaces ORDER BY opened DESC,path").all();
  const cards=[];
  for (let i=0;i<rows.length;i+=4){
    cards.push(...await Promise.all(rows.slice(i,i+4).map(async row=>{
      const path=String(row.path);
      return {path,name:basename(path)||path,last_opened_at:row.opened,git:await gitStatus(path),url:"/?"+new URLSearchParams({folder:path})};
    })));
  }
  return cards;
}
