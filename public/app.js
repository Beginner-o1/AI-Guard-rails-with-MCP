// Dashboard client. Talks to the backend over REST for actions and a single
// WebSocket for live updates (policy changes, log lines, approvals, usage).
// No polling: every panel re-renders from pushed events.

const $ = (sel) => document.querySelector(sel);
const api = (path, opts) =>
  fetch(path, { headers: { "Content-Type": "application/json" }, ...opts }).then((r) =>
    r.status === 204 ? null : r.json()
  );

let conversationId = null;

// ── WebSocket: the live channel that makes edits propagate without restart ──
function connectWs() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => setConn(true);
  ws.onclose = () => {
    setConn(false);
    setTimeout(connectWs, 1500);
  };
  ws.onmessage = (e) => {
    const { type, payload } = JSON.parse(e.data);
    if (type === "policies") renderRules(payload);
    else if (type === "log") appendLog(payload);
    else if (type === "approval_requested" || type === "approval_resolved") loadApprovals();
    else if (type === "usage") renderUsage(payload.usage);
  };
}
function setConn(on) {
  const el = $("#conn");
  el.textContent = on ? "live" : "disconnected";
  el.className = "pill " + (on ? "pill-on" : "pill-off");
}

// ── Tools (discovered live from MCP servers) ────────────────────────────────
async function loadTools() {
  const tools = await api("/api/tools");
  $("#tool-count").textContent = `(${tools.length})`;
  // populate the rule-form tool dropdown
  const sel = $("#rule-tool");
  sel.innerHTML = '<option value="*">* (all tools)</option>';
  for (const t of tools) {
    const o = document.createElement("option");
    o.value = t.qualifiedName;
    o.textContent = t.qualifiedName;
    sel.appendChild(o);
  }
  // render the tool list with quick-action buttons
  const ul = $("#tools");
  ul.innerHTML = "";
  if (!tools.length) ul.innerHTML = '<li class="empty">No tools discovered.</li>';
  for (const t of tools) {
    const li = document.createElement("li");
    li.innerHTML = `
      <div class="meta">
        <span class="name">${t.qualifiedName}</span>
        <span class="sub">${esc(t.description || "")}</span>
      </div>
      <div class="actions">
        <button class="ghost" data-block="${t.qualifiedName}">block</button>
        <button class="ghost" data-approval="${t.qualifiedName}">approve</button>
      </div>`;
    ul.appendChild(li);
  }
  ul.querySelectorAll("[data-block]").forEach((b) =>
    b.onclick = () => quickRule("block", b.dataset.block)
  );
  ul.querySelectorAll("[data-approval]").forEach((b) =>
    b.onclick = () => quickRule("approval", b.dataset.approval)
  );
}
function quickRule(type, tool) {
  api("/api/policies", {
    method: "POST",
    body: JSON.stringify({
      type,
      tool,
      enabled: true,
      description:
        type === "block" ? `Quick-blocked ${tool}` : `Quick approval gate for ${tool}`,
    }),
  });
}

