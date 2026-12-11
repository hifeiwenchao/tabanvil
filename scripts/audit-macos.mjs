// Inspect Mach-O code regardless of extension. Build objects are included in
// the report and excluded from the list of binaries to sign for distribution.
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const thin = new Set(['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe']);
const universal = new Set(['cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca']);
const requirement = '=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 30000 });
  if (result.error) throw result.error;
  return result;
}

function fileKind(file) {
  const header = Buffer.alloc(16);
  const fd = openSync(file, 'r');
  try { if (readSync(fd, header, 0, header.length, 0) < header.length) return; } finally { closeSync(fd); }
  const magic = header.toString('hex', 0, 4);
  if (thin.has(magic)) {
    const type = magic.startsWith('feed') ? header.readUInt32BE(12) : header.readUInt32LE(12);
    return type === 1 ? 'object' : 'binary';
  }
  if (!universal.has(magic)) return;
  // Java class files share a magic number with fat Mach-O binaries.
  if (run('/usr/bin/lipo', ['-archs', file]).status !== 0) return;
  const info = run('/usr/bin/otool', ['-arch', 'all', '-hv', file]);
  if (info.status !== 0) throw new Error(info.stderr);
  const headers = info.stdout.split('\n').filter(line => /\bMH_MAGIC(?:_64)?\b/.test(line));
  return headers.length && headers.every(line => /\bOBJECT\b/.test(line)) ? 'object' : 'binary';
}

function* machFiles(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) {
      yield* machFiles(file);
    } else if (item.isFile()) {
      const kind = fileKind(file);
      if (kind) yield {file, kind};
    }
  }
}

export function nativeFiles(root) {
  return Array.from(machFiles(path.resolve(root))).filter(entry => entry.kind === 'binary').map(entry => entry.file);
}

function inspect(root, entry) {
  const {file, kind} = entry;
  const args = ['--verify', '--strict', '--all-architectures'];
  const verified = run('/usr/bin/codesign', [...args, file]);
  let signature = 'invalid or unsigned';
  if (verified.status === 0) {
    if (run('/usr/bin/codesign', [...args, '-R', requirement, file]).status === 0) signature = 'Developer ID';
    else {
      const info = run('/usr/bin/codesign', ['-dv', '--verbose=4', file]);
      signature = /Signature=adhoc/.test(info.stderr) ? 'ad hoc' : 'other identity';
    }
  }
  const attrs = run('/usr/bin/xattr', [file]);
  if (attrs.status !== 0) throw new Error(attrs.stderr);
  return { path: path.relative(root, file), kind, signature, quarantined: attrs.stdout.split('\n').includes('com.apple.quarantine') };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: { 'require-developer-id': { type: 'boolean' } }, allowPositionals: true,
  });
  if (process.platform !== 'darwin' || positionals.length !== 1) {
    throw new Error('Usage on macOS: node scripts/audit-macos.mjs [--require-developer-id] INSTALL_DIRECTORY');
  }
  const root = path.resolve(positionals[0]);
  const files = Array.from(machFiles(root), entry => inspect(root, entry));
  files.sort((a, b) => a.path.localeCompare(b.path));
  const binaries = files.filter(entry => entry.kind === 'binary');
  console.log(JSON.stringify({ nativeFiles: binaries.length, files }, null, 2));
  if (!binaries.length || (values['require-developer-id'] && binaries.some(entry => entry.signature !== 'Developer ID'))) {
    process.exitCode = 1;
  }
}
