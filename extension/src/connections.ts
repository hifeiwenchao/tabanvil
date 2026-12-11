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

type Draft = Omit<Connection, 'id' | 'has_password'> & {password?: string};
type Field = Exclude<keyof Draft, 'kind'>;

const fieldLabels: Record<Field, string> = {
  name: '连接名称', host: '主机地址', port: '端口', username: '用户名',
  password: '密码', database: '数据库', environment: '连接环境', tls: '连接加密',
};

async function editField(field: Field, draft: Draft, savedPassword: boolean) {
  switch (field) {
    case 'name':
    case 'host':
      draft[field] = (await input(fieldLabels[field], {
        value: draft[field], validateInput: s => s.trim() ? null : '请输入' + fieldLabels[field],
      })).trim();
      break;
    case 'port':
      draft.port = Number(await input('端口', {value: String(draft.port),
        validateInput: s => /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= 65535 ? null : '请输入有效端口'}));
      break;
    case 'username':
      draft.username = await input('用户名（可留空）', {value: draft.username});
      break;
    case 'password':
      if (savedPassword) {
        const preferred = draft.password === undefined ? 'keep' : draft.password === '' ? 'clear' : 'replace';
        const action = await pick('连接密码', [{label:'使用已保存的密码',value:'keep'},
          {label:'输入新密码',value:'replace'}, {label:'清除已保存的密码',value:'clear'}], preferred);
        if (action === 'keep') delete draft.password;
        if (action === 'clear') draft.password = '';
        if (action === 'replace') draft.password = await input('新密码', {password:true, value:draft.password});
      } else {
        draft.password = await input('密码（可留空）', {password:true, value:draft.password});
      }
      break;
    case 'database':
      draft.database = await input(draft.kind === 'mysql' ? '默认数据库（可留空）' : 'Redis 逻辑库编号', {
        value:draft.database,
        validateInput: s => draft.kind !== 'redis' || /^\d+$/.test(s) ? null : '请输入非负整数',
      });
      break;
    case 'environment':
      draft.environment = await pick('连接环境', (Object.keys(environments) as Array<keyof typeof environments>)
        .map(value => ({value,label:environments[value]})), draft.environment);
      break;
    case 'tls':
      draft.tls = await pick('连接加密', [{label:'普通连接',value:'off'}, {label:'TLS（校验证书）',value:'on'}],
        draft.tls ? 'on' : 'off') === 'on';
      break;
  }
}

function description(field: Field, draft: Draft, savedPassword: boolean) {
  if (field === 'password') {
    if (draft.password === undefined && savedPassword) return '使用已保存的密码';
    return draft.password ? '已填写' : '空密码';
  }
  if (field === 'environment') return environments[draft.environment];
  if (field === 'tls') return draft.tls ? 'TLS（校验证书）' : '普通连接';
  return String(draft[field]) || '未填写';
}

export async function editConnection(previous?: Connection): Promise<boolean> {
  try {
    const kind = previous?.kind ?? await pick<Kind>('选择连接类型', [{label:'MySQL',value:'mysql'}, {label:'Redis',value:'redis'}]);
    const draft: Draft = {
      kind, name:previous?.name ?? '', host:previous?.host ?? 'localhost',
      port:previous?.port ?? (kind === 'mysql' ? 3306 : 6379), username:previous?.username ?? '',
      database:previous?.database ?? (kind === 'redis' ? '0' : ''),
      environment:previous?.environment ?? 'unspecified', tls:previous?.tls ?? false,
    };
    const savedPassword = previous?.has_password ?? false;
    const fields = (Object.keys(fieldLabels) as Field[]).filter(field => field !== 'environment' || kind === 'mysql');
    if (!previous) {
      for (const field of fields) await editField(field, draft, savedPassword);
    }

    let feedback = '';
    let preferred: 'save' | 'test' = 'save';
    while (true) {
      const choices = fields.map(value => ({value,label:fieldLabels[value],description:description(value,draft,savedPassword)}));
      const action = await pick<Field | 'save' | 'test'>(feedback || '配置数据库连接 · ' + draft.name, [
        {label:'保存连接',value:'save'}, {label:'测试连接',value:'test'}, ...choices,
      ], preferred);
      if (action === 'save') {
        try {
          await api(previous ? connectionUrl(previous.id) : '/api/connections', previous ? 'PUT' : 'POST', draft);
          return true;
        } catch (error) {
          feedback = '保存失败 · ' + (error instanceof Error ? error.message : '请检查连接设置');
          continue;
        }
      }
      if (action === 'test') {
        try {
          await api('/api/connections/test', 'POST', {...draft, id:previous?.id});
          preferred = 'save';
          feedback = '连接测试成功 · ' + draft.name;
        } catch (error) {
          preferred = 'test';
          feedback = '测试失败 · ' + (error instanceof Error ? error.message : '请检查连接设置');
        }
      } else {
        await editField(action, draft, savedPassword);
        feedback = '';
      }
    }
  } catch (error) {
    if (error instanceof Cancelled) return false;
    throw error;
  }
}
