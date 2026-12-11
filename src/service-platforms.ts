import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

type Action = "install" | "status" | "uninstall";
type Paths = { config: string; data: string };
type ServiceInfo = { running: boolean; detail: string; startup: string };
const startup = "当前开发账号登录后启动，锁屏期间继续运行";
const managed = "Managed by tabanvil service install";

function xml(value: string) {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)) throw new Error("LaunchAgent 路径中包含无效控制字符");
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function recentError(log: string) {
  if (!existsSync(log)) return "";
  const fd = openSync(log, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 16384));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const bom = Buffer.alloc(2);
    readSync(fd, bom, 0, 2, 0);
    const encoding = bom[0] === 0xff && bom[1] === 0xfe ? "utf16le" : "utf8";
    const errors = buffer.toString(encoding).split(/\r?\n/).filter(line => /error|failed|EADDRINUSE|拒绝|失败/i.test(line));
    return errors.length ? "\n" + errors.at(-1)!.slice(0, 600) : "";
  } finally { closeSync(fd); }
}

export function macServiceLauncher(root: string) {
  const bundled = join(root, "bin", "tabanvil");
  accessSync(bundled, constants.X_OK);
  const marker = join(root, "app", "service-launcher-path");
  if (!existsSync(marker)) return bundled;
  const launcher = readFileSync(marker, "utf8").replace(/\r?\n$/, "");
  if (!isAbsolute(launcher) || realpathSync(launcher) !== realpathSync(bundled)) {
    throw new Error("Homebrew 服务启动路径未指向当前安装：" + launcher);
  }
  return launcher;
}

