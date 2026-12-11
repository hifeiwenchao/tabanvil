import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";

export function linuxMemoryReport(meminfo: string, serviceBytes: string) {
  const mib = (name: string) => {
    const match = meminfo.match(new RegExp("^" + name + ":\\s+(\\d+) kB$", "m"));
    return match ? Number(match[1]) / 1024 : undefined;
  };
  const display = (value: number | undefined) => value === undefined ? "未知" : Math.floor(value) + " MiB";
  const available = mib("MemAvailable");
  const swap = mib("SwapTotal");
  const service = /^\d+$/.test(serviceBytes) && Number.isSafeInteger(Number(serviceBytes)) ? Number(serviceBytes) / 1048576 : undefined;
  const lines = ["[资源] 可用内存 " + display(available) + "，可用 / 总 swap " + display(mib("SwapFree")) + " / " + display(swap),
    "[资源] tabanvil 用户服务内存 " + display(service)];
  if (available !== undefined && available < 512 && swap === 0) lines.push("[提示] 可用内存低于 512 MiB 且没有 swap，打开大型项目或语言服务可能导致卡顿");
  return lines;
}

export function printLinuxMemory() {
  let meminfo = "", service = "";
  try { meminfo = readFileSync("/proc/meminfo", "utf8"); } catch { /* procfs may be unavailable. */ }
  try {
    const result = execFileSync("systemctl", ["--user", "show", "tabanvil.service", "-p", "ActiveState", "-p", "MemoryCurrent"], {
      encoding: "utf8", timeout: 3000, stdio: ["ignore","pipe","ignore"],
    });
    if (/^ActiveState=active$/m.test(result)) service = result.match(/^MemoryCurrent=(\d+)$/m)?.[1] || "";
  } catch { /* Foreground instances may have no user service manager. */ }
  for (const line of linuxMemoryReport(meminfo, service)) console.log(line);
}
