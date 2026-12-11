import {networkInterfaces} from "node:os";
import {loopback} from "./settings";
import type {Settings} from "./state";

export function accessAddresses(settings: Settings, interfaces = networkInterfaces()) {
  if (!settings.autoOrigin) return [{label: "配置的访问地址", url: settings.origin}];
  const wildcard = settings.host === "0.0.0.0" || settings.host === "::";
  const addresses = [{label: wildcard || loopback(settings.host) ? "本机访问" : "网络访问", url: settings.origin}];
  if (wildcard) {
    const seen = new Set<string>();
    for (const iface of Object.values(interfaces).flat()) {
      if (!iface || iface.internal || iface.family !== "IPv4" || seen.has(iface.address)) continue;
      seen.add(iface.address);
      const url = new URL(settings.origin);
      url.hostname = iface.address;
      addresses.push({label: "内网访问", url: url.origin});
    }
  }
  return addresses;
}

export function addressLines(settings: Settings) {
  return accessAddresses(settings).map(({label, url}) => label + "：" + url);
}
