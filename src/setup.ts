import express from "express";
import { randomBytes } from "node:crypto";
import {networkInterfaces} from "node:os";
import {spawn} from "node:child_process";
import {once} from "node:events";
import { html,page } from "./pages";
import { settingsFrom } from "./settings";
import { State } from "./state";

export function openBrowser(url:string){
  if(process.env.TABANVIL_NO_BROWSER==="1") return;
  const command=process.platform==="darwin"?"open":process.platform==="win32"?"rundll32.exe":"xdg-open";
  const args=process.platform==="win32"?["url.dll,FileProtocolHandler",url]:[url];
  const child=spawn(command,args,{detached:true,stdio:"ignore",windowsHide:true});
  child.on("error",()=>{}); child.unref();
}
export async function firstRun(state:State, installService: () => Promise<string | undefined>) {
  const app=express();
  const secret=randomBytes(32).toString("hex");
  const hosts=["127.0.0.1",...new Set(Object.values(networkInterfaces()).flat().filter(n=>n && !n.internal && n.family==="IPv4").map(n=>n!.address))];
  const server=app.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address=server.address();
  if(!address||typeof address==="string") throw new Error("初始化页面启动失败");
  const origin="http://127.0.0.1:"+address.port;
  const url=origin+"/setup/"+secret;
  app.use((req,res,next)=>{
    res.set({"Cache-Control":"no-store","Referrer-Policy":"strict-origin","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"});
    if(req.headers.host!==new URL(origin).host || req.path!=="/setup/"+secret || (req.method==="POST" && req.headers.origin!==origin)){res.sendStatus(403);return;}
    next();
  });
  const render=(message="")=>page("设置开发工作台",`<form method="post"><label>开发机工作目录<input name="folder" required value="${html(process.cwd())}"></label>
  <label>工作台密码<input type="password" autocomplete="new-password" name="password" minlength="12" maxlength="1024" required></label>
  <label>访问地址<select name="host">${hosts.map((ip,i)=>`<option value="${ip}">${i?"公司内网 HTTP":"仅本机"} · ${ip}</option>`).join("")}</select></label>
  <label>端口<input name="port" type="number" value="8765" min="1" max="65535" required></label>
  <label><input style="width:auto" type="checkbox" name="background" value="yes"> 注册后台服务，随当前用户登录启动</label>
  <p>内网 HTTP 使用明文连接。</p>${message?`<p role="alert">${html(message)}</p>`:""}<button>初始化并启动</button></form>`);
  app.get("/setup/:token",(_req,res)=>res.send(render()));
  const done=new Promise<boolean>(resolve=>{
    app.post("/setup/:token",express.urlencoded({extended:false,limit:"8kb"}),async(req,res)=>{
      try{
        if(!hosts.includes(req.body.host)) throw new Error("请选择开发机的地址");
        const settings=settingsFrom({origin:"http://"+req.body.host+":"+req.body.port,allowHttp:true});
        await state.init(req.body.password,req.body.folder,settings);
        const background = req.body.background === "yes";
        if (background) {
          try {
            const startup = await installService();
            res.send(page("后台工作台已就绪", `<p>${html(startup || "")}</p><a href="${html(settings.origin)}">进入工作台</a>`));
          } catch (error) {
            const message = error instanceof Error ? error.message : "服务注册失败";
            console.error(message);
            process.exitCode = 1;
            res.status(503).send(page("配置已保存，后台服务启动失败", `<pre>${html(message)}</pre><p>处理提示的问题后，在安装目录再次运行 <code>tabanvil service install</code>。</p>`));
          }
          resolve(true);
          return;
        }
        res.send(page("工作台已配置",`<a href="${html(settings.origin)}">进入 ${html(settings.origin)}</a>`));
        resolve(false);
      }catch(error){res.status(400).send(render(error instanceof Error?error.message:"设置失败"));}
    });
  });
  console.log("在开发机浏览器完成首次设置："+url);
  openBrowser(url);
  try {return await done;} finally {server.close();server.closeIdleConnections();}
}
