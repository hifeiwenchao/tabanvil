import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {accessSync, closeSync, constants, copyFileSync, createReadStream, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync} from "node:fs";
import {basename, dirname, join, resolve, sep} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as delay} from "node:timers/promises";
import {probeService} from "./service-health";
import type {Settings} from "./state";
import {buildInfo, versionText} from "./version";

const unit = "tabanvil.service";
const describe = (err:unknown) => err instanceof Error ? err.message : String(err);

function serviceManager(user?:string) {
  if (user && (!/^[a-zA-Z_][a-zA-Z0-9_.-]*\$?$/.test(user) || process.getuid?.() !== 0))
    throw new Error("--service-user 需由 root 指定有效的服务账号");
  const args = user ? ["--user","--machine",user+"@.host"] : ["--user"];
  return (...cmd:string[]) => execFileSync("systemctl",[...args,...cmd],{encoding:"utf8",timeout:45000}).trim();
}

function probeCredentials(root:string, ctl:ReturnType<typeof serviceManager>) {
  const pid = ctl("show",unit,"-p","MainPID","--value");
  if (!/^[1-9]\d*$/.test(pid) || readlinkSync("/proc/"+pid+"/exe") !== realpathSync(join(root,"lib/node")))
    throw new Error("运行中的 tabanvil 用户服务与安装目录不匹配，请检查 --install-dir 和 --service-user");
  const env = readFileSync("/proc/"+pid+"/environ","utf8").split("\0");
  function dataPath(key:string) {
    const entry = env.find(value => value.startsWith(key+"="));
    if (!entry) throw new Error("服务缺少 "+key+" 配置");
    return realpathSync(entry.slice(key.length+1));
  }
  const config = dataPath("TABANVIL_CONFIG_DIR"), data = dataPath("TABANVIL_DATA_DIR");
  function keepOutsideInstallation(path:string) {
    const location = existsSync(path) ? realpathSync(path) : resolve(path);
    if (location === root || location.startsWith(root+sep)) {
      throw new Error("请先将配置、数据或项目移出安装目录：" + location);
    }
  }
  keepOutsideInstallation(config);
  keepOutsideInstallation(data);
  const db = new DatabaseSync(join(data,"workbench.sqlite"),{readOnly:true});
  try {
    for (const row of db.prepare("SELECT path FROM workspaces").iterate()) keepOutsideInstallation(String(row.path));
    const owner = db.prepare("SELECT settings FROM owner WHERE id=1").get();
    if (!owner) throw new Error("工作台尚未初始化");
    const key = readFileSync(join(config,"connections.key"));
    if (key.length !== 32) throw new Error("连接密钥损坏");
    return {settings:JSON.parse(String(owner.settings)) as Settings,key};
  } finally { db.close(); }
}

async function waitForHealth(probe:() => Promise<string|undefined>) {
  const deadline = Date.now()+20000;
  let problem;
  do {
    problem = await probe();
    if (!problem) return;
    await delay(300);
  } while (Date.now()<deadline);
  throw new Error("登录页验证失败：" + problem);
}

export async function upgrade(root:string, archive:string, options:{sha256?:string;user?:string}) {
  if (process.platform !== "linux") throw new Error("此升级命令适用于 Linux systemd 用户服务");
  if (!archive || !lstatSync(resolve(archive)).isFile()) throw new Error("请提供本地 tar.gz 安装包");
  if (options.sha256 && !/^[a-f0-9]{64}$/i.test(options.sha256)) throw new Error("SHA-256 需要 64 位十六进制摘要");
  if (!lstatSync(root).isDirectory()) throw new Error("请指定实际安装目录");
  root = realpathSync(root);
  const parent = dirname(root);
  const lock = openSync(parent,"r");
  let staging:string|undefined;
  let keepBackup = false;
  try {
    // flock attaches to the inherited open directory description until we close it.
    execFileSync("flock",["-n","-x","3"],{stdio:["ignore","ignore","pipe",lock]});
    const ctl = serviceManager(options.user);
    const signed = probeCredentials(root,ctl);
    const probe = () => probeService(signed.settings,signed.key);
    const currentProblem = await probe();
    if (currentProblem) throw new Error("当前工作台登录页验证失败：" + currentProblem);
    staging = mkdtempSync(join(parent,"."+basename(root)+"-upgrade-"));
    const snapshot = join(staging,"package.tar.gz");
    copyFileSync(resolve(archive),snapshot,constants.COPYFILE_FICLONE);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(snapshot)) hash.update(chunk);
    const digest = hash.digest("hex");
    if (options.sha256 && digest !== options.sha256.toLowerCase()) throw new Error("安装包 SHA-256 不匹配");
    const arch = {x64:"amd64",arm64:"arm64"}[process.arch as "x64"|"arm64"];
    if (!arch) throw new Error("此架构没有 Linux 安装包：" + process.arch);
    const target = "linux-"+arch, name = "tabanvil-"+target, next = join(staging,name);
    // The launcher runs with umask 077. Other service users need to read the installed files.
    execFileSync("/bin/sh",["-c",'umask 022; exec tar --extract --gzip --no-same-owner --no-same-permissions -f "$1" -C "$2" -- "$3"',"tar",snapshot,staging,name]);
    rmSync(snapshot);
    if (!lstatSync(next).isDirectory()) throw new Error("安装包缺少应用目录");
    const info = buildInfo(next);
    if (info.target !== target) throw new Error("安装包系统或 CPU 架构不符");
    for (const file of ["bin/tabanvil","lib/node","app/cli.cjs","app/backend.cjs","out/node/entry.js"]) {
      const path = realpathSync(join(next,file));
      if (!path.startsWith(next+sep)) throw new Error("安装包文件指向应用目录以外："+file);
      accessSync(path, file === "bin/tabanvil" || file === "lib/node" ? constants.X_OK : constants.R_OK);
    }
    // Every operation above is completed while the original service is still serving.
    const previous = join(staging,"previous");
    ctl("stop",unit);
    try {
      renameSync(root,previous);
      keepBackup = true;
      renameSync(next,root);
      ctl("start",unit);
      await waitForHealth(probe);
    } catch (error) {
      try {
        if (existsSync(previous)) {
          ctl("stop",unit);
          if (existsSync(root)) renameSync(root,join(staging,"failed"));
          renameSync(previous,root);
          keepBackup = false;
        }
        ctl("reset-failed",unit);
        ctl("start",unit);
        await waitForHealth(probe);
      } catch (recovery) {
        keepBackup = true;
        throw new Error("升级失败：" + describe(error) + "；旧版恢复失败：" + describe(recovery) + "。请检查 " + root + " 和 " + staging);
      }
      throw new Error("升级失败，已恢复旧版且登录页验证通过：" + describe(error));
    }
    return versionText(info)+"\n安装包 SHA-256 "+digest+"\n旧版已保存在 "+previous;
  } finally {
    try { if (staging && !keepBackup) rmSync(staging,{recursive:true,force:true}); }
    finally { closeSync(lock); }
  }
}
