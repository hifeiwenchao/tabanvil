import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const windows = process.platform === 'win32';
const os = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
const name = 'tabanvil-' + os + '-' + ({ arm64: 'arm64', x64: 'amd64' })[process.arch];
const archive = path.resolve('dist', name + '.tar.gz');
const dir = await mkdtemp(path.join(tmpdir(), 'tabanvil-smoke-'));
const install = path.join(dir, name);
const env = { ...process.env, TABANVIL_NO_BROWSER: '1', TABANVIL_CONFIG_DIR: path.join(dir, 'config'), TABANVIL_DATA_DIR: path.join(dir, 'data') };
const command = path.join(install, windows ? 'lib/node.exe' : 'bin/tabanvil');
const prefix = windows ? [path.join(install, 'app/cli.cjs')] : [];
const background = process.env.TABANVIL_TEST_BACKGROUND === '1';
if (background && process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
  throw new Error('Use a disposable GitHub-hosted runner for the background service smoke test');
}
let removeService = false;
let child;
let browser;
let logs = '';
function startForeground(args = []) {
  const proc = spawn(command, [...prefix, 'serve', ...args], { env, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [proc.stdout, proc.stderr]) stream.on('data', data => { logs = (logs + data).slice(-8000); });
  return proc;
}
function stopForeground(proc) {
  if (windows) execFileSync('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { stdio: 'ignore' });
  else process.kill(-proc.pid, 'SIGKILL');
}
try {
  execFileSync('tar', ['-xzf', archive, '-C', dir]);
  if (windows) execFileSync('cmd.exe', ['/d', '/c', 'bin\\tabanvil.cmd --help'], { cwd: install, env });
  const ext = path.join(install, 'lib/vscode/extensions/tabanvil-workbench');
  const manifest = JSON.parse(await readFile(path.join(ext, 'package.json'), 'utf8'));
  await readFile(path.join(ext, manifest.main));
  const socket = createServer(connection => connection.destroy());
  socket.listen(0, '0.0.0.0');
  await once(socket, 'listening');
  const { port } = socket.address();
  const origin = 'http://127.0.0.1:' + port;
  const localhost = 'http://localhost:' + port;
  const lan = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4' && !address.internal);
  const browserOrigin = lan ? 'http://' + lan.address + ':' + port : localhost;
  socket.unref();
  const workspaceDir = path.join(dir, '开发 workspace');
  await mkdir(workspaceDir);
  const workspace = await realpath(workspaceDir);
  if (os === 'macos') {
    await writeFile(path.join(workspace, 'edit.txt'), 'original text');
    await writeFile(path.join(workspace, 'search.txt'), 'tabanvil-search-smoke-result');
  }
  if (process.env.TABANVIL_TEST_BROWSER) {
    execFileSync('git', ['init', '-q', workspace]);
    const git = (...args) => execFileSync('git', ['-C', workspace, ...args]);
    git('config', 'user.name', 'Tabanvil Smoke');
    git('config', 'user.email', 'smoke@tabanvil.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.autocrlf', 'false');
    await writeFile(path.join(workspace, 'completion.ts'), 'export const result = "browser"');
    git('add', '.');
    git('commit', '-qm', 'Initialize browser fixture');
  }
  const password = '123456';
  child = startForeground(['--port', String(port)]);
  const deadline = Date.now() + 60000;
  while (!logs.match(/http:\/\/127\.0\.0\.1:\d+\/setup\/[a-f0-9]{64}/)) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error('First-run setup did not start');
    await delay(200);
  }
  const setupURL = logs.match(/http:\/\/127\.0\.0\.1:\d+\/setup\/[a-f0-9]{64}/)[0];
  try {
    const initial = await (await fetch(setupURL)).text();
    assert.match(initial, new RegExp('name="port"[^>]*value="' + port + '"'));
    const busy = await fetch(setupURL, {method:'POST', headers:{Origin:new URL(setupURL).origin},
      body:new URLSearchParams({folder:workspace,password,port:String(port)})});
    assert.ok(busy.status >= 400, 'Setup must reject the occupied port');
    assert.match(await busy.text(), /占用/);
  } finally {
    await new Promise(resolve => socket.close(resolve));
  }
  if (background) removeService = true;
  let message;
  if (process.env.TABANVIL_TEST_BROWSER) {
    const { createRequire } = await import('node:module');
    const { chromium } = createRequire(path.resolve(process.env.TABANVIL_TEST_BROWSER, 'package.json'))('playwright-core');
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server'] });
    const setup = await browser.newPage();
    await setup.goto(setupURL);
    await setup.locator('[name="folder"]').fill(workspace);
    await setup.locator('[name="password"]').fill(password);
    assert.equal(await setup.locator('[name="host"]').count(), 0, 'Setup should not require an address selection');
    await setup.locator('[name="port"]').fill(new URL(origin).port);
    if (background) await setup.getByRole('checkbox').check();
    const [response] = await Promise.all([
      setup.waitForResponse(r => r.request().isNavigationRequest() && r.request().method() === 'POST', { timeout: 60000 }),
      setup.getByRole('button', { name: '初始化并启动' }).click({ timeout: 60000 }),
    ]);
    message = await response.text();
    assert.equal(response.status(), 200, message.replace(/<[^>]+>/g, ' ').slice(-2000));
    assert.ok((await setup.getByRole('link').evaluateAll(links => links.map(link => link.origin))).includes(origin));
    await setup.close();
  } else {
    const settings = new URLSearchParams({ folder: workspace, password, port: new URL(origin).port });
    if (background) settings.set('background', 'yes');
    const response = await fetch(setupURL, { method: 'POST', headers: { Origin: new URL(setupURL).origin }, body: settings });
    message = await response.text();
    assert.equal(response.status, 200, message.replace(/<[^>]+>/g, ' ').slice(-2000));
    assert.ok(message.includes(origin));
  }
  if (background) {
    assert.match(message, /后台工作台已就绪/);
    const until = Date.now() + 15000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < until) await delay(100);
    assert.equal(child.exitCode, 0, 'Setup process did not release the workbench to the service');
    const status = execFileSync(command, [...prefix, 'service', 'status'], { env, encoding: 'utf8', timeout: 30000 });
    assert.ok(status.includes(origin) && status.includes('登录页可访问'), status);
  }
  for (;;) {
    if (!background && child.exitCode !== null) throw new Error('Server stopped on startup');
    try {
      const status = (await fetch(origin + '/api/workspaces', { signal: AbortSignal.timeout(1500) })).status;
      assert.equal(status, 401);
      break;
    } catch (error) {
      if (Date.now() > deadline || error.code === 'ERR_ASSERTION') throw error;
      await delay(300);
    }
  }
  for (const address of new Set([localhost, browserOrigin])) {
    const guest = await fetch(address + '/api/workspaces', { signal: AbortSignal.timeout(5000) });
    assert.equal(guest.status, 401, address + ' should reach the same authenticated workbench');
  }
  const wsStatus = await new Promise((resolve, reject) => {
    const req = request(origin, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', Origin: origin }, timeout: 5000 });
    req.on('response', res => { res.resume(); resolve(res.statusCode); });
    req.on('upgrade', (_res, connection) => { connection.destroy(); reject(new Error('Guest websocket upgraded')); });
    req.on('timeout', () => req.destroy(new Error('WebSocket check timed out')));
    req.on('error', reject).end();
  });
  assert.equal(wsStatus, 403);
  const login = await fetch(origin + '/tabanvil/login', {
    method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ password, next: '/' }), redirect: 'manual',
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.getSetCookie()[0].split(';')[0];
  const headers = { Cookie: cookie };
  const [entry] = await (await fetch(origin + '/api/workspaces', { headers })).json();
  assert.equal(entry.path, workspace);
  const editor = await fetch(origin + entry.url, { headers });
  assert.equal(editor.status, 200);
  assert.match(await editor.text(), /vscode-workbench-web-configuration/);
  if (browser) {
    let page;
    try {
      const context = await browser.newContext();
      page = await context.newPage();
      const activeSockets = new Set();
      page.on('websocket', socket => {
        activeSockets.add(socket);
        socket.on('close', () => activeSockets.delete(socket));
      });
      await page.goto(browserOrigin + entry.url);
      await page.locator('input[name="password"]').fill(password);
      await page.getByRole('button').click();
      await page.locator('.monaco-workbench').waitFor({ timeout: 60000 });
      const trust = page.getByRole('button', { name: /Yes, I trust the authors/i });
      if (await trust.isVisible()) await trust.click();
      await page.getByRole('tab', { name: /Tabanvil/i }).click({ timeout: 45000 });
      await page.getByText('新建数据库连接', { exact: true }).waitFor({ timeout: 45000 });
      await page.getByRole('treeitem', { name: new RegExp(path.basename(workspace)) }).first().waitFor();
      // The bundled Git and TypeScript extensions activate in trusted workspaces.
      const restricted = page.getByText('Restricted Mode', {exact:true}).last();
      if (await restricted.isVisible()) {
        await restricted.click();
        await page.getByRole('button', {name:/^Trust(?: Folder| Workspace)?$/i}).first().click();
        const confirm = page.getByRole('button', {name:/^Yes, I trust the authors/i});
        if (await confirm.isVisible()) await confirm.click();
        await page.getByText("You trust this folder", {exact:true}).waitFor();
        await page.keyboard.press("Escape");
        activeSockets.clear(); // The next navigation creates a fresh editor and its own connections.
        await page.reload();
        await page.getByText("新建数据库连接", {exact:true}).waitFor({timeout:60000});
      }
      await checkCompletionAndCommit(page, workspace);
      if (os === 'macos') await checkMacEditor(page, workspace);
      assert.ok(activeSockets.size, 'Editor did not establish a WebSocket');
      const openSockets = [...activeSockets];
      const logoutPage = await context.newPage();
      await logoutPage.goto(browserOrigin + '/logout');
      await logoutPage.waitForURL(browserOrigin + '/tabanvil/logout');
      await logoutPage.getByRole('button', { name: '退出登录' }).click();
      await logoutPage.waitForURL(browserOrigin + '/tabanvil/login');
      assert.equal((await context.request.get(browserOrigin + '/api/workspaces')).status(), 401);
      const until = Date.now() + 10000;
      while (openSockets.some(socket => !socket.isClosed())) {
        if (Date.now() > until) throw new Error('Logged-out editor still has an active WebSocket');
        await delay(100);
      }
    } catch (error) {
      const visible = await page?.locator('body').innerText({timeout: 2000}).catch(() => '');
      const logRoot = path.join(env.TABANVIL_DATA_DIR, 'editor', 'logs');
      const files = await readdir(logRoot, { recursive: true }).catch(() => []);
      const details = [];
      for (const file of files.filter(name => /(?:remoteagent|exthost)\.log$/i.test(name))) {
        const content = await readFile(path.join(logRoot, file), 'utf8').catch(() => '');
        details.push(file + '\n' + content.slice(-3000));
      }
      const detail = [visible?.slice(-1800), logs.slice(-2500), ...details].filter(Boolean).join('\n');
      throw new Error(String(error) + '\n' + detail.replace(/[a-f\d]{32,}/gi, '[redacted]'));
    }
  }
  if (!background) {
    const secondDir = path.join(dir, '第二个 workspace');
    await mkdir(secondDir);
    const second = await realpath(secondDir);
    const switched = await fetch(origin + '/?' + new URLSearchParams({folder:second}), {headers});
    assert.equal(switched.status, 200);
    assert.match(await switched.text(), /vscode-workbench-web-configuration/);
    const recents = await (await fetch(origin + '/api/workspaces', {headers})).json();
    assert.deepEqual(recents.map(project => project.path), [second, workspace]);

    const exited = once(child, 'exit', {signal: AbortSignal.timeout(15000)});
    stopForeground(child);
    await exited;
    child = startForeground();
    const until = Date.now() + 60000;
    let resumed;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Restarted workbench exited');
      try {
        resumed = await fetch(origin, {headers, signal: AbortSignal.timeout(5000)});
        break;
      } catch (error) {
        if (Date.now() >= until) throw error;
        await delay(200);
      }
    }
    assert.equal(resumed.status, 200);
    const restored = new URL(resumed.url).searchParams.get('folder');
    assert.ok(restored, 'Workbench root must reopen a folder');
    assert.equal(await realpath(restored), second);
    assert.match(await resumed.text(), /vscode-workbench-web-configuration/);
    console.log('Reopened the most recent workspace after restarting the packaged foreground server');
  }
  const logout = await fetch(origin + '/tabanvil/logout', { method: 'POST', headers: { ...headers, Origin: origin }, redirect: 'manual' });
  assert.equal(logout.status, 303);
  assert.equal((await fetch(origin + '/api/workspaces', { headers })).status, 401);
  if (background) {
    execFileSync(command, [...prefix, 'service', 'uninstall'], { env, timeout: 30000 });
    removeService = false;
    const until = Date.now() + 10000;
    for (;;) {
      try {
        await fetch(origin + '/tabanvil/login', {signal: AbortSignal.timeout(1000)});
      } catch { break; }
      if (Date.now() >= until) throw new Error('Workbench still listening after service uninstall');
      await delay(200);
    }
  }
  console.log('Native workbench setup, editor access and logout passed on ' + os);
} catch (error) {
  console.error(logs.replace(/(\/setup\/)[a-f0-9]{64}/g, '$1[redacted]'));
  if (process.env.GITHUB_ACTIONS) {
    const detail = String(error.stack || error).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    console.log("::error::" + detail);
  }
  throw error;
} finally {
  await browser?.close();
  if (removeService) {
    try { execFileSync(command, [...prefix, 'service', 'uninstall'], { env, timeout: 30000 }); }
    catch (error) { console.error('Service cleanup failed', error.message); }
  }
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try {
      stopForeground(child);
    } catch { /* A failed launch may already have exited. */ }
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

async function checkCompletionAndCommit(page, workspace) {
  const git = (...args) => execFileSync('git', ['-C', workspace, ...args], {encoding:'utf8'}).trimEnd();
  const initial = git('rev-parse', 'HEAD');
  const source = 'export const result = "browser".toUpperCase';
  await page.getByRole('tab', {name:/Explorer/}).click();
  await page.getByRole('treeitem', {name:/completion\.ts/}).dblclick();
  await page.locator('.editor-instance .view-lines').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type('.toUpp', {delay:100});
  await page.keyboard.press('Control+Space');
  const suggestion = page.locator('.suggest-widget .monaco-list-row').filter({hasText:'toUpperCase'});
  await suggestion.first().dblclick({timeout:60000});
  await page.keyboard.press(os === 'macos' ? 'Meta+s' : 'Control+s');
  await page.getByRole('tab', {name:/Source Control/}).click();
  const change = page.getByRole('treeitem', {name:/completion\.ts/});
  await change.hover({timeout:45000});
  await change.getByRole('button', {name:/^Stage Changes/}).click();
  const untilStaged = Date.now() + 15000;
  while (git('diff', '--cached', '--name-only') !== 'completion.ts') {
    if (Date.now() > untilStaged) throw new Error('Source Control did not stage completion.ts');
    await delay(100);
  }
  const staged = git('show', ':completion.ts');
  assert.equal(staged, source);
  const message = 'Verify browser TypeScript completion';
  await page.locator('.scm-editor .monaco-editor').click();
  await page.keyboard.insertText(message);
  await page.getByRole('button', {name:/^Commit(?:$| Changes)/}).first().click();
  const untilCommitted = Date.now() + 30000;
  while (git('rev-parse', 'HEAD') === initial) {
    if (Date.now() > untilCommitted) throw new Error('Source Control did not create the commit');
    await delay(150);
  }
  assert.equal(git('log', '-1', '--format=%s'), message);
  assert.equal(git('show', 'HEAD:completion.ts'), source);
  assert.equal(git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'completion.ts');
  console.log('Accepted TypeScript completion and committed the staged file through Source Control');
}

async function checkMacEditor(page, workspace) {
  await page.getByRole('tab', { name: /Explorer/ }).click();
  await page.getByRole('treeitem', { name: /edit.txt/ }).dblclick();
  const content = page.locator('.editor-instance .view-lines').first();
  await content.click();
  await page.keyboard.press('Meta+A');
  await page.keyboard.insertText('saved through the browser');
  await page.keyboard.press('Meta+S');
  await waitForFile('edit.txt', 'saved through the browser');

  // search.txt is unopened, so matches must come from the workspace search provider.
  await page.getByRole('tab', { name: /^Search/ }).click();
  const search = page.locator('.search-view textarea').first();
  await search.fill('tabanvil-search-smoke-result');
  await search.press('Enter');
  await page.getByRole('treeitem', { name: /search.txt/i }).first().waitFor();

  await page.keyboard.press('F1');
  const palette = page.locator('.quick-input-widget input');
  await palette.fill('>Terminal: Create New Terminal');
  await page.locator('.quick-input-list .monaco-list-row').filter({hasText: 'Terminal: Create New Terminal'}).first().click();
  const terminal = page.locator('.terminal-outer-container .xterm-helper-textarea').first();
  await terminal.waitFor({state:'attached'});
  const trust = page.getByRole('button', { name: /Trust Workspace|Trust Folder|Trust and Continue|Trust the authors/i }).first();
  if (await trust.waitFor({timeout:4000}).then(() => true, () => false)) await trust.click();
  await delay(750);
  await terminal.focus();
  const output = path.join(workspace, 'terminal-smoke.txt').replaceAll("'", "'\\''");
  await page.keyboard.type("echo tabanvil-pty-ready > '" + output + "'", { delay: 8 });
  await page.keyboard.press('Enter');
  await waitForFile('terminal-smoke.txt', 'tabanvil-pty-ready');

  async function waitForFile(name, expected) {
    const until = Date.now() + 15000;
    for (;;) {
      const text = await readFile(path.join(workspace, name), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (text?.trim() === expected) return;
      if (Date.now() >= until) throw new Error('Editor did not write expected contents to ' + name);
      await delay(100);
    }
  }
}
