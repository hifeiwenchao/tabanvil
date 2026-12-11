export function html(value: string) {
  return value.replace(/[&<>"']/g, char => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[char]!);
}
export function page(title:string, body:string) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${html(title)} · tabanvil</title><style>
:root{font-family:system-ui,sans-serif;color:#172b26;background:#eef3f0}*{box-sizing:border-box}body{margin:0}header{padding:20px 6vw;border-bottom:1px solid #ccd8d0;font-weight:750;letter-spacing:.02em}main{margin:8vh auto;max-width:31rem;padding:28px;background:white;border:1px solid #cbd8ce;border-radius:12px}h1{margin:0 0 22px;font-size:24px}label{display:block;margin:14px 0}input,select,button{font:inherit;width:100%;padding:.7rem;margin-top:5px;border-radius:5px;border:1px solid #a2b4aa}button{background:#185d47;color:white;border:0;cursor:pointer}p{line-height:1.5}a{color:#185d47}
</style></head><body><header>tabanvil</header><main><h1>${html(title)}</h1>${body}</main></body></html>`;
}
export function localTarget(value:unknown, origin:string) {
  if(typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || /[\\\r\n]/.test(value)) return "/";
  try {
    const target=new URL(value,origin);
    if(target.origin!==origin || target.pathname.startsWith("/tabanvil/")) return "/";
    return target.pathname+target.search+target.hash;
  } catch { return "/"; }
}
export function loginPage(target:string, message="") {
  return page("登录开发工作台",`<form method="post" action="/tabanvil/login"><input type="hidden" name="next" value="${html(target)}">
  <label>工作台密码<input type="password" name="password" autocomplete="current-password" required autofocus maxlength="1024"></label>
  ${message?`<p role="alert">${html(message)}</p>`:""}<button>登录并打开工作台</button></form>`);
}
