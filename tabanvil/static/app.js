const app = document.querySelector("#app");
const modal = document.querySelector("#modal");
const logout = document.querySelector("#logout");
const base = "/api/connections";
let generation = 0;
let authenticated = false;

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}
function group(tag, className, ...children) {
  const node = el(tag, className);
  node.append(...children);
  return node;
}
function button(title, click, className = "") {
  const node = el("button", className, title);
  node.type = "button";
  node.addEventListener("click", click);
  return node;
}
function link(title, url, className = "") {
  const node = el("a", className, title);
  node.href = url;
  return node;
}
function field(title, input) {
  return group("label", "", document.createTextNode(title), input);
}
function feedback() {
  const node = el("p", "feedback");
  node.setAttribute("role", "status");
  return node;
}
function report(node, message = "", error = false) {
  node.classList.toggle("error", error);
  node.textContent = message;
}
async function action(trigger, status, work) {
  if (trigger.disabled) return;
  trigger.disabled = true;
  report(status, "正在处理…");
  try {
    const message = await work();
    report(status, message || "");
  } catch (err) {
    report(status, err.message, true);
  } finally {
    trigger.disabled = false;
  }
}
async function api(url, method = "GET", body) {
  const options = {method, credentials: "same-origin", cache: "no-store"};
  if (body !== undefined) {
    options.headers = {"Content-Type": "application/json"};
    options.body = JSON.stringify(body);
  }
  const res = await fetch(url, options);
  if (!res.ok) {
    if (res.status === 401 && url !== "/api/login" && authenticated) showLogin("会话已过期，请重新登录。");
    const data = await res.json().catch(() => ({}));
    const msg = typeof data.detail === "string" ? data.detail : "请求失败（HTTP " + res.status + "）";
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}
function showLogin(message = "") {
  generation++;
  authenticated = false;
  logout.hidden = true;
  if (modal.open) modal.close();
  const view = document.querySelector("#login-view").content.cloneNode(true);
  app.replaceChildren(view);
  const form = app.querySelector("form");
  const status = form.querySelector(".feedback");
  report(status, message);
  form.elements.password.focus();
  form.addEventListener("submit", event => {
    event.preventDefault();
    action(form.querySelector("button"), status, async () => {
      await api("/api/login", "POST", {password:form.elements.password.value});
      form.reset();
      await load();
    });
  });
}
logout.addEventListener("click", async () => {
  logout.disabled = true;
  try {
    await api("/api/logout", "POST");
    history.replaceState(null, "", location.pathname);
    showLogin();
  } catch (err) {
    if (authenticated) window.alert(err.message);
  } finally {
    logout.disabled = false;
  }
});
async function load() {
  const current = ++generation;
  if (modal.open) modal.close();
  app.replaceChildren(el("p", "loading", "正在打开工作台…"));
  try {
    const [spaces, connections] = await Promise.all([api("/api/workspaces"), api(base)]);
    if (current !== generation) return;
    authenticated = true;
    logout.hidden = false;
    const returnPath = new URLSearchParams(location.search).get("return_to");
    if (returnPath && returnPath.startsWith("/ide")) {
      const target = new URL(returnPath, location.origin);
      if (target.origin === location.origin && (target.pathname === "/ide" || target.pathname.startsWith("/ide/"))) {
        if (!target.hash) target.hash = location.hash;
        location.replace(target.href);
        return;
      }
    }
    const match = location.hash.match(/^#\/connections\/(\d+)$/);
    const connection = match && connections.find(c => c.id === Number(match[1]));
    if (connection) connectionView(connection);
    else dashboard(spaces, connections);
  } catch (err) {
    if (current !== generation) return;
    if (err.status === 401) return showLogin();
    app.replaceChildren(el("p", "feedback error", err.message), button("重试", load));
  }
}
const mysqlEnvironments = {unspecified:"未标记环境", development:"开发环境", test:"测试环境", staging:"预发布环境", production:"生产环境"};
function connectionDescription(c) {
  const kind = c.kind === "mysql" ? "MySQL · " + mysqlEnvironments[c.environment || "unspecified"] : "Redis";
  return kind + " · " + c.host + ":" + c.port;
}
function dashboard(spaces, connections) {
  const spacesList = el("div", "tiles");
  for (const space of spaces) {
    const tile = link("", space.url, "panel workspace");
    const details = group("div", "", el("p", "item-name", space.name), el("p", "sub", space.path));
    if (space.git) {
      const changes = space.git.changed_files ? `${space.git.changed_files} 个文件待提交` : "工作区干净";
      details.append(el("p", "sub", `${space.git.branch} · ${changes}`));
    } else {
      details.append(el("p", "sub", "Git 状态不可用"));
    }
    if (space.last_opened_at) {
      const lastOpened = new Date(space.last_opened_at).toLocaleString("zh-CN", {
        dateStyle: "short", timeStyle: "short",
      });
      details.append(el("p", "sub", "上次打开 " + lastOpened));
    }
    tile.append(el("span", "file-icon", "</>"), details, el("span", "arrow", "↗"));
    spacesList.append(tile);
  }
  if (!spaces.length) spacesList.append(el("p", "empty panel", "尚未登记工作空间。请在开发机上添加项目目录。"));
  const rows = el("div", "panel rows");
  for (const c of connections) {
    const kind = c.kind === "mysql" ? "MySQL" : "Redis";
    rows.append(group("div", "record", el("span", "kind-icon " + c.kind, kind === "MySQL" ? "SQL" : "R"),
      group("div", "record-name", el("p", "item-name", c.name), el("p", "sub", connectionDescription(c))),
      group("div", "actions", button("编辑", () => editConnection(c), "link-btn"),
        link("打开 →", "#/connections/" + c.id, "button"))));
  }
  if (!connections.length) rows.append(el("p", "empty", "还没有保存的连接。添加 MySQL 或 Redis 后，即可在这里打开。"));
  const heading = (title, count) => group("h2", "", document.createTextNode(title), el("span", "count", String(count)));
  app.replaceChildren(group("div", "page-head", el("h1", "", "开发工作台")),
    group("section", "section", group("div", "heading", heading("工作空间", spaces.length)), spacesList),
    group("section", "section", group("div", "heading", heading("中间件连接", connections.length),
      button("＋ 新建连接", () => editConnection(), "primary")), rows));
}
function editConnection(c) {
  modal.replaceChildren(document.querySelector("#connection-form").content.cloneNode(true));
  const form = modal.querySelector("form");
  const f = form.elements;
  const status = form.querySelector(".feedback");
  for (const [value, label] of Object.entries(mysqlEnvironments)) f.environment.add(new Option(label, value));
  f.environment.value = c?.environment || "unspecified";
  form.querySelector("h2").textContent = c ? "编辑连接" : "新建连接";
  if (c) {
    for (const key of ["kind", "name", "host", "port", "username", "database"]) f.namedItem(key).value = c[key];
    f.tls.checked = c.tls;
    f.password.placeholder = c.has_password ? "留空以使用已保存的密码" : "";
    f.clear.parentElement.hidden = !c.has_password;
    f.clear.onchange = () => { f.password.disabled = f.clear.checked; };
    form.querySelector(".actions").prepend(button("删除连接", async event => {
      if (!window.confirm("删除已保存的连接“" + c.name + "”？")) return;
      await action(event.currentTarget, status, async () => {
        await api(base + "/" + c.id, "DELETE");
        modal.close();
        if (location.hash.startsWith("#/connections/")) location.hash = "/";
        else await load();
      });
    }, "danger"));
  }
  function setKind(reset) {
    const redis = f.kind.value === "redis";
    f.environment.parentElement.hidden = redis;
    form.querySelector(".database-label").textContent = redis ? "逻辑库编号" : "默认数据库";
    f.database.type = redis ? "number" : "text";
    f.database.min = "0";
    f.database.placeholder = redis ? "0" : "可选";
    if (reset) {
      f.port.value = redis ? 6379 : 3306;
      f.database.value = redis ? "0" : "";
    }
  }
  setKind(false);
  f.kind.onchange = () => setKind(true);
  form.querySelector(".close").onclick = () => modal.close();
  function values() {
    const cfg = {kind:f.kind.value, name:f.namedItem("name").value.trim(), host:f.host.value.trim(),
      port:Number(f.port.value), username:f.username.value, database:f.database.value, tls:f.tls.checked};
    cfg.environment = f.kind.value === "mysql" ? f.environment.value : "unspecified";
    if (!c || f.clear.checked || f.password.value) cfg.password = f.clear.checked ? "" : f.password.value;
    return cfg;
  }
  form.querySelector(".test").onclick = event => {
    if (!form.reportValidity()) return;
    action(event.currentTarget, status, async () => {
      await api(base + "/test", "POST", c ? {...values(), id:c.id} : values());
      return "连接成功";
    });
  };
  form.onsubmit = event => {
    event.preventDefault();
    action(form.querySelector('[type="submit"]'), status, async () => {
      await api(c ? base + "/" + c.id : base, c ? "PUT" : "POST", values());
      modal.close();
      await load();
    });
  };
  modal.showModal();
  f.namedItem("name").focus();
}
modal.addEventListener("close", () => modal.replaceChildren());
function connectionView(c) {
  const status = feedback();
  const controls = group("div", "actions", button("测试连接", event => action(event.currentTarget, status, async () => {
    await api(base + "/" + c.id + "/test", "POST");
    return "连接成功";
  })), button("编辑连接", () => editConnection(c)));
  const panes = el("div", "console");
  app.replaceChildren(link("← 返回工作台", "#/", "crumb"),
    group("div", "page-head", group("div", "row", el("h1", "item-name", c.name), controls),
      el("p", "sub", connectionDescription(c)), status), panes);
  if (c.kind === "mysql") mysqlView(c, panes);
  else redisView(c, panes);
}
function mysqlView(c, panes) {
  const prefix = base + "/" + c.id + "/mysql";
  const select = el("select");
  const tables = el("div", "list");
  const sql = el("textarea");
  sql.spellcheck = false;
  sql.placeholder = "SELECT …";
  const result = el("div");
  const schemaStatus = feedback();
  const queryStatus = feedback();
  const target = el("p", c.environment === "production" ? "sql-target production" : "sql-target");
  function updateTarget() {
    target.textContent = connectionDescription(c) + " / " + (select.value || "未选择数据库");
  }
  updateTarget();
  let schemaVersion = 0;
  async function listTables() {
    updateTarget();
    const version = ++schemaVersion;
    tables.replaceChildren();
    report(schemaStatus);
    if (!select.value) return;
    try {
      const data = await api(prefix + "/tables?" + new URLSearchParams({database:select.value}));
      if (version !== schemaVersion) return;
      for (const name of data.items) tables.append(button(name, () => {
        sql.value = "SELECT * FROM " + "`" + name.replaceAll("`", "``") + "`" + " LIMIT 100";
        sql.focus();
      }));
      if (!data.items.length) report(schemaStatus, "当前库没有数据表。");
    } catch (err) {
      if (version === schemaVersion) report(schemaStatus, err.message, true);
    }
  }
  async function databases() {
    report(schemaStatus, "正在读取数据库…");
    try {
      const data = await api(prefix + "/databases");
      const previous = select.options.length ? select.value : c.database;
      select.replaceChildren(new Option("未选择数据库", ""));
      for (const name of data.items) select.add(new Option(name, name));
      select.value = data.items.includes(previous) ? previous : "";
      await listTables();
    } catch (err) { report(schemaStatus, err.message, true); }
  }
  select.onchange = listTables;
  const run = button("执行 SQL", event => action(event.currentTarget, queryStatus, async () => {
    const statement = sql.value.trim();
    if (!statement) throw new Error("请输入一条 SQL 语句。");
    result.replaceChildren();
    const data = await api(prefix + "/query", "POST", {database:select.value, sql:statement});
    if (data.columns.length) {
      const thead = el("tr");
      for (const name of data.columns) thead.append(el("th", "", name));
      const body = el("tbody");
      for (const row of data.rows) {
        const tr = el("tr");
        for (const value of row) tr.append(el("td", "", value === null ? "NULL" : String(value)));
        body.append(tr);
      }
      result.append(group("div", "table-wrap", group("table", "", group("thead", "", thead), body)));
      return "返回 " + data.rows.length + " 行" + (data.truncated ? "（仅显示部分结果）" : "");
    }
    return "执行完成，影响 " + (data.affected ?? 0) + " 行。";
  }), "primary");
  panes.append(group("section", "panel pane", group("div", "heading", el("h2", "", "库表"),
    button("刷新", databases, "link-btn")), field("数据库", select), schemaStatus, tables),
    group("section", "panel pane", el("h2", "", "SQL 查询"), field("语句", sql),
      group("div", "actions sql-actions", target, run), queryStatus, result));
  databases();
}
function redisView(c, panes) {
  const prefix = base + "/" + c.id + "/redis";
  const db = el("input");
  db.type = "number"; db.min = "0"; db.required = true; db.value = c.database || "0";
  const pattern = el("input"); pattern.value = "*"; pattern.spellcheck = false;
  const keys = el("div", "list");
  const detail = el("div");
  const keyStatus = feedback();
  const valueStatus = feedback();
  const more = button("下一页", () => scan(false));
  more.hidden = true;
  let cursor = "0";
  let selectedDb = db.value;
  let selectedPattern = pattern.value;
  let scanVersion = 0;
  let valueVersion = 0;
  async function inspect(item) {
    const version = ++valueVersion;
    detail.replaceChildren();
    report(valueStatus, "正在读取键值…");
    try {
      const data = await api(prefix + "/value?" + new URLSearchParams({db:selectedDb, token:item.token}));
      if (version !== valueVersion) return;
      const ttl = data.ttl === -1 ? "永久" : data.ttl === -2 ? "键已失效" : data.ttl + " 秒";
      detail.append(el("h3", "mono", item.key || "（空键名）"), el("p", "sub", data.type + " · TTL " + ttl),
        el("pre", "", typeof data.value === "string" ? data.value : JSON.stringify(data.value, null, 2)));
      report(valueStatus, data.truncated ? "仅显示部分内容。" : "");
    } catch (err) { if (version === valueVersion) report(valueStatus, err.message, true); }
  }
  async function scan(reset) {
    const version = ++scanVersion;
    if (reset) {
      selectedDb = db.value; selectedPattern = pattern.value;
      cursor = "0"; valueVersion++;
      detail.replaceChildren(); keys.replaceChildren(); report(valueStatus, "选择键以查看内容。");
    }
    report(keyStatus, "正在扫描…"); more.hidden = true;
    try {
      const data = await api(prefix + "/keys?" + new URLSearchParams({db:selectedDb, pattern:selectedPattern, cursor}));
      if (version !== scanVersion) return;
      cursor = data.cursor;
      keys.replaceChildren();
      for (const item of data.keys) keys.append(button(item.key || "（空键名）", () => inspect(item)));
      more.hidden = String(cursor) === "0";
      report(keyStatus, data.keys.length ? "本页 " + data.keys.length + " 个键" : "本页没有匹配的键。");
    } catch (err) {
      if (version === scanVersion) { more.hidden = reset; report(keyStatus, err.message, true); }
    }
  }
  const submit = el("button", "primary", "扫描键");
  submit.type = "submit";
  const form = group("form", "compact", field("逻辑库编号", db), field("键名模式", pattern), submit);
  form.onsubmit = event => { event.preventDefault(); scan(true); };
  panes.append(group("section", "panel pane", el("h2", "", "键浏览器"), form, keyStatus, keys, more),
    group("section", "panel pane", el("h2", "", "键详情"), valueStatus, detail));
  scan(true);
}
window.addEventListener("hashchange", load);
load();
