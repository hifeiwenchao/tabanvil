import * as vscode from 'vscode';
import {api, connectionUrl, Workspace} from './api';
import {editConnection} from './connections';
import {Queries} from './queries';
import {Databases, DbItem, Workspaces} from './views';

export function activate(context: vscode.ExtensionContext) {
  const spaces = new Workspaces();
  const databases = new Databases();
  const queries = new Queries(context.workspaceState);
  context.subscriptions.push(spaces.changed, databases.changed, queries,
    vscode.window.registerTreeDataProvider('tabanvil.workspaces',spaces),
    vscode.window.registerTreeDataProvider('tabanvil.databases',databases));
  function command<Args extends unknown[]>(name: string, action: (...args:Args) => unknown) {
    context.subscriptions.push(vscode.commands.registerCommand('tabanvil.' + name, async (...args:Args) => {
      try { return await action(...args); }
      catch (err) { void vscode.window.showErrorMessage(err instanceof Error ? err.message : '工作台操作失败'); }
    }));
  }

  command('refreshWorkspaces', () => spaces.changed.fire());
  command('refreshDatabases', () => databases.refresh());
  command('addWorkspace', async () => {
    const path = await vscode.window.showInputBox({title:'在开发机上登记项目', prompt:'已有工作目录的绝对路径', ignoreFocusOut:true});
    if (!path) return;
    await api('/api/workspaces','POST',{path});
    spaces.changed.fire();
  });
  command('openWorkspace', async (path?: string) => {
    if (!path) {
      const projects = await api<Workspace[]>('/api/workspaces');
      const choice = await vscode.window.showQuickPick(projects.map(w => ({label:w.name,description:w.path})),{title:'打开项目'});
      path = choice?.description;
    }
    if (!path) return;
    const existing = vscode.workspace.workspaceFolders?.[0].uri;
    let uri = vscode.Uri.file(path);
    if (existing?.scheme === 'vscode-remote') uri = uri.with({scheme:existing.scheme,authority:existing.authority});
    await vscode.commands.executeCommand('vscode.openFolder',uri,false);
  });
  command('addConnection', async () => { if (await editConnection()) databases.refresh(); });
  command('editConnection', async (item: DbItem) => { if (await editConnection(item.connection)) databases.refresh(); });
  command('deleteConnection', async (item: DbItem) => {
    const c = item.connection;
    const answer = await vscode.window.showWarningMessage('删除已保存的连接“' + c.name + '”？',{modal:true},'删除');
    if (answer !== '删除') return;
    await api(connectionUrl(c.id),'DELETE');
    databases.refresh();
  });
  command('testConnection', async (item: DbItem) => {
    await api(connectionUrl(item.connection.id) + '/test','POST');
    void vscode.window.showInformationMessage('已连接到 ' + item.connection.name);
  });
  command('filterKeys',(item: DbItem) => databases.filter(item.connection));
  command('moreKeys',(item: DbItem) => databases.more(item.connection));
  command('inspectKey',(item: DbItem) => queries.inspectKey(item));
  command('query',(item: DbItem) => queries.open(item));
  command('run',() => queries.execute());
  command('chooseAndRun',() => queries.execute(true));
  command('logout',async () => {
    const origin = process.env.TABANVIL_PUBLIC_ORIGIN;
    if (!origin) throw new Error('工作台访问地址未设置');
    await vscode.env.openExternal(vscode.Uri.parse(new URL('/tabanvil/logout',origin).href));
  });
}
