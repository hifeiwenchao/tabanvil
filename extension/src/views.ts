import * as vscode from 'vscode';
import {api, Connection, connectionUrl, environments, queryString, RedisKey, Workspace} from './api';

const statusLabels = {
  missing:'目录已移动或删除', not_repository:'非 Git 仓库', timeout:'Git 查询超时', unavailable:'Git 状态不可用',
};
type GitStatus = {branch:string; changed_files:number} | {reason:keyof typeof statusLabels};

export class Workspaces implements vscode.TreeDataProvider<vscode.TreeItem> {
  readonly changed = new vscode.EventEmitter<vscode.TreeItem | void>();
  readonly onDidChangeTreeData = this.changed.event;
  private generation = 0;
  getTreeItem(item: vscode.TreeItem) { return item; }
  async getChildren(parent?:vscode.TreeItem) {
    if (parent) return [];
    const generation = ++this.generation;
    const spaces = await api<Workspace[]>('/api/workspaces');
    const items = spaces.map(space => {
      const item = new vscode.TreeItem(space.name);
      item.iconPath = new vscode.ThemeIcon('folder');
      item.id = space.path;
      item.description = '正在读取 Git 状态…';
      item.tooltip = [space.path, space.last_opened_at ? '最近打开 ' + new Date(space.last_opened_at).toLocaleString() : ''].filter(Boolean).join('\n');
      item.command = {command:'tabanvil.openWorkspace', title:'切换项目', arguments:[space.path]};
      return item;
    });
    const pending = items.values();
    const loadStatus = async () => {
      for (const item of pending) {
        if (generation !== this.generation) return;
        try {
          const status = await api<GitStatus>('/api/workspaces/git' + queryString({path:item.id!}));
          item.description = 'reason' in status ? statusLabels[status.reason]
            : [status.branch, status.changed_files ? status.changed_files + ' 个待提交文件' : '工作区干净'].join(' · ');
        } catch { item.description = statusLabels.unavailable; }
        if (generation === this.generation) this.changed.fire(item);
      }
    };
    for (let i=0; i<Math.min(4,items.length); i++) void loadStatus();
    return items;
  }
}

export class DbItem extends vscode.TreeItem {
  constructor(label: string, readonly connection: Connection, readonly kind: 'mysql'|'redis'|'schema'|'table'|'key'|'more'|'filter',
              readonly schema?: string, readonly redisKey?: RedisKey) {
    super(label, ['mysql','redis','schema'].includes(kind) ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    this.contextValue = kind;
  }
}

interface RedisScan {db: string; pattern: string; pages: RedisKey[]; cursor?: string}

export class Databases implements vscode.TreeDataProvider<DbItem> {
  readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private scans = new Map<number, RedisScan>();
  getTreeItem(item: DbItem) { return item; }
  refresh() {
    this.scans.clear();
    this.changed.fire();
  }
  config(c: Connection) {
    let scan = this.scans.get(c.id);
    if (!scan) {
      scan = {db:c.database || '0', pattern:'*', pages:[]};
      this.scans.set(c.id, scan);
    }
    return scan;
  }
  async filter(c: Connection) {
    const current = this.config(c);
    const db = await vscode.window.showInputBox({title:'Redis 逻辑库', value:current.db, validateInput:s => /^\d+$/.test(s) ? null : '请输入非负整数'});
    if (db === undefined) return;
    const pattern = await vscode.window.showInputBox({title:'扫描键名模式', value:current.pattern, placeHolder:'*'});
    if (pattern === undefined) return;
    this.scans.set(c.id, {db,pattern:pattern || '*',pages:[]});
    this.changed.fire();
  }
  private async scanPage(c: Connection, scan: RedisScan) {
    const cursor = scan.cursor;
    const result = await api<{cursor:string; keys:RedisKey[]}>(connectionUrl(c.id) + '/redis/keys' + queryString({
      db:scan.db, pattern:scan.pattern, cursor:cursor || '0',
    }));
    if (scan.cursor !== cursor || this.scans.get(c.id) !== scan) return;
    const known = new Set(scan.pages.map(k => k.token));
    for (const key of result.keys) {
      if (!known.has(key.token)) { scan.pages.push(key); known.add(key.token); }
    }
    scan.cursor = result.cursor;
  }
  async more(c: Connection) {
    const scan = this.config(c);
    if (scan.cursor !== '0') await this.scanPage(c, scan);
    this.changed.fire();
  }
  async getChildren(parent?: DbItem): Promise<DbItem[]> {
    if (!parent) {
      return (await api<Connection[]>('/api/connections')).map(c => {
        const item = new DbItem(c.name,c,c.kind);
        item.id = 'connection-' + c.id;
        item.description = (c.kind === 'mysql' ? 'MySQL · ' + environments[c.environment] : 'Redis') + ' · ' + c.host + ':' + c.port;
        item.iconPath = new vscode.ThemeIcon('database');
        return item;
      });
    }
    const c = parent.connection;
    const base = connectionUrl(c.id);
    if (parent.kind === 'mysql') {
      const {items} = await api<{items:string[]}>(base + '/mysql/databases');
      return items.map(name => {
        const item = new DbItem(name, c, 'schema', name);
        item.iconPath = new vscode.ThemeIcon('symbol-namespace');
        return item;
      });
    }
    if (parent.kind === 'schema') {
      const {items} = await api<{items:string[]}>(base + '/mysql/tables' + queryString({database:parent.schema!}));
      return items.map(name => {
        const item = new DbItem(name,c,'table',parent.schema);
        item.iconPath = new vscode.ThemeIcon('table');
        item.command = {command:'tabanvil.query',title:'打开查询',arguments:[item]};
        return item;
      });
    }
    if (parent.kind !== 'redis') return [];
    const scan = this.config(c);
    if (scan.cursor === undefined) await this.scanPage(c,scan);
    const filter = new DbItem('逻辑库 ' + scan.db + ' · ' + scan.pattern,c,'filter');
    filter.iconPath = new vscode.ThemeIcon('filter');
    filter.command = {command:'tabanvil.filterKeys',title:'修改扫描条件',arguments:[parent]};
    const rows = scan.pages.map(key => {
      const item = new DbItem(key.key || '（空键名）',c,'key',scan.db,key);
      item.iconPath = new vscode.ThemeIcon('key');
      item.command = {command:'tabanvil.inspectKey',title:'查看键',arguments:[item]};
      return item;
    });
    if (scan.cursor !== '0') {
      const more = new DbItem('加载下一页',c,'more');
      more.command = {command:'tabanvil.moreKeys',title:'加载下一页',arguments:[parent]};
      rows.push(more);
    }
    return [filter,...rows];
  }
}