// ── Rules ───────────────────────────────────────────────────────────────────
async function loadRules() {
  renderRules(await api("/api/policies"));
}
function renderRules(rules) {
  const ul = $("#rules");
  ul.innerHTML = "";
  if (!rules.length) {
    ul.innerHTML = '<li class="empty">No rules yet.</li>';
    return;
  }
  for (const r of rules) {
    const li = document.createElement("li");
    const detail =
      r.type === "validation"
        ? `${r.argument} ${r.operator} "${esc(r.value || "")}"`
        : esc(r.description || "");
    li.innerHTML = `
      <div class="meta">
        <span class="name">
          <span class="tag ${r.enabled ? r.type : "off"}">${r.type}</span>
          ${r.tool}
        </span>
        <span class="sub">${detail}</span>
      </div>
      <div class="actions">
        <button class="ghost" data-toggle="${r.id}">${r.enabled ? "disable" : "enable"}</button>
        <button class="danger" data-del="${r.id}">×</button>
      </div>`;
    li.querySelector("[data-toggle]").onclick = () =>
      api(`/api/policies/${r.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !r.enabled }),
      });
    li.querySelector("[data-del]").onclick = () =>
      api(`/api/policies/${r.id}`, { method: "DELETE" });
    ul.appendChild(li);
  }
}

$("#rule-type").onchange = (e) => {
  $("#validation-fields").classList.toggle("hidden", e.target.value !== "validation");
};
$("#rule-form").onsubmit = (e) => {
  e.preventDefault();
  const type = $("#rule-type").value;
  const body = {
    type,
    tool: $("#rule-tool").value,
    enabled: true,
    description: $("#rule-desc").value || undefined,
  };
  if (type === "validation") {
    body.argument = $("#rule-arg").value;
    body.operator = $("#rule-op").value;
    body.value = $("#rule-value").value;
  }
  api("/api/policies", { method: "POST", body: JSON.stringify(body) });
  e.target.reset();
  $("#validation-fields").classList.add("hidden");
};

// ── Approvals ───────────────────────────────────────────────────────────────
async function loadApprovals() {
  const items = await api("/api/approvals");
  const ul = $("#approvals");
  ul.innerHTML = "";
  if (!items.length) {
    ul.innerHTML = '<li class="empty">No pending approvals.</li>';
    return;
  }
  for (const a of items) {
    const li = document.createElement("li");
    li.innerHTML = `
      <div class="meta">
        <span class="name">${a.toolQualifiedName}</span>
        <span class="sub">${esc(a.reasons.join("; "))}</span>
        <span class="sub">args: ${esc(JSON.stringify(a.args))}</span>
      </div>
      <div class="actions">
        <button class="ok" data-ok="${a.id}">approve</button>
        <button class="danger" data-no="${a.id}">deny</button>
      </div>`;
    li.querySelector("[data-ok]").onclick = () => resolveApproval(a.id, "approved");
    li.querySelector("[data-no]").onclick = () => resolveApproval(a.id, "denied");
    ul.appendChild(li);
  }
}
function resolveApproval(id, decision) {
  api(`/api/approvals/${id}`, { method: "POST", body: JSON.stringify({ decision }) });
}

// ── Chat ────────────────────────────────────────────────────────────────────
$("#chat-form").onsubmit = async (e) => {
  e.preventDefault();
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text) return;
  addMsg("user", text);
  input.value = "";
  try {
    const res = await api("/api/chat", {
      method: "POST",
      body: JSON.stringify({ conversationId, message: text }),
    });
    conversationId = res.conversationId;
    addMsg("assistant", res.reply);
  } catch {
    addMsg("assistant", "(request failed)");
  }
};
function addMsg(role, text) {
  const div = document.createElement("div");
  div.className = "msg " + role;
  div.textContent = text;
  $("#messages").appendChild(div);
  $("#messages").scrollTop = $("#messages").scrollHeight;
}
function renderUsage(usage) {
  if (!usage) return;
  const cost = usage.costUsd ? ` · cost: $${usage.costUsd.toFixed(4)}` : "";
  $("#usage").textContent = `Token usage — in: ${usage.inputTokens}, out: ${usage.outputTokens} (≈ ${
    usage.inputTokens + usage.outputTokens
  } total)${cost}`;
}

// ── Live log ────────────────────────────────────────────────────────────────
function appendLog(ev) {
  const div = document.createElement("div");
  div.className = "line";
  const detail = ev.tool ? `${ev.tool} ${summarize(ev.detail)}` : summarize(ev.detail);
  div.innerHTML = `<span class="t">${ev.ts.slice(11, 19)}</span><span class="ev ${ev.type}">${ev.type}</span><span>${esc(detail)}</span>`;
  const log = $("#log");
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}
function summarize(detail) {
  if (detail == null) return "";
  if (detail.text) return String(detail.text).slice(0, 120);
  if (detail.reasons) return detail.reasons.join("; ");
  if (detail.args !== undefined) return JSON.stringify(detail.args);
  return JSON.stringify(detail).slice(0, 120);
}

// ── utils ───────────────────────────────────────────────────────────────────
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// ── boot ────────────────────────────────────────────────────────────────────
connectWs();
loadTools();
loadRules();
loadApprovals();
