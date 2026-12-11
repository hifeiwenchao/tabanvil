import express from "express";
import { randomBytes } from "node:crypto";
import {spawn} from "node:child_process";
import {createServer} from "node:net";
import {once} from "node:events";
import {readdir, realpath, stat} from "node:fs/promises";
import {homedir} from "node:os";
import {dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import { html,page } from "./pages";
import { accessAddresses } from "./addresses";
import { settingsFrom } from "./settings";
import { State, workspacePath, type Settings } from "./state";

export function openBrowser(url:string){
  if(process.env.TABANVIL_NO_BROWSER==="1") return;
  const command=process.platform==="darwin"?"open":process.platform==="win32"?"rundll32.exe":"xdg-open";
  const args=process.platform==="win32"?["url.dll,FileProtocolHandler",url]:[url];
  const child=spawn(command,args,{detached:true,stdio:"ignore",windowsHide:true});
  child.on("error",()=>{}); child.unref();
}

function insideInstallation(folder: string, root: string) {
  const path = relative(root, folder);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

async function childDirectories(folder: string) {
  const entries = await readdir(folder, {withFileTypes: true});
  const children: {name: string; path: string}[] = [];
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory() || (entry.isSymbolicLink() && await stat(path).then(s => s.isDirectory(), () => false))) {
      children.push({name: entry.name, path});
    }
  }
  return children.sort((a, b) => a.name.localeCompare(b.name));
}

const pickerScript = `
const folder = document.querySelector('[name=folder]');
const selected = document.querySelector('#selected');
const dialog = document.querySelector('#picker');
const pathText = document.querySelector('#current');
const directories = document.querySelector('#directories');
const message = document.querySelector('#browse-message');
const installNotice = document.querySelector('#install-notice');
const seenInstall = document.querySelector('[name=seenInstall]');
let current;
let latest = 0;
function showSelection(path, isInstallation) {
  folder.value = path;
  selected.textContent = path;
  installNotice.textContent = '所选目录位于 tabanvil 安装目录中，请确认后再继续。';
  installNotice.hidden = !isInstallation;
  seenInstall.value = isInstallation ? path : '';
}
folder.addEventListener('input', () => showSelection(folder.value, false));
async function resolveSelection() {
  const value = folder.value;
  if (!value) return;
  const url = new URL(location.href);
  url.searchParams.set('resolve', value);
  try {
    const response = await fetch(url);
    if (!response.ok) return;
    const data = await response.json();
    if (folder.value === value) showSelection(data.folder, data.installation);
  } catch { /* The setup form also validates the submitted path on the server. */ }
}
folder.addEventListener('change', resolveSelection);
async function browse(path) {
  const request = ++latest;
  current = undefined;
  directories.replaceChildren();
  pathText.textContent = '';
  document.querySelector('#parent').disabled = true;
  document.querySelector('#use-folder').disabled = true;
  message.textContent = '正在读取目录…';
  try {
    const url = new URL(location.href);
    url.searchParams.set('browse', path);
    const response = await fetch(url);
    const data = await response.json();
    if (request !== latest) return;
    if (!response.ok) throw new Error(data.error);
    current = data;
    pathText.textContent = data.folder;
    message.textContent = data.installation ? '此目录位于 tabanvil 安装目录中，请确认项目位置。' : '';
    directories.replaceChildren(...data.children.map(child => {
      const option = document.createElement('option');
      option.value = child.path;
      option.textContent = child.name;
      return option;
    }));
    document.querySelector('#parent').disabled = !data.parent;
    document.querySelector('#use-folder').disabled = false;
  } catch (error) {
    if (request !== latest) return;
    message.textContent = error.message;
  }
}
document.querySelector('#browse').onclick = () => {
  dialog.showModal();
  browse(folder.value || folder.dataset.start);
};
document.querySelector('#home').onclick = () => browse('');
document.querySelector('#parent').onclick = () => browse(current.parent);
document.querySelector('#enter').onclick = () => { if (directories.value) browse(directories.value); };
directories.ondblclick = () => { if (directories.value) browse(directories.value); };
directories.onkeydown = event => {
  if (event.key === 'Enter' && directories.value) { event.preventDefault(); browse(directories.value); }
};
document.querySelector('#use-folder').onclick = () => {
  showSelection(current.folder, current.installation);
  dialog.close();
};
document.querySelector('#cancel').onclick = () => dialog.close();`;

