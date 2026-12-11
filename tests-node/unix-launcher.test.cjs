const {test} = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {tmpdir} = require('node:os');
const {macServiceLauncher} = require('../build/node/service-platforms');

test('命令行软链接与 LaunchAgent 在升级清理旧 keg 后仍可启动', {skip: process.platform === 'win32'}, t => {
  const prefix = fs.mkdtempSync(path.join(tmpdir(), 'tabanvil 中文 prefix-'));
  t.after(() => fs.rmSync(prefix, {recursive:true, force:true}));
  const opt = path.join(prefix, 'opt/tabanvil');
  const stable = path.join(opt, 'libexec/bin/tabanvil');
  const publicBin = path.join(prefix, 'bin');
  fs.mkdirSync(path.dirname(opt));
  fs.mkdirSync(publicBin);

  function keg(version) {
    const root = path.join(prefix, 'Cellar/tabanvil', version, 'libexec');
    for (const dir of ['app', 'bin', 'lib']) fs.mkdirSync(path.join(root, dir), {recursive:true});
    const script = path.join(root, 'bin/tabanvil');
    fs.copyFileSync(path.join(__dirname, '../deploy/tabanvil.sh'), script);
    fs.chmodSync(script, 0o755);
    fs.symlinkSync(process.execPath, path.join(root, 'lib/node'));
    fs.writeFileSync(path.join(root, 'app/cli.cjs'), 'console.log(JSON.stringify([' + JSON.stringify(version) + ',...process.argv.slice(2)]));');
    assert.equal(macServiceLauncher(root), script);
    fs.writeFileSync(path.join(root, 'app/service-launcher-path'), stable + '\n');
    return root;
  }

  const old = keg('1');
  fs.symlinkSync(path.dirname(old), opt);
  fs.symlinkSync('../opt/tabanvil/libexec/bin/tabanvil', path.join(publicBin, 'relative-link'));
  fs.symlinkSync(path.join(publicBin, 'relative-link'), path.join(publicBin, 'tabanvil'));
  const registered = macServiceLauncher(old);
  assert.equal(registered, stable);
  const run = entry => JSON.parse(execFileSync(entry, ['a b', '--help'], {encoding:'utf8', env:{...process.env, PATH:publicBin + ':' + process.env.PATH}}));
  assert.deepEqual(run('tabanvil'), ['1', 'a b', '--help']);

  const updated = keg('2');
  fs.unlinkSync(opt);
  fs.symlinkSync(path.dirname(updated), opt);
  fs.rmSync(path.dirname(old), {recursive:true});
  assert.deepEqual(run(registered), ['2', 'a b', '--help']);
  assert.deepEqual(run('tabanvil'), ['2', 'a b', '--help']);
});
