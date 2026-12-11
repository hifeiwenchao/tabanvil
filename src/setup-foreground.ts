import {fork} from "node:child_process";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {probeService} from "./service-health";
import type {Settings} from "./state";

// Keep the setup page alive while the normal foreground launcher starts the editor.
export async function startSetupForeground(cli: string, settings: Settings, key: Buffer) {
  const instance = randomUUID();
  const child = fork(cli, ["serve"], {
    env: {...process.env, TABANVIL_SETUP_INSTANCE:instance}, stdio:["inherit","inherit","inherit","ipc"],
  });
  const stopped = new Promise<number>(resolve => {
    child.once("error", () => resolve(1));
    child.once("exit", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 1)));
  });
  let stopping = false;
  const stop = () => {
    stopping = true;
    child.kill();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  void stopped.then(() => {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    if (stopping) process.exit(0);
  });
  try {
    const until = Date.now() + 30000;
    for (;;) {
      const problem = await probeService(settings,key,instance);
      if (!problem) break;
      if (Date.now() >= until) throw new Error("工作台启动超时：" + problem);
      if (await Promise.race([stopped.then(() => true), delay(200,false)])) {
        throw new Error("工作台启动失败，请检查端口和终端日志后重试");
      }
    }
  } catch (error) {
    child.kill();
    await stopped;
    throw error;
  }
  void stopped.then(code => { process.exitCode = code; });
}
