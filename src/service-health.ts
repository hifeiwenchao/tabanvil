import { createHmac, randomBytes } from "node:crypto";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { type Settings } from "./state";

export function serviceProof(key: Buffer, challenge: string, scope = "managed") {
  const prefix = scope === "managed" ? "tabanvil/service-probe/v1/" : "tabanvil/foreground/" + scope + "/";
  return createHmac("sha256", key).update(prefix + challenge).digest("hex");
}

// Probe the application's listener directly, including deployments behind an HTTPS gateway.
export function probeService(settings: Settings, key: Buffer, scope = "managed"): Promise<string | undefined> {
  const publicURL = new URL(settings.origin);
  const challenge = randomBytes(16).toString("hex");
  const hostname = settings.host === "0.0.0.0" ? "127.0.0.1" : settings.host === "::" ? "::1" : settings.host;
  return new Promise(resolve => {
    const request = (settings.cert ? https : http)({
      hostname, port: settings.port, method: "GET", path: "/tabanvil/login",
      headers: { Host: publicURL.host, "X-Tabanvil-Challenge": challenge },
      // The signed challenge authenticates this local probe even with a private or self-signed CA.
      rejectUnauthorized: false, signal: AbortSignal.timeout(1500), agent: false,
    }, response => {
      response.resume();
      const valid = response.statusCode === 200 && response.headers["x-tabanvil-proof"] === serviceProof(key, challenge, scope);
      resolve(valid ? undefined : "端口已响应，但未识别为本次探测的工作台。请检查是否有其他实例或程序占用端口");
    });
    request.on("error", error => resolve(error.message));
    request.end();
  });
}
