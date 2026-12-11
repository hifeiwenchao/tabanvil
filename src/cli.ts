import {printLinuxMemory} from "./memory";
import {addressLines} from "./addresses";
import {upgrade} from "./upgrade";
import {buildInfo,versionText} from "./version";
import {parseArgs} from "node:util";
import {createInterface} from "node:readline/promises";
import {Writable} from "node:stream";
import {randomBytes} from "node:crypto";
import {accessSync,closeSync,constants,existsSync,openSync,readFileSync,unlinkSync,writeFileSync} from "node:fs";
import {resolve,join} from "node:path";
import {execFileSync} from "node:child_process";
import {createBackup,restoreBackup,verifyBackup} from "./backup";
import {State,directories,workspacePath} from "./state";
import {settingsFrom} from "./settings";
import {manageService} from "./service";
import {recentWorkspace} from "./workspaces";
import {startSetupForeground} from "./setup-foreground";
import {firstRun} from "./setup";

async function passwordFromTerminal(){
  if(!process.stdin.isTTY) throw new Error("无终端时请使用 --password-stdin");
  process.stdout.write("设置工作台密码（至少 6 个字符）：");
  const out=new Writable({write(_chunk,_encoding,done){done();}});
  const rl=createInterface({input:process.stdin,output:out,terminal:true});
  try {return await rl.question("");} finally {rl.close();process.stdout.write("\n");}
}
function doctor(state:State,root:string) {
  if (process.platform === "linux") printLinuxMemory();
  const checks:{label:string;check:()=>void}[]=[
    {label:"内置编辑器与工作台扩展",check:()=>{
      accessSync(join(root,"out/node/entry.js"));accessSync(join(root,"app/backend.cjs"));
      const manifests=require("node:fs").readdirSync(join(root,"lib/vscode/extensions")) as string[];
      if(!manifests.some(d=>d.includes("tabanvil"))) throw new Error("内置扩展缺失");
    }},
    {label:"Git",check:()=>{execFileSync("git",["--version"]);}},
    {label:"工作台配置与连接密钥",check:()=>{if(!state.settings()) throw new Error("请先初始化");state.key();}}
  ];
  for(const row of state.db.prepare("SELECT path FROM workspaces").all()){
    const path=String(row.path);
    checks.push({label:path,check:()=>{
      const temp=join(path,".tabanvil-doctor-"+randomBytes(8).toString("hex"));
      closeSync(openSync(temp,constants.O_EXCL|constants.O_CREAT|constants.O_WRONLY,0o600));unlinkSync(temp);
      for(const id of ["GIT_AUTHOR_IDENT","GIT_COMMITTER_IDENT"]) execFileSync("git",["-C",path,"-c","user.useConfigOnly=true","var",id],{stdio:"pipe"});
    }});
  }
  for(const item of checks){try{item.check();console.log("[通过]",item.label);}catch(err){process.exitCode=1;console.error("[失败]",item.label,err instanceof Error?err.message:"");}}
}
async function main() {
  process.umask(0o077);
  const {values,positionals}=parseArgs({options:{
    version:{type:"boolean"},sha256:{type:"string"},"install-dir":{type:"string"},"service-user":{type:"string"},
    help:{type:"boolean"},managed:{type:"boolean"},workspace:{type:"string"},origin:{type:"string"},host:{type:"string"},port:{type:"string"},
    cert:{type:"string"},key:{type:"string"},"allow-http":{type:"boolean"},"password-stdin":{type:"boolean"}
  },allowPositionals:true});
  const command=positionals[0] || "serve";
  if(values.help){
    console.log("tabanvil [serve | init | passwd | add | doctor | service | upgrade | --version]\ninit --workspace PATH [--password-stdin]\nserve/init [--origin URL] [--host IP] [--port PORT] [--allow-http] [--cert FILE --key FILE]\npasswd [--password-stdin]\nbackup DIR | verify-backup DIR | restore DIR\nupgrade PACKAGE [--sha256 HEX] [--service-user USER] [--install-dir DIR]\nadd PATH\nservice install | status | uninstall"); return;
  }
  const root=resolve(__dirname,"..");
  if(values.version){console.log(versionText(buildInfo(root)));return;}
  if(command==="upgrade"){
    if(positionals.length!==2) throw new Error("用法：tabanvil upgrade 安装包.tar.gz");
    console.log(await upgrade(resolve(values["install-dir"] || root),positionals[1],{sha256:values.sha256,user:values["service-user"]}));return;
  }
  if(command==="service"){await manageService(positionals[1],root);return;}
  if (command === "backup" || command === "verify-backup" || command === "restore") {
    if (positionals.length !== 2) throw new Error("用法：tabanvil " + command + " 备份目录");
    const folder = resolve(positionals[1]);
    if (command === "backup") await createBackup(folder,directories());
    else if (command === "restore") await restoreBackup(folder,directories());
    else await verifyBackup(folder);
    console.log("完成 " + command + " " + folder);
    return;
  }
  const state=new State();
  const input={origin:values.origin,host:values.host,port:values.port,cert:values.cert,key:values.key,allowHttp:values["allow-http"]};
  try {
    if(command==="doctor"){doctor(state,root);return;}
    if(command==="init" || command==="passwd"){
      const password=values["password-stdin"]?readFileSync(0,"utf8").replace(/\r?\n$/,""):await passwordFromTerminal();
      if(command==="passwd"){
        await state.resetPassword(password);
        console.log("密码已更新，所有已登录会话已注销");return;
      }
      const config=settingsFrom(input);
      await state.init(password,values.workspace||positionals[1]||process.cwd(),config);
      console.log(["工作台已初始化，运行 tabanvil serve 后可访问", ...addressLines(config)].join("\n"));return;
    }
    if(command==="add"){
      if(!state.settings()) throw new Error("请先初始化");
      const path=workspacePath(values.workspace||positionals[1]||"");
      state.db.prepare("INSERT OR IGNORE INTO workspaces(path) VALUES (?)").run(path);
      console.log("已登记 "+path);return;
    }
    if(command!=="serve") throw new Error("未知命令："+command);
    process.env.TABANVIL_MANAGED = values.managed ? "1" : "0";
    if (!state.settings()) {
      if (values.managed) throw new Error("后台服务的配置尚未初始化");
      await firstRun(state, input, async (settings, background) => {
        if (background) return manageService("install", root);
        await startSetupForeground(__filename, settings, state.key());
      });
      return;
    }
    const previous=state.settings()!;
    const settings=Object.values(input).some(v=>v!==undefined)?settingsFrom(input,previous):previous;
    const cfg=join(state.paths.config,"editor.yaml");
    if(!existsSync(cfg)) writeFileSync(cfg,"{}\n",{flag:"wx",mode:0o600});
    process.env.TABANVIL_AUTO_ORIGIN = settings.autoOrigin ? "1" : "0";
    process.env.TABANVIL_PUBLIC_ORIGIN=settings.origin;
    const entry=join(root,"out/node/entry.js");
    const args=["--config",cfg,"--auth","none","--vscode-option","auth=password","--host",settings.host,"--port",String(settings.port),"--user-data-dir",join(state.paths.data,"editor"),"--extensions-dir",join(state.paths.data,"extensions"),"--disable-proxy","--disable-telemetry","--disable-update-check","--app-name","tabanvil"];
    if(process.platform==="win32") args.push("--session-socket","\\\\.\\pipe\\tabanvil-"+randomBytes(20).toString("hex"));
    if(settings.cert) args.push("--cert",settings.cert,"--cert-key",settings.key!);
    const recent=recentWorkspace(state);
    if(recent) args.push(recent);
    process.argv=[process.execPath,entry,...args];
    console.log(["监听 " + settings.host + ":" + settings.port, ...addressLines(settings)].join("\n"));
    if (process.connected && process.env.TABANVIL_SETUP_INSTANCE) {
      process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
    }
    require(entry);
  } finally {state.db.close();}
}
main().catch(error=>{console.error("tabanvil:",error.message);process.exitCode=1;});