async function checkPort(settings: Settings) {
  const socket = createServer();
  try {
    socket.listen({host:settings.host, port:settings.port, exclusive:true});
    await once(socket,"listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Error("端口 " + settings.port + " 已被占用，请更换端口后重试");
    throw error;
  } finally {
    if (socket.listening) await new Promise<void>(resolve => socket.close(() => resolve()));
  }
}

export async function firstRun(state: State, input: Parameters<typeof settingsFrom>[0],
    start: (settings: Settings, background: boolean) => Promise<string | void>, installRoot = resolve(__dirname,"..")) {
  const initial = settingsFrom(input);
  let saved: {background:boolean; port:number} | undefined;
  let submitting = false;
  const installation = await realpath(installRoot);
  const cwd = await realpath(process.cwd());
  const startedInInstall = insideInstallation(cwd, installation);
  const app=express();
  const secret=randomBytes(32).toString("hex");
  const server=app.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address=server.address();
  if(!address||typeof address==="string") throw new Error("初始化页面启动失败");
  const origin="http://127.0.0.1:"+address.port;
  const url=origin+"/setup/"+secret;
  app.use((req,res,next)=>{
    const nonce = res.locals.nonce = randomBytes(18).toString("base64");
    res.set({"Cache-Control":"no-store","Referrer-Policy":"strict-origin","Content-Security-Policy":`default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`});
    if(req.headers.host!==new URL(origin).host || req.path!=="/setup/"+secret || (req.method==="POST" && req.headers.origin!==origin)){res.sendStatus(403);return;}
    next();
  });
  function render(nonce:string, folder = startedInInstall ? "" : cwd, port = String(saved?.port ?? initial.port), background = false, message = "", installationSelected = false) {
    const portInput = `<label>端口<input name="port" type="number" value="${html(port)}" min="1" max="65535" required></label>`;
    if (saved) return page("重新启动工作台", `<form method="post"><p>项目与密码已保存。请检查端口或终端日志，然后重新启动。</p><p role="alert">${html(message)}</p>${portInput}<button>重新启动</button></form>`);
    return page("设置开发工作台",`<form method="post"><label>开发机工作目录<input name="folder" required value="${html(folder)}" data-start="${html(homedir())}"></label>
    <button type="button" id="browse">浏览开发机目录</button><p style="overflow-wrap:anywhere">所选目录：<output id="selected">${html(folder)}</output></p>
    <p id="install-notice" role="alert"${installationSelected || (startedInInstall && !folder) ? "" : " hidden"}>${startedInInstall && !folder ? "当前从 tabanvil 安装目录启动，请选择项目目录。" : "所选目录位于 tabanvil 安装目录中，请确认后再继续。"}</p>
    <input type="hidden" name="seenInstall" value="${installationSelected ? html(folder) : ""}">
    <label>工作台密码<input type="password" autocomplete="new-password" name="password" minlength="6" maxlength="1024" required></label>
    ${portInput}
    <label><input style="width:auto" type="checkbox" name="background" value="yes"${background ? " checked" : ""}> 注册后台服务，随当前用户登录启动</label>
    <p>监听地址：${html(initial.host)}。${initial.origin.startsWith("http:") ? "HTTP 使用明文连接。" : "浏览器通过 HTTPS 访问。"}</p>${message?`<p role="alert">${html(message)}</p>`:""}<button>初始化并启动</button></form>
    <dialog id="picker" aria-labelledby="picker-title" style="max-width:min(32rem,95vw);width:100%"><h2 id="picker-title">浏览开发机目录</h2>
    <p id="current" style="overflow-wrap:anywhere"></p><button id="home">用户主目录</button><button id="parent" disabled>上一级</button>
    <label>子目录<select id="directories" size="7"></select></label><button id="enter">打开所选子目录</button><p id="browse-message" role="status"></p>
    <button id="use-folder" disabled>使用当前目录</button><button id="cancel">取消</button></dialog><script nonce="${nonce}">${pickerScript}</script>`);
  }
  app.get("/setup/:token",async(req,res)=>{
    const target = req.query.browse ?? req.query.resolve;
    if (target === undefined) { res.send(render(res.locals.nonce)); return; }
    if (typeof target !== "string") { res.status(400).json({error:"请输入目录路径"}); return; }
    try {
      const folder = await realpath(target || homedir());
      if (req.query.browse === undefined) {
        if (!(await stat(folder)).isDirectory()) throw new Error("工作目录不存在");
        res.json({folder, installation: insideInstallation(folder, installation)}); return;
      }
      const parent = dirname(folder);
      res.json({folder, parent: parent === folder ? null : parent, children: await childDirectories(folder), installation: insideInstallation(folder, installation)});
    } catch {
      res.status(400).json({error:"无法读取此目录，请检查路径和访问权限。"});
    }
  });
  const done=new Promise<boolean>(resolveDone=>{
    app.post("/setup/:token",express.urlencoded({extended:false,limit:"32kb"}),async(req,res)=>{
      const {folder, port, background: service, seenInstall, password} = req.body || {};
      const background = saved?.background ?? (service === "yes");
      if (submitting) { res.status(409).send(page("正在启动工作台","<p>请等待当前启动操作完成。</p>")); return; }
      submitting = true;
      try {
        if (typeof port !== "string" || !/^\d+$/.test(port)) throw new Error("请输入有效端口");
        const settings = settingsFrom({...input, port});
        if (!saved) {
          if (typeof folder !== "string" || typeof password !== "string") throw new Error("请填写工作目录和密码");
          const selected = workspacePath(folder);
          if (!isAbsolute(folder) || (insideInstallation(selected, installation) && seenInstall !== selected)) {
            res.status(400).send(render(res.locals.nonce, selected, port, background, "请确认完整工作目录后提交", insideInstallation(selected, installation))); return;
          }
          await checkPort(settings);
          await state.init(password, selected, settings);
          saved = {background,port:settings.port};
        } else {
          if (saved.port !== settings.port || !background) await checkPort(settings);
          state.db.prepare("UPDATE owner SET settings=? WHERE id=1").run(JSON.stringify(settings));
          saved.port = settings.port;
        }
        const startup = await start(settings,background);
        const links = accessAddresses(settings).map(({label,url}) => `<p>${html(label)}：<a href="${html(url)}">${html(url)}</a></p>`).join("");
        res.send(page(background ? "后台工作台已就绪" : "工作台已就绪", (startup ? `<p>${html(startup)}</p>` : "") + links));
        resolveDone(background);
      } catch (error) {
        res.status(saved ? 503 : 400).send(render(res.locals.nonce, typeof folder === "string" ? folder : undefined,
          typeof port === "string" ? port : undefined, background, error instanceof Error ? error.message : "启动失败"));
      } finally { submitting = false; }
    });
  });
  console.log("在开发机浏览器完成首次设置："+url);
  openBrowser(url);
  try {return await done;} finally {server.close();server.closeIdleConnections();}
}
