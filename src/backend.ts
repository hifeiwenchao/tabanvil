import express, {type Express, type NextFunction, type Request, type Response} from "express";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { type Socket } from "node:net";
import { State, workspacePath } from "./state";
import { mountConnections } from "./connections";
import { MysqlEditorSessions } from "./drivers-mysql";
import { cachedGitStatus, listWorkspaces, rememberWorkspace } from "./workspaces";
import { localTarget, loginPage, page } from "./pages";

import {serviceProof} from "./service-health";

const COOKIE = "tabanvil_session";
// Use the configured public scheme (including TLS termination by a configured gateway).
// Accept only an HTTP authority, so paths, credentials and forwarded headers cannot change the origin.
export function browserOrigin(host: string | undefined, publicURL: URL, autoOrigin: boolean) {
  if (!host || !/^(?:[a-z0-9._-]+|\[[0-9a-f:.]+\])(?::[0-9]+)?$/i.test(host)) return;
  try {
    const url = new URL(publicURL.protocol + "//" + host);
    if (autoOrigin || url.origin === publicURL.origin) return url.origin;
  } catch { /* Malformed IPv6 address or port. */ }
}

function cookie(req: Request) {
  return (req.headers.cookie || "").split(/;\s*/).find(s=>s.startsWith(COOKIE+"="))?.slice(COOKIE.length+1) || "";
}
function mountAPI(app:Express, state:State, sessions:MysqlEditorSessions) {
  app.use("/api",express.json({limit:"2mb"}));
  app.get("/api/workspaces",async (_req,res,next)=>{
    try {res.json(await listWorkspaces(state));} catch(error){next(error);}
  });
  app.get("/api/workspaces/git",async (req,res)=>{
    const path=req.query.path;
    if(typeof path!=="string" || !state.db.prepare("SELECT 1 FROM workspaces WHERE path=?").get(path)){
      res.status(404).json({detail:"找不到该项目"}); return;
    }
    res.json(await cachedGitStatus(path));
  });
  app.post("/api/workspaces",(req,res)=>{
    try {
      const path=workspacePath(req.body.path);
      state.db.prepare("INSERT OR IGNORE INTO workspaces(path) VALUES (?)").run(path);
      res.json({path});
    } catch {res.status(400).json({detail:"请输入开发机上已有的目录路径"});}
  });
  mountConnections(app,state.db,state.key(),sessions);
  app.use("/api",(error:unknown,_req:Request,res:Response,_next:NextFunction)=>{
    res.status(400).json({detail:"请求失败，请检查连接设置或输入参数"});
  });
}

