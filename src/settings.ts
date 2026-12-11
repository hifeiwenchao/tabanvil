import {isIP} from "node:net";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {defaults, type Settings} from "./state";

export function loopback(host:string) {
  return host==="localhost" || host==="::1" || (isIP(host)===4 && host.startsWith("127."));
}
export function settingsFrom(input:{origin?:string;host?:string;port?:string;cert?:string;key?:string;allowHttp?:boolean}, previous:Settings=defaults):Settings {
  const automatic = !input.origin && previous.autoOrigin === true;
  const url=new URL(input.origin || previous.origin);
  if(!["http:","https:"].includes(url.protocol) || url.username || url.password || url.pathname!=="/" || url.search || url.hash) throw new Error("origin 需要完整的 HTTP 或 HTTPS 地址和可选端口");
  const browserHost=url.hostname.replace(/^\[|\]$/g,"");
  if(["0.0.0.0","::"].includes(browserHost)) throw new Error("浏览器地址应使用开发机的实际地址");
  const host=input.host || (input.origin ? browserHost : previous.host);
  const port=Number(input.port || (input.origin ? url.port || (url.protocol==="https:"?443:80) : previous.port));
  if(!Number.isInteger(port)||port<1||port>65535) throw new Error("端口需要在 1–65535 之间");
  if (automatic) {
    url.protocol = input.cert || previous.cert ? "https:" : "http:";
    url.hostname = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : isIP(host) === 6 ? "[" + host + "]" : host;
    url.port = String(port);
  }
  const cert=input.cert || previous.cert, key=input.key || previous.key;
  if(Boolean(cert)!==Boolean(key)) throw new Error("证书和私钥需要一起指定");
  if(cert && key){if(url.protocol!=="https:") throw new Error("证书需要 HTTPS 地址");readFileSync(cert);readFileSync(key);}
  if(url.protocol==="https:" && !cert && !loopback(host)) throw new Error("直接监听 HTTPS 需要证书和私钥。通过 HTTPS 网关访问时请监听回环地址");
  const sameHttpEndpoint = url.origin === previous.origin && host === previous.host && port === previous.port;
  if(!automatic && url.protocol==="http:" && (!loopback(browserHost)||!loopback(host)) && !input.allowHttp && !sameHttpEndpoint) throw new Error("远程 HTTP 需要显式启用 --allow-http");
  return {autoOrigin:automatic,origin:url.origin,host,port,cert:cert?resolve(cert):undefined,key:key?resolve(key):undefined};
}
