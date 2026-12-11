import { addressLines } from "./addresses";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { platformService } from "./service-platforms";
import { probeService } from "./service-health";
import { directories, State } from "./state";

const unit = "tabanvil.service";
const marker = "# Managed by tabanvil service install";

function systemctl(...args: string[]) {
  execFileSync("systemctl", ["--user", ...args], { stdio: "inherit" });
}

function quote(value: string) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("systemd 路径中含有控制字符");
  return '"' + value.replace(/["\\]/g, "\\$&").replace(/%/g, "%%") + '"';
}

type Action = "status" | "install" | "uninstall";
function output(command: string, args: string[]) {
  return execFileSync(command, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore","pipe","pipe"] }).trim();
}
function linuxService(action: Action, root: string, paths: ReturnType<typeof directories>) {
  const startup = (() => {
    try {
      const linger = output("loginctl", ["show-user", String(process.getuid!()), "-p", "Linger", "--value"]);
      return linger === "yes" ? "已启用 linger，开机即可启动" : "随用户登录启动";
    } catch { return "随用户登录启动（linger 状态未知）"; }
  })();
  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
  const file = join(dir, unit);
  const existing = existsSync(file);
  if (existing && !readFileSync(file, "utf8").startsWith(marker + "\n")) {
    throw new Error("请先备份并移走已有的自定义服务文件：" + file);
  }
  if (action === "status") {
    if (!existing) return { running: false, startup, detail: "用户服务未安装" };
    const info = output("systemctl", ["--user","show",unit,"-p","ActiveState","-p","Result","-p","ExecMainStatus","-p","UnitFileState"]);
    let detail = info;
    if (!info.includes("ActiveState=active\n") && !info.endsWith("ActiveState=active")) {
      try {
        const journal = output("journalctl", ["--user","-u",unit,"-n","25","--no-pager","-o","cat"]);
        const errors = journal.split("\n").filter(line => /error|failed|EADDRINUSE|拒绝|失败/i.test(line));
        if (errors.length) detail += "\n" + errors.slice(-3).join("\n");
      } catch { /* The manager status is available even without a journal. */ }
    }
    return { running: info.split("\n").includes("ActiveState=active"), startup, detail };
  }
  if (action === "uninstall") {
    if (existing) {
      systemctl("disable", "--now", unit);
      rmSync(file);
      systemctl("daemon-reload");
    }
    return { running: false, startup, detail: "用户服务已移除" };
  }

  const launcher = join(root, "bin", "tabanvil");
  accessSync(launcher, constants.X_OK);
  const template = readFileSync(join(root, "app", "tabanvil.service.in"), "utf8");
  const fields = new Map([
    ["@LAUNCHER@", quote(launcher)],
    ["@CONFIG@", quote("TABANVIL_CONFIG_DIR=" + paths.config)],
    ["@DATA@", quote("TABANVIL_DATA_DIR=" + paths.data)],
  ]);
  const content = marker + "\n" + template.replace(/@(?:LAUNCHER|CONFIG|DATA)@/g, key => fields.get(key)!);
  mkdirSync(dir, { recursive: true });
  const temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  systemctl("daemon-reload");
  systemctl("enable", unit);
  systemctl("restart", unit);
  return { running: true, startup, detail: "systemd 用户服务已启用" };
}
export async function manageService(action: string | undefined, root: string) {
  if (action !== "install" && action !== "status" && action !== "uninstall") {
    throw new Error("用法：tabanvil service install | status | uninstall");
  }
  const paths = directories();
  const service = process.platform === "linux" ? linuxService : platformService;
  if (action === "uninstall") {
    console.log(service(action, root, paths).detail);
    return;
  }
  const state = new State(paths);
  try {
    const settings = state.settings();
    if (!settings) throw new Error("工作台尚未初始化，请先运行 tabanvil 或 tabanvil init --workspace 项目目录");
    const key = state.key();
    if (action === "install") service("install", root, paths);
    const end = Date.now() + (action === "install" ? 20000 : 0);
    let problem: string | undefined;
    do {
      problem = await probeService(settings, key);
      if (!problem || Date.now() >= end) break;
      await delay(400);
    } while (true);
    const status = service("status", root, paths);
    const message = [
      status.detail, "启动方式：" + status.startup,
      "监听地址：" + settings.host + "  端口：" + settings.port,
      ...addressLines(settings),
      problem ? "登录页探测失败：" + problem : "后台工作台登录页可访问",
    ].join("\n");
    if (problem || !status.running) throw new Error(message);
    console.log(message);
    return status.startup;
  } finally { state.db.close(); }
}
