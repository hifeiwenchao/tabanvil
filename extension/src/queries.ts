import * as vscode from 'vscode';
import {api, Connection, connectionUrl, queryString, QueryResult, target} from './api';
import {DbItem} from './views';

interface Binding {connection: Connection; database: string}
export class Queries implements vscode.Disposable {
  private bindings = new Map<string, Binding>();
  private contents = new Map<string, string>();
  private counter = 0;
  private activeRuns = new Set<string>();
  private run = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  private subscriptions: vscode.Disposable[];

  constructor() {
    this.run.command = 'tabanvil.run';
    this.run.name = 'Tabanvil SQL 执行目标';
    this.subscriptions = [
      this.run,
      vscode.workspace.registerTextDocumentContentProvider('tabanvil-result', {
        provideTextDocumentContent: uri => this.contents.get(uri.toString()) ?? '',
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.status()),
      vscode.workspace.onDidCloseTextDocument(doc => {
        this.bindings.delete(doc.uri.toString());
        this.contents.delete(doc.uri.toString());
        this.status();
      }),
    ];
  }
  dispose() { this.subscriptions.forEach(d => d.dispose()); }
  private status() {
    const uri = vscode.window.activeTextEditor?.document.uri.toString();
    const binding = uri && this.bindings.get(uri);
    if (!binding) { this.run.hide(); return; }
    this.run.text = '$(play) 执行 SQL · ' + target(binding.connection,binding.database).replace(/\$\(/g,'\\$(');
    this.run.tooltip = '执行当前选择的 SQL 或整篇查询';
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
    this.bindings.set(doc.uri.toString(), {connection:c,database});
    await vscode.window.showTextDocument(doc,{preview:false});
    this.status();
  }

  async execute() {
    const editor = vscode.window.activeTextEditor;
    const uri = editor?.document.uri.toString();
    const binding = uri && this.bindings.get(uri);
    if (!editor || !uri || !binding) throw new Error('请从数据库侧栏打开 SQL 查询');
    const sql = editor.document.getText(editor.selection.isEmpty ? undefined : editor.selection).trim();
    if (!sql) throw new Error('请输入 SQL');
    if (this.activeRuns.has(uri)) return;
    this.activeRuns.add(uri);
    try {
      const current = (await api<Connection[]>('/api/connections')).find(c => c.id === binding.connection.id);
      if (!current || current.kind !== 'mysql') throw new Error('连接已删除或类型已更改，请重新打开查询');
      if (current.host !== binding.connection.host || current.port !== binding.connection.port ||
          current.environment !== binding.connection.environment || current.username !== binding.connection.username ||
          current.tls !== binding.connection.tls) {
        binding.connection = current;
        this.status();
        throw new Error('连接目标已更改，请核对状态栏后重新执行');
      }
      const result = await api<QueryResult>(connectionUrl(current.id) + '/mysql/query','POST',{database:binding.database, sql});
      const header = target(current,binding.database);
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
