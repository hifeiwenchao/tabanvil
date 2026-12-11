import * as vscode from 'vscode';
import {api, Connection, connectionUrl, environments, Kind} from './api';

class Cancelled extends Error {}
async function input(prompt: string, options: vscode.InputBoxOptions = {}) {
  const answer = await vscode.window.showInputBox({prompt, title: '配置数据库连接', ignoreFocusOut: true, ...options});
  if (answer === undefined) throw new Cancelled();
  return answer;
}
async function pick<T extends string>(title: string, values: readonly {label: string; value: T}[], previous?: T) {
  const ordered = [...values].sort((a,b) => Number(b.value === previous) - Number(a.value === previous));
  const answer = await vscode.window.showQuickPick(ordered, {title, ignoreFocusOut: true});
  if (!answer) throw new Cancelled();
  return answer.value;
}

export async function editConnection(previous?: Connection): Promise<boolean> {
  try {
    const kind = previous?.kind ?? await pick<Kind>('选择连接类型', [{label: 'MySQL', value: 'mysql'}, {label: 'Redis', value: 'redis'}]);
    const name = await input('连接名称', {value: previous?.name, validateInput: s => s.trim() ? null : '请输入名称'});
    const host = await input('主机地址', {value: previous?.host ?? 'localhost', validateInput: s => s.trim() ? null : '请输入主机地址'});
    const port = Number(await input('端口', {value: String(previous?.port ?? (kind === 'mysql' ? 3306 : 6379)),
      validateInput: s => /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 65535 ? null : '请输入有效端口'}));
    const username = await input('用户名（可留空）', {value: previous?.username});
    let password: string | undefined;
    if (previous?.has_password) {
      const action = await pick('连接密码', [{label: '使用已保存的密码', value: 'keep'},
        {label: '输入新密码', value: 'replace'}, {label: '清除已保存的密码', value: 'clear'}]);
      if (action === 'clear') password = '';
      if (action === 'replace') password = await input('新密码', {password: true});
    } else {
      password = await input('密码（可留空）', {password: true});
    }
    const database = await input(kind === 'mysql' ? '默认数据库（可留空）' : 'Redis 逻辑库编号', {
      value: previous?.database || (kind === 'redis' ? '0' : ''),
      validateInput: s => kind !== 'redis' || /^\d+$/.test(s) ? null : '请输入非负整数',
    });
    const environment = kind === 'mysql' ? await pick('连接环境', Object.entries(environments).map(([value, label]) => ({value,label})),
      previous?.environment) : 'unspecified';
    const tls = (await pick('连接加密', [{label:'普通连接',value:'off'}, {label:'TLS（校验证书）',value:'on'}],
      previous?.tls ? 'on' : 'off')) === 'on';
    const draft = {kind, name:name.trim(), host:host.trim(), port, username, password, database, environment, tls};
    while (true) {
      const action = await pick('保存 ' + name, [{label:'保存连接',value:'save'}, {label:'测试连接',value:'test'}]);
      if (action === 'save') break;
      await api('/api/connections/test', 'POST', {...draft, id: previous?.id});
      void vscode.window.showInformationMessage('连接测试成功');
    }
    await api(previous ? connectionUrl(previous.id) : '/api/connections', previous ? 'PUT' : 'POST', draft);
    return true;
  } catch (error) {
    if (error instanceof Cancelled) return false;
    throw error;
  }
}