function macService(action: Action, root: string, paths: Paths): ServiceInfo {
  const label = "io.github.hifeiwenchao.tabanvil";
  const domain = "gui/" + process.getuid!();
  const target = domain + "/" + label;
  const dir = join(homedir(), "Library", "LaunchAgents");
  const file = join(dir, label + ".plist");
  const log = join(paths.data, "service.log");
  const marker = "<!-- " + managed + " -->";
  const exists = existsSync(file);
  if (exists && !readFileSync(file, "utf8").includes(marker)) throw new Error("请先备份并移走已有自定义 LaunchAgent：" + file);

  function launchctl(args: string[], allowMissing = false) {
    const result = spawnSync("/bin/launchctl", args, { encoding: "utf8", timeout: 15000 });
    if (result.error) throw result.error;
    if (result.status === 0) return result.stdout;
    if (allowMissing && /could not find service|no such process/i.test(result.stderr)) return "";
    throw new Error("launchctl " + args[0] + " 失败：" + (result.stderr.trim() || result.status));
  }

  let info = launchctl(["print", target], true);
  if (info && (!exists || !info.includes("path = " + realpathSync(file) + "\n"))) throw new Error("已有同名 LaunchAgent，请检查 " + target);
  if (action === "uninstall") {
    if (info) launchctl(["bootout", target]);
    if (exists) rmSync(file);
    return { running: false, detail: "用户服务已移除", startup: "未注册" };
  }
  if (action === "install") {
    const launcher = macServiceLauncher(root);
    const content = `<?xml version="1.0" encoding="UTF-8"?>
${marker}
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(launcher)}</string><string>serve</string><string>--managed</string></array>
<key>EnvironmentVariables</key><dict>
<key>TABANVIL_CONFIG_DIR</key><string>${xml(paths.config)}</string>
<key>TABANVIL_DATA_DIR</key><string>${xml(paths.data)}</string>
</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>StandardOutPath</key><string>${xml(log)}</string>
<key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
    mkdirSync(dir, { recursive: true });
    const temp = file + "." + randomUUID();
    try {
      writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
      if (info) launchctl(["bootout", target]);
      renameSync(temp, file);
    } finally { rmSync(temp, { force: true }); }
    launchctl(["enable", target]);
    launchctl(["bootstrap", domain, file]);
    info = launchctl(["print", target]);
  }
  const running = /^\s*state = running$/m.test(info);
  const lastExit = info.match(/^\s*last exit code = (.+)$/m)?.[1];
  return { running, startup: exists || info ? startup : "未注册", detail: info
    ? (running ? "运行中" : "未运行") + (lastExit ? "，上次退出码 " + lastExit : "") + "，日志 " + log + (running ? "" : recentError(log))
    : exists ? "已注册，当前登录会话尚未加载" : "未注册" };
}

// Task Scheduler receives only fixed command names, account SIDs and encoded data.
// The task's logon trigger and principal both use the installing user's identity.
const taskScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $scheduler = New-Object -ComObject Schedule.Service
  $scheduler.Connect()
  $folder = $scheduler.GetFolder('\')
  $name = 'tabanvil-' + $sid
  $task = $null
  try { $task = $folder.GetTask($name) } catch {
    if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw }
  }
  if ($task -and $task.Definition.RegistrationInfo.Description -ne $env:TABANVIL_MARKER) { throw "Existing task is not managed by tabanvil: $name" }
  if ($env:TABANVIL_ACTION -ne 'status' -and $task -and $task.State -eq 4) {
    $task.Stop(0)
    for ($i = 0; $task.State -eq 4 -and $i -lt 50; $i++) { Start-Sleep -Milliseconds 100 }
    if ($task.State -eq 4) { throw "Task did not stop: $name" }
  }
  if ($env:TABANVIL_ACTION -eq 'uninstall' -and $task) {
    $folder.DeleteTask($name, 0)
    $task = $null
  }
  if ($env:TABANVIL_ACTION -eq 'install') {
    $definition = $scheduler.NewTask(0)
    $definition.RegistrationInfo.Description = $env:TABANVIL_MARKER
    $definition.Principal.UserId = $sid
    $definition.Principal.LogonType = 3
    $definition.Principal.RunLevel = 0
    $trigger = $definition.Triggers.Create(9)
    $trigger.UserId = $sid
    $definition.Settings.DisallowStartIfOnBatteries = $false
    $definition.Settings.StopIfGoingOnBatteries = $false
    $definition.Settings.ExecutionTimeLimit = 'PT0S'
    $definition.Settings.RestartCount = 3
    $definition.Settings.RestartInterval = 'PT1M'
    $exec = $definition.Actions.Create(0)
    $exec.Path = (Get-Process -Id $PID).Path
    $exec.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + $env:TABANVIL_RUNNER
    $task = $folder.RegisterTaskDefinition($name, $definition, 6, $sid, $null, 3, $null)
    $null = $task.Run($null)
  }
  [PSCustomObject]@{ present = [bool]$task; running = ($task -and $task.State -eq 4); result = $(if ($task) { $task.LastTaskResult } else { 0 }); name = $name } | ConvertTo-Json -Compress
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;

function windowsService(action: Action, root: string, paths: Paths): ServiceInfo {
  const node = join(root, "lib", "node.exe");
  const cli = join(root, "app", "cli.cjs");
  const log = join(paths.data, "service.log");
  if (action === "install") { accessSync(node); accessSync(cli); }
  const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  const encoded = (script: string) => Buffer.from(script, "utf16le").toString("base64");
  const runner = `
try {
  Add-Type -Path ${literal(join(root, "app", "WindowsServiceJob.cs"))} -ErrorAction Stop
  [TabanvilServiceJob]::Attach()
} catch {
  ("Windows service job error: " + $_.Exception.Message) | Out-File -LiteralPath ${literal(log)} -Encoding utf8 -Append
  exit 1
}
$env:TABANVIL_CONFIG_DIR = ${literal(paths.config)}
$env:TABANVIL_DATA_DIR = ${literal(paths.data)}
$OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
& ${literal(node)} ${literal(cli)} serve --managed 2>&1 | Out-File -LiteralPath ${literal(log)} -Encoding utf8 -Append
exit $LASTEXITCODE`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(taskScript)], {
    env: { ...process.env, TABANVIL_ACTION: action, TABANVIL_MARKER: managed, TABANVIL_RUNNER: encoded(runner) },
    encoding: "utf8", windowsHide: true, timeout: 30000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Windows 任务计划程序操作失败：" + result.stderr.trim());
  const task = JSON.parse(result.stdout.trim()) as { present: boolean; running: boolean; result: number; name: string };
  return { running: task.running, startup: task.present ? startup : "未注册", detail: task.present
    ? (task.running ? "运行中" : "未运行") + "，任务 " + task.name + "，任务结果 " + task.result + "，日志 " + log + (task.running ? "" : recentError(log))
    : action === "uninstall" ? "用户服务已移除" : "未注册" };
}

export function platformService(action: Action, root: string, paths: Paths): ServiceInfo {
  if (process.platform === "darwin") return macService(action, root, paths);
  if (process.platform === "win32") return windowsService(action, root, paths);
  throw new Error("此平台不支持 LaunchAgent 或 Windows 计划任务");
}
