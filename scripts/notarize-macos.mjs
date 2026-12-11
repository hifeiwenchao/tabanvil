import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeFiles } from './audit-macos.mjs';

const identity = process.env.TABANVIL_SIGNING_IDENTITY;
const profile = process.env.TABANVIL_NOTARY_PROFILE;
if (process.platform !== 'darwin' || !identity?.startsWith('Developer ID Application: ') || !profile) {
  throw new Error('请在 macOS 上提供 Developer ID Application 签名证书名称和 notarytool 钥匙串配置名称。');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const name = 'tabanvil-macos-' + (process.arch === 'x64' ? 'amd64' : process.arch);
const source = join(root, 'build', name);
const dist = join(root, 'dist');
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
await access(join(source, 'bin/tabanvil'));
await mkdir(dist, { recursive: true });
const tmp = await mkdtemp(join(dist, '.notarize-'));
try {
  const payload = join(tmp, 'payload');
  const staged = join(payload, name);
  await mkdir(payload);
  run('/usr/bin/ditto', [source, staged]);

  const jit = join(tmp, 'node.plist');
  await writeFile(jit, '<?xml version="1.0"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>');
  const sign = ['--force', '--sign', identity, '--timestamp', '--options', 'runtime'];
  const bundles = new Set();
  const binaries = await nativeFiles(staged);
  for (const file of binaries) {
    const args = file === join(staged, 'lib/node') ? [...sign, '--entitlements', jit] : sign;
    run('/usr/bin/codesign', [...args, file]);
    let ancestor = resolve(file, '..');
    while (ancestor !== staged) {
      if (/\.(app|framework|xpc|appex)$/.test(ancestor)) bundles.add(ancestor);
      ancestor = resolve(ancestor, '..');
    }
  }
  for (const bundle of [...bundles].sort((a, b) => b.length - a.length)) {
    run('/usr/bin/codesign', [...sign, bundle]);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
  }
  run(process.execPath, [join(root, 'scripts/audit-macos.mjs'), '--require-developer-id', staged]);
  run(join(staged, 'lib/node'), ['-e', "require('node:sqlite'); console.log(process.version)"]);

  const image = join(tmp, name + '.dmg');
  run('/usr/bin/hdiutil', ['create', '-srcfolder', payload, '-format', 'UDZO', '-volname', 'tabanvil', image]);
  run('/usr/bin/codesign', ['--sign', identity, '--timestamp', image]);
  const output = execFileSync('/usr/bin/xcrun', [
    'notarytool', 'submit', image, '--keychain-profile', profile, '--wait', '--output-format', 'json',
  ], { encoding: 'utf8' });
  const { id, status } = JSON.parse(output);
  if (status !== 'Accepted') throw new Error('Apple 公证结果 ' + status + '，提交编号 ' + id);
  run('/usr/bin/xcrun', ['stapler', 'staple', image]);
  run('/usr/bin/xcrun', ['stapler', 'validate', image]);
  run('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose=4', image]);
  const final = join(dist, name + '.dmg');
  await rename(image, final);
  console.log(final);
} finally {
  await rm(tmp, { recursive: true, force: true });
}
