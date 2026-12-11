import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cache = path.join(root, '.cache', 'tabanvil');
const lock = JSON.parse(await readFile(path.join(root, 'upstream/code-server.lock.json'), 'utf8'));
const os = { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform];
const arch = { arm64: 'arm64', x64: 'amd64' }[process.arch];
const target = os + '-' + arch;
if (!lock.archives[target]) throw new Error('Unsupported native build target: ' + target);
const name = 'tabanvil-' + target;
const buildDir = path.join(root, 'build');
const dist = path.join(root, 'dist');

function run(cmd, args, cwd = root) {
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

async function compileServer(output, tmp) {
  const checkout = path.join(cache, 'upstream');
  if (!existsSync(path.join(checkout, '.git'))) {
    run('git', ['clone', '--depth', '1', '--branch', lock.tag, lock.repository, checkout]);
  }
  // Archive the pinned tree explicitly. Uncommitted files in a cached checkout
  // can never become part of the product.
  const submodule = execFileSync('git', ['ls-tree', lock.commit, 'lib/vscode'], { cwd: checkout, encoding: 'utf8' });
  if (!submodule.includes('commit ' + lock.codeOssCommit + '\t')) throw new Error('Code OSS revision differs from lock');
  const archive = path.join(tmp, 'src.tar');
  run('git', ['archive', '--output', archive, lock.commit, 'src'], checkout);
  const sourceDir = path.join(tmp, 'source');
  await mkdir(sourceDir);
  run('tar', ['-xf', archive, '-C', sourceDir]);
  // A temporary repository root prevents git apply from discovering our outer repository.
  run('git', ['init', '-q'], sourceDir);
  run('git', ['apply', path.join(root, 'upstream/patches/workbench.patch')], sourceDir);

  async function compile(input, out) {
    await mkdir(out, { recursive: true });
    for (const entry of await readdir(input, { withFileTypes: true })) {
      const src = path.join(input, entry.name);
      if (entry.isDirectory()) await compile(src, path.join(out, entry.name));
      else if (entry.name.endsWith('.ts')) {
        const code = ts.transpileModule(await readFile(src, 'utf8'), {
          fileName: src,
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
        });
        await writeFile(path.join(out, entry.name.slice(0, -3) + '.js'), code.outputText);
      } else if (entry.name.endsWith('.json')) await cp(src, path.join(out, entry.name));
    }
  }
  await rm(path.join(output, 'out'), { recursive: true, force: true });
  await compile(path.join(sourceDir, 'src'), path.join(output, 'out'));
}

async function runtime(output, tmp) {
  // Supports a developer-built native distribution from upstream's source build.
  // Official test packages use only digest-verified release archives.
  if (process.env.TABANVIL_RUNTIME_DIR) {
    const input = path.resolve(process.env.TABANVIL_RUNTIME_DIR);
    const pkg = JSON.parse(await readFile(path.join(input, 'package.json'), 'utf8'));
    if (pkg.commit !== lock.commit) throw new Error('Runtime commit differs from lock');
    await cp(input, output, { recursive: true, verbatimSymlinks: true });
  } else {
    const asset = 'code-server-' + lock.tag.slice(1) + '-' + target + '.tar.gz';
    const archive = path.join(cache, asset);
    if (!existsSync(archive)) {
      const partial = path.join(tmp, asset + '.part');
      run('curl', ['--fail', '--location', '--silent', '--show-error', '--retry', '3',
        '-o', partial, 'https://github.com/coder/code-server/releases/download/' + lock.tag + '/' + asset]);
      await verify(partial);
      await rename(partial, archive);
    }
    await verify(archive);
    await mkdir(output, { recursive: true });
    run('tar', ['-xzf', archive, '--strip-components=1', '-C', output]);
  }
  const node = path.join(output, 'lib', process.platform === 'win32' ? 'node.exe' : 'node');
  run(node, ['-e', "require('node:sqlite'); if(process.versions.node.split('.')[0] !== '24') process.exit(1)"]);
}

async function verify(archive) {
  const digest = createHash('sha256');
  for await (const data of createReadStream(archive)) digest.update(data);
  if (digest.digest('hex') !== lock.archives[target]) throw new Error('SHA-256 mismatch: ' + archive);
}

await Promise.all([cache, dist, buildDir].map(dir => mkdir(dir, { recursive: true })));
const tmp = await mkdtemp(path.join(buildDir, 'native-'));
const output = path.join(tmp, name);
try {
  await runtime(output, tmp);
  await compileServer(output, tmp);
  // The patched server authenticates exclusively through the tabanvil backend.
  await rm(path.join(output, 'node_modules/argon2'), { recursive: true, force: true });
  const app = path.join(output, 'app');
  await mkdir(app);
  // A source archive (including a Homebrew checkout) can supply its pinned revision.
  const commit = process.env.TABANVIL_BUILD_COMMIT || execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding:'utf8'}).trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Expected full tabanvil source commit');
  const dirty = !process.env.TABANVIL_BUILD_COMMIT && Boolean(execFileSync('git', ['status','--porcelain'], {cwd:root, encoding:'utf8'}).trim());
  await writeFile(path.join(app,'build.json'), JSON.stringify({name:'tabanvil',commit,target,dirty}) + '\n');
  if (os === "linux") await cp(path.join(root, "deploy/tabanvil.service.in"), path.join(app, "tabanvil.service.in"));
  if (os === "windows") await cp(path.join(root, "deploy/WindowsServiceJob.cs"), path.join(app, "WindowsServiceJob.cs"));
  await build({
    entryPoints: ['src/backend.ts', 'src/cli.ts'], absWorkingDir: root, outdir: app,
    bundle: true, platform: 'node', target: 'node24', packages: 'external', format: 'cjs',
    outExtension: { '.js': '.cjs' },
  });
  // Installing the locked production tree also retains each dependency's LICENSE.
  for (const f of ['package.json', 'package-lock.json']) await cp(path.join(root, f), path.join(app, f));
  // npm's JavaScript entry avoids invoking a .cmd shim through the Windows shell.
  if (!process.env.npm_execpath) throw new Error('Run via npm run package');
  run(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], app);
  const extension = path.join(output, 'lib/vscode/extensions/tabanvil-workbench');
  for (const f of ['package.json', 'media', 'out']) {
    await cp(path.join(root, 'extension', f), path.join(extension, f), { recursive: true });
  }
  const productPath = path.join(output, 'lib/vscode/product.json');
  const product = JSON.parse(await readFile(productPath, 'utf8'));
  Object.assign(product, { nameShort: 'tabanvil', nameLong: 'tabanvil', enableTelemetry: false });
  await writeFile(productPath, JSON.stringify(product, null, 2));
  await cp(path.join(root, 'LICENSE'), path.join(app, 'LICENSE'));
  await cp(path.join(root, 'README.md'), path.join(output, 'README.md'));
  await cp(path.join(root, 'upstream/code-server.lock.json'), path.join(app, 'upstream.json'));
  const bin = path.join(output, 'bin');
  await mkdir(bin, { recursive: true });
  for (const f of ['code-server', 'code-server.cmd']) await rm(path.join(bin, f), { force: true });
  if (os === 'windows') {
    await writeFile(path.join(bin, 'tabanvil.cmd'), '@echo off\r\n"%~dp0..\\lib\\node.exe" "%~dp0..\\app\\cli.cjs" %*\r\n');
  } else {
    await cp(path.join(root, 'deploy/tabanvil.sh'), path.join(bin, 'tabanvil'));
    await chmod(path.join(bin, 'tabanvil'), 0o755);
  }
  const archive = path.join(tmp, name + '.tar.gz');
  run('tar', ['-czf', archive, '-C', tmp, name]);
  // Publish only a complete output once source compilation and archiving succeeded.
  await rm(path.join(buildDir, name), { recursive: true, force: true });
  await rename(output, path.join(buildDir, name));
  await rename(archive, path.join(dist, name + '.tar.gz'));
  console.log(path.join(dist, name + '.tar.gz'));
} finally {
  await rm(tmp, { recursive: true, force: true });
}
