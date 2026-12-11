import {readFileSync} from "node:fs";
import {join} from "node:path";

export interface BuildInfo {commit:string; target:string; dirty:boolean}
export function buildInfo(root:string):BuildInfo {
  const info = JSON.parse(readFileSync(join(root,"app/build.json"),"utf8"));
  if (info.name !== "tabanvil" || !/^[a-f0-9]{40}$/.test(info.commit) ||
      typeof info.target !== "string" || typeof info.dirty !== "boolean") throw new Error("无效的 tabanvil 构建信息");
  return info;
}
export function versionText(info:BuildInfo) {
  return "tabanvil " + info.commit + (info.dirty ? "（含本地改动）" : "") + " " + info.target;
}
