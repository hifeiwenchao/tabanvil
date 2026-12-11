import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { State } from "./state";

const unit = "tabanvil.service";
const marker = "# Managed by tabanvil service install";

function systemctl(...args: string[]) {
  execFileSync("systemctl", ["--user", ...args], { stdio: "inherit" });
}

function quote(value: string) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("systemd 路径中含有控制字符");
  return '"' + value.replace(/["\\]/g, "\\$&").replace(/%/g, "%%") + '"';
}

export function manageService(action: string | undefined, root: string) {
  if (process.platform !== "linux") throw new Error("systemd 用户服务需要 Linux");
  if (action !== "install" && action !== "uninstall") throw new Error("用法：tabanvil service install | uninstall");

  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
  const file = join(dir, unit);
  const existing = existsSync(file);
  if (existing && !readFileSync(file, "utf8").startsWith(marker + "\n")) {
    throw new Error("请先备份并移走已有的自定义服务文件：" + file);
  }
  if (action === "uninstall") {
    if (existing) {
      systemctl("disable", "--now", unit);
      rmSync(file);
      systemctl("daemon-reload");
    }
    console.log("用户服务已移除");
    return;
  }

  const launcher = join(root, "bin", "tabanvil");
  accessSync(launcher, constants.X_OK);
  const template = readFileSync(join(root, "app", "tabanvil.service.in"), "utf8");
  const state = new State();
  try {
    const settings = state.settings();
    if (!settings) throw new Error("请先运行 tabanvil init --workspace 项目目录 完成初始化");
    const fields = new Map([
      ["@LAUNCHER@", quote(launcher)],
      ["@CONFIG@", quote("TABANVIL_CONFIG_DIR=" + state.paths.config)],
      ["@DATA@", quote("TABANVIL_DATA_DIR=" + state.paths.data)],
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
    console.log("用户服务已启用，访问地址：" + settings.origin);
  } finally {
    state.db.close();
  }
}
