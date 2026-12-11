// Offsets are UTF-16 positions, as in TextDocument.offsetAt/positionAt.
export function statementAt(sql: string, cursor: number): {start: number; end: number} | undefined {
  let start = -1;
  let end = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }

    const block = sql.startsWith('/*', i);
    const line = ch === '#' || (sql.startsWith('--', i) && sql.charCodeAt(i + 2) <= 32);
    if (block || line) {
      const commentStart = i;
      if (block) {
        const close = sql.indexOf('*/', i + 2);
        i = close < 0 ? sql.length : close + 2;
      } else {
        while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++;
      }
      // Version comments can contain executable SQL, and optimizer hints
      // belong to the statement. Ordinary leading comments stay outside it.
      const executable = block && sql[commentStart + 2] === '!';
      if (!executable && cursor >= commentStart && cursor < i) return;
      if (executable && start < 0) start = commentStart;
      if (start >= 0) end = i;
      continue;
    }

    if (ch === ';') {
      const after = ++i;
      const atLineEnd = cursor === after && (after === sql.length || /[\r\n]/.test(sql[after]));
      if (start >= 0 && cursor >= start && (cursor < after || atLineEnd)) return {start, end: after};
      if (cursor < after) return;
      start = -1;
      continue;
    }

    if (start < 0) {
      if (sql.slice(i, i + 9).toUpperCase() === 'DELIMITER' && /\s/.test(sql[i + 9] || '')) {
        if (cursor < i) return;
        throw new Error('此脚本使用了 DELIMITER，请选中完整 SQL（不含自定义结束符）后执行');
      }
      start = i;
    }
    i++;
    if (ch === "'" || ch === '"' || ch === '`') {
      while (i < sql.length) {
        const next = sql[i++];
        if (next === ch) {
          if (sql[i] !== ch) break;
          i++;
        } else if (next === '\\' && ch !== '`' && i < sql.length) i++;
      }
    }
    end = i;
  }
  if (start >= 0 && cursor >= start && cursor <= end) return {start, end};
}
