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
  async function switchWorkspace(path?:string) {
    const existing = vscode.workspace.workspaceFolders?.[0].uri;
    let location = existing ?? context.extensionUri;
    if (!path) {
      const projects = await api<Workspace[]>('/api/workspaces');
      const browse = {label:'$(folder-opened) 浏览其他目录…',description:''};
      const choice = await vscode.window.showQuickPick([...projects.map(w => ({label:w.name,description:w.path})),browse], {
        title:'切换项目',matchOnDescription:true,
      });
      if (!choice) return;
      if (choice === browse) {
        const selected = await vscode.window.showOpenDialog({
          title:'选择开发机上的项目目录',openLabel:'切换项目',canSelectFiles:false,canSelectFolders:true,
          canSelectMany:false,defaultUri:existing,
        });
        if (!selected?.length) return;
        location = selected[0];
        path = location.fsPath;
      } else path = choice.description;
    }
    if (!path) return;
    const project = await api<{path:string}>('/api/workspaces','POST',{path});
    let uri = vscode.Uri.file(project.path);
    if (location.scheme === 'vscode-remote') uri = uri.with({scheme:location.scheme,authority:location.authority});
    await vscode.commands.executeCommand('vscode.openFolder',uri,false);
  }
  command('addWorkspace', () => switchWorkspace());
  command('openWorkspace', switchWorkspace);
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
  command('logout', () => vscode.commands.executeCommand('code-server.logout'));
}