// Installed before code-server's HTTP and WebSocket routes by the source patch.
export async function install(app: Express, ws: Express) {
  const state=new State();
  const settings=state.settings();
  if(!settings) throw new Error("请先通过 tabanvil 启动器完成首次设置");
  const origin=process.env.TABANVIL_PUBLIC_ORIGIN || settings.origin;
  const publicURL=new URL(origin);
  const autoOrigin = process.env.TABANVIL_AUTO_ORIGIN === "1";
  const sockets=new Map<string,Set<Socket>>();
  function disconnect(token:string){
    for(const socket of sockets.get(token) || []) socket.destroy();
    sockets.delete(token);
  }
  const expiry=setInterval(()=>{
    for(const token of sockets.keys()) if(!state.valid(token)) disconnect(token);
  },5000);
  expiry.unref();
  const secret=randomBytes(32).toString("hex");
  const privateApp=express();
  privateApp.use((req,res,next)=>{
    const auth=Buffer.from(req.headers.authorization||"");
    const expected=Buffer.from("Bearer "+secret);
    if(auth.length!==expected.length || !timingSafeEqual(auth,expected)){res.sendStatus(401);return;}
    next();
  });
  const sessions = new MysqlEditorSessions();
  mountAPI(privateApp,state,sessions);
  const internal=await new Promise<import("node:http").Server>((resolve,reject)=>{
    const server=privateApp.listen(0,"127.0.0.1",()=>resolve(server));
    server.once("error",reject);
  });
  const address=internal.address();
  if(!address || typeof address==="string") throw new Error("无法启动扩展服务");
  process.env.TABANVIL_INTERNAL_ORIGIN="http://127.0.0.1:"+address.port;
  process.env.TABANVIL_EXTENSION_TOKEN=secret;
  process.env.TABANVIL_PUBLIC_ORIGIN=origin;
  internal.unref();
  app.use((req,res,next)=>{
    const origin = browserOrigin(req.headers.host, publicURL, autoOrigin);
    if (!origin) {res.sendStatus(400);return;}
    res.locals.browserOrigin = origin;
    if(!["GET","HEAD","OPTIONS"].includes(req.method) && req.headers.origin!==origin){res.sendStatus(403);return;}
    if(req.path.startsWith("/tabanvil/") || req.path.startsWith("/api/")) res.set("Cache-Control","no-store");
    if(req.path==="/tabanvil/login" && ["POST","GET"].includes(req.method)){ next(); return; }
    if(!state.valid(cookie(req))){
      if(req.method==="GET" && (req.headers["sec-fetch-mode"]==="navigate" || req.accepts(["html","json"])==="html") && !req.path.startsWith("/api/")){
        res.set("Cache-Control","no-store").redirect(303,"/tabanvil/login?next="+encodeURIComponent(localTarget(req.originalUrl,origin)));
      } else res.status(401).json({detail:"请登录工作台"});
      return;
    }
    if(req.path==="/" && req.method==="GET" && typeof req.query.folder==="string"){
      const folder=req.query.folder;
      res.once("finish",()=>{ if(res.statusCode===200) rememberWorkspace(state,folder); });
    }
    next();
  });
  const probeKey = state.key();
  const probeScope = process.env.TABANVIL_MANAGED === "1" ? "managed" : process.env.TABANVIL_SETUP_INSTANCE;
  app.get("/tabanvil/login",(req,res)=>{
    const challenge = req.get("X-Tabanvil-Challenge");
    if (probeScope && challenge && /^[0-9a-f]{32}$/.test(challenge)) {
      res.set("X-Tabanvil-Proof", serviceProof(probeKey, challenge, probeScope));
    }
    res.send(loginPage(localTarget(req.query.next,res.locals.browserOrigin)));
  });
  let failures:number[]=[];
  let verifying=false;
  app.post("/tabanvil/login",express.urlencoded({extended:false,limit:"8kb"}),async(req,res,next)=>{
    const target=localTarget(req.body?.next,res.locals.browserOrigin);
    failures=failures.filter(ts=>ts>Date.now()-60000);
    if(verifying || failures.length>=10){res.status(429).send(loginPage(target,"登录过于频繁，请稍后重试"));return;}
    verifying=true;
    try{
      const token=await state.login(req.body?.password);
      if(!token){failures.push(Date.now());res.status(401).send(loginPage(target,"密码有误"));return;}
      failures=[];
      res.cookie(COOKIE,token,{httpOnly:true,secure:publicURL.protocol==="https:",sameSite:"strict",maxAge:43200000,path:"/"});
      res.redirect(303,target);
    }catch(error){next(error);}finally{verifying=false;}
  });
  app.get("/logout",(_req,res)=>res.redirect(303,"/tabanvil/logout"));
  app.get("/tabanvil/logout",(_req,res)=>res.send(page("退出工作台",'<form method="post"><button>退出登录</button></form>')));
  app.post("/tabanvil/logout",(req,res)=>{
    const token=cookie(req);
    state.revoke(token); disconnect(token);
    res.clearCookie(COOKIE,{path:"/"}).redirect(303,"/tabanvil/login");
  });
  mountAPI(app,state,sessions);
  ws.use((request:Request,_res:Response,next:NextFunction)=>{
    const req=request as Request & {ws:Socket};
    const token=cookie(req);
    const origin = browserOrigin(req.headers.host, publicURL, autoOrigin);
    if(!origin || req.headers.origin!==origin || !state.valid(token)){
      req.ws.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
    }
    const group=sockets.get(token) || new Set<Socket>();
    sockets.set(token,group); group.add(req.ws);
    req.ws.once("close",()=>{group.delete(req.ws); if(!group.size) sockets.delete(token);});
    next();
  });
}
