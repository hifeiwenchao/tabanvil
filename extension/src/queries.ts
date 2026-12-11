import * as vscode from 'vscode';
import {api, ApiError, Connection, connectionUrl, queryString, QueryResult, target, TransactionState} from './api';
import {DbItem} from './views';
import {statementAt} from './sql-statement';

interface Binding {connection: Connection; database: string}
interface EditorSession {
  url: string;
  state?: TransactionState;
  uncertain?: boolean;
}
function sessionLabel(session?: EditorSession) {
  if (!session) return '新会话';
  if (session.uncertain) return '状态未知，请重新选择连接';
  if (session.state?.transaction) return '事务中';
  return session.state?.autocommit === false ? '自动提交已关闭' : '自动提交';
}
export class Queries implements vscode.Disposable {
  private bindings = new Map<string, Binding>();
  private contents = new Map<string, string>();
  private counter = 0;
  private activeRuns = new Set<string>();
  private sessions = new Map<vscode.TextDocument, EditorSession>();
  private run = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  private subscriptions: vscode.Disposable[];

  constructor(private readonly workspaceState: vscode.Memento) {
    this.run.command = 'tabanvil.run';
    this.run.name = 'Tabanvil SQL 执行目标';
    this.subscriptions = [
      this.run,
      vscode.workspace.registerTextDocumentContentProvider('tabanvil-result', {
        provideTextDocumentContent: uri => this.contents.get(uri.toString()) ?? '',
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.status()),
      vscode.workspace.onDidCloseTextDocument(doc => {
        void this.release(doc);
        this.bindings.delete(doc.uri.toString());
        this.contents.delete(doc.uri.toString());
        this.status();
      }),
    ];
    this.status();
  }
  dispose() {
    for (const doc of this.sessions.keys()) void this.release(doc);
    this.subscriptions.forEach(d => d.dispose());
  }
  private async release(doc: vscode.TextDocument) {
    const session = this.sessions.get(doc);
    this.sessions.delete(doc);
    if (session) await api(session.url,'DELETE').catch(() => {});
  }
  private stateKey(document: vscode.TextDocument) {
    // A project file can be reopened after the extension host has restarted.
    // Scratch queries and files outside this workspace stay in memory.
    if (!document.isUntitled && vscode.workspace.getWorkspaceFolder(document.uri)) {
      return 'tabanvil.sqlTarget.' + document.uri.toString();
    }
  }

  private binding(document: vscode.TextDocument) {
    const key = this.stateKey(document);
    return key ? this.workspaceState.get<Binding>(key) : this.bindings.get(document.uri.toString());
  }

  private async remember(document: vscode.TextDocument, binding?: Binding) {
    const key = this.stateKey(document);
    if (key) await this.workspaceState.update(key, binding);
    else if (binding) this.bindings.set(document.uri.toString(), binding);
    else this.bindings.delete(document.uri.toString());
    this.status();
  }

  private status() {
    const document = vscode.window.activeTextEditor?.document;
    if (document?.languageId !== 'sql') { this.run.hide(); return; }
    const binding = this.binding(document);
    const session = this.sessions.get(document);
    this.run.text = binding
      ? '$(play) 执行 SQL · ' + target(binding.connection,session?.state?.database ?? binding.database).replace(/\$\(/g,'\\$(') + ' · ' + sessionLabel(session)
      : '$(database) 选择连接并执行 SQL';
    this.run.tooltip = '执行选中的 SQL，未选择时执行光标所在的语句';
    this.run.show();
  }

  async open(item: DbItem) {
    const c = item.connection;
    let database = item.schema || c.database;
    if (!database) {
      const {items} = await api<{items:string[]}>(connectionUrl(c.id) + '/mysql/databases');
      const selected = await vscode.window.showQuickPick(items,{title:'选择查询数据库'});
      if (!selected) return;
      database = selected;
    }
    const table = item.kind === 'table' ? String(item.label) : undefined;
    const content = table ? 'SELECT * FROM ' + String.fromCharCode(96) + table.replaceAll(String.fromCharCode(96), String.fromCharCode(96,96)) + String.fromCharCode(96) + ' LIMIT 100;' : '';
    const doc = await vscode.workspace.openTextDocument({language:'sql',content});
    await this.remember(doc, {connection:c,database});
    await vscode.window.showTextDocument(doc,{preview:false});
    this.status();
  }

  private async chooseTarget() {
    const connections = (await api<Connection[]>('/api/connections')).filter(c => c.kind === 'mysql');
    if (!connections.length) throw new Error('请先在数据库侧栏添加 MySQL 连接');
    const choice = await vscode.window.showQuickPick(connections.map(connection => ({
      label: connection.name, description: target(connection, connection.database), connection,
    })), {title:'选择执行 SQL 的连接', matchOnDescription:true});
    if (!choice) return;
    const connection = choice.connection;
    const {items} = await api<{items:string[]}>(connectionUrl(connection.id) + '/mysql/databases');
    const databases = [...new Set([connection.database, ...items].filter(Boolean))];
    if (!databases.length) throw new Error('此连接没有可选数据库，请检查账号权限');
    const database = await vscode.window.showQuickPick(databases, {
      title: '选择数据库并执行 SQL · ' + target(connection, ''),
    });
    if (database) return {connection, database};
  }

  async execute(choose = false) {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'sql') throw new Error('请打开要执行的 SQL 文件');
    const document = editor.document;
    const uri = document.uri.toString();
    const version = document.version;
    const initialSelection = editor.selection;
    let selection = initialSelection;
    if (selection.isEmpty) {
      const range = statementAt(document.getText(), document.offsetAt(selection.active));
      if (!range) throw new Error('请将光标放在要执行的 SQL 语句上，或选中 SQL');
      selection = new vscode.Selection(document.positionAt(range.start), document.positionAt(range.end));
    }
    const sql = document.getText(selection).trim();
    if (!sql) throw new Error('请输入 SQL');
    if (this.activeRuns.has(uri)) return;
    this.activeRuns.add(uri);
    try {
      let binding = this.binding(document);
      if (binding && this.stateKey(document) && !choose && !this.sessions.has(document)) {
        const answer = await vscode.window.showWarningMessage('此文件将使用新的 MySQL 会话。请确认要执行的语句。', {modal:true}, '建立会话并执行');
        if (answer !== '建立会话并执行') return;
      }
      if (choose || !binding) {
        const chosen = await this.chooseTarget();
        if (!chosen) return;
        const old = this.sessions.get(document);
        if (old && (old.uncertain || !old.state?.autocommit || old.state.transaction)) {
          const answer = await vscode.window.showWarningMessage('切换连接会结束当前 MySQL 会话并回滚尚未提交的事务。', {modal:true}, '切换连接');
          if (answer !== '切换连接') return;
        }
        await this.release(document);
        binding = chosen;
        await this.remember(document, binding);
      }
      const current = (await api<Connection[]>('/api/connections')).find(c => c.id === binding.connection.id);
      if (!current || current.kind !== 'mysql') {
        await this.release(document);
        await this.remember(document);
        throw new Error('原连接已删除或类型已更改，请重新选择 SQL 执行目标');
      }
      if (current.host !== binding.connection.host || current.port !== binding.connection.port ||
          current.environment !== binding.connection.environment || current.username !== binding.connection.username ||
          current.tls !== binding.connection.tls) {
        await this.release(document);
        await this.remember(document, {connection:current, database:binding.database});
        throw new Error('连接目标已更改，请核对状态栏后重新执行');
      }
      if (document.isClosed || vscode.window.activeTextEditor !== editor || document.version !== version ||
          !initialSelection.isEqual(editor.selection)) {
        throw new Error('SQL 编辑器、内容或选区已改变，请核对查询后重新执行');
      }
      let session = this.sessions.get(document);
      if (session?.uncertain) throw new Error('当前会话状态未知，请使用“选择连接并执行 SQL”重新连接');
      if (!session) {
        const base = connectionUrl(current.id) + '/mysql/sessions';
        const {id} = await api<{id:string}>(base, 'POST', {database:binding.database});
        session = {url:base + '/' + id};
        this.sessions.set(document, session);
        if (document.isClosed) { await this.release(document); return; }
        if (vscode.window.activeTextEditor !== editor || document.version !== version || !initialSelection.isEqual(editor.selection))
          throw new Error('SQL 编辑器、内容或选区已改变，请核对查询后重新执行');
      }
      if (initialSelection.isEmpty) editor.selection = selection;
      let result: QueryResult;
      try {
        result = await api<QueryResult>(session.url + '/query','POST',{sql});
        session.state = {transaction:result.transaction, autocommit:result.autocommit, database:result.database};
      } catch (error) {
        if (error instanceof ApiError && error.state) session.state = error.state;
        else session.uncertain = true;
        throw error;
      } finally { this.status(); }
      const header = target(current,result.database) + ' · ' + sessionLabel(session);
      const text = result.affected !== null ? '受影响行数：' + result.affected :
        ['返回 ' + result.rows.length + ' 行' + (result.truncated ? '（已截断）' : ''), '',
         result.columns.map(cell).join('\t'), ...result.rows.map(row => row.map(cell).join('\t'))].join('\n');
      await this.showResult('SQL 结果', header + '\n' + text);
    } finally {
      this.activeRuns.delete(uri);
    }
  }

  async inspectKey(item: DbItem) {
    if (!item.redisKey) return;
    const value = await api<{type:string; ttl:number; value:unknown; truncated:boolean}>(connectionUrl(item.connection.id) +
      '/redis/value' + queryString({db:item.schema!,token:item.redisKey.token}));
    const ttl = value.ttl === -1 ? '无过期时间' : value.ttl + ' 秒';
    const content = [item.connection.name + ' · DB ' + item.schema, item.redisKey.key, value.type + ' · TTL ' + ttl,
      value.truncated ? '值预览已截断' : '', '', JSON.stringify(value.value,null,2)].join('\n');
    await this.showResult('Redis 值',content);
  }

  private async showResult(title: string, content: string) {
    const uri = vscode.Uri.from({scheme:'tabanvil-result',path:'/' + title + ' ' + ++this.counter});
    this.contents.set(uri.toString(),content);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc,{viewColumn:vscode.ViewColumn.Beside,preview:true});
  }
}

function cell(value: unknown): string {
  if (value === null) return 'NULL';
  return typeof value === 'string' ? value.replaceAll('\\','\\\\').replaceAll('\n','\\n').replaceAll('\r','\\r').replaceAll('\t','\\t') : JSON.stringify(value);
}
