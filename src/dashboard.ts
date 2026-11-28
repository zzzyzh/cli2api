/**
 * Renders `deployments/index.html`: a static, self-refreshing page listing every deployed
 * API with its usage, plus Codex account quotas from the ctc store.
 */

import type { DeploymentRecord } from "./deployments.js";
import type { CtcAccount } from "./lib/accounts.js";

const STYLE = `
:root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --fg:#1d2330; --muted:#6b7280; --line:#e5e7eb; --accent:#2563eb; --ok:#16a34a; --bad:#dc2626; --warn:#d97706; }
@media (prefers-color-scheme: dark) { :root { --bg:#0f1115; --card:#171a21; --fg:#e6e8ee; --muted:#9aa3b2; --line:#2a2f3a; --accent:#60a5fa; } }
* { box-sizing: border-box; }
body { margin:0; font:14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:var(--bg); color:var(--fg); }
main { max-width:1200px; margin:0 auto; padding:24px; }
header { display:flex; align-items:baseline; justify-content:space-between; gap:16px; flex-wrap:wrap; }
h1 { margin:0; font-size:22px; } h2 { font-size:16px; margin:28px 0 12px; }
.muted { color:var(--muted); } .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12.5px; }
.cards { display:grid; grid-template-columns:repeat(auto-fit, minmax(160px, 1fr)); gap:12px; margin-top:16px; }
.stat, .dep, table { background:var(--card); border:1px solid var(--line); border-radius:10px; }
.stat { padding:14px 16px; } .stat b { display:block; font-size:22px; }
.deps { display:grid; grid-template-columns:repeat(auto-fill, minmax(360px, 1fr)); gap:12px; }
.dep { padding:16px; } .dep.stopped { opacity:.6; }
.dep h3 { margin:0 0 8px; font-size:15px; display:flex; justify-content:space-between; align-items:center; gap:8px; }
.badge { font-size:11px; padding:2px 8px; border-radius:99px; color:#fff; background:var(--muted); }
.badge.running { background:var(--ok); }
.kv { display:grid; grid-template-columns:88px 1fr; gap:3px 10px; }
.kv > span:nth-child(odd) { color:var(--muted); }
.row { display:flex; gap:6px; align-items:center; min-width:0; } .row .mono { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
button { border:1px solid var(--line); background:transparent; color:var(--accent); border-radius:6px; padding:0 6px; font-size:11px; cursor:pointer; }
.nums { display:grid; grid-template-columns:repeat(4, 1fr); gap:6px; margin:12px 0 4px; text-align:center; }
.nums div { border:1px solid var(--line); border-radius:8px; padding:6px 2px; } .nums b { display:block; font-size:15px; }
details { margin-top:8px; } summary { cursor:pointer; color:var(--accent); }
table { width:100%; border-collapse:separate; border-spacing:0; overflow:hidden; }
th, td { text-align:left; padding:6px 10px; border-bottom:1px solid var(--line); font-size:12.5px; white-space:nowrap; }
th { color:var(--muted); font-weight:500; } tr:last-child td { border-bottom:0; }
.bad { color:var(--bad); } .bar { width:120px; height:8px; border-radius:99px; background:var(--line); display:inline-block; vertical-align:middle; overflow:hidden; margin-right:6px; }
.bar i { display:block; height:100%; background:var(--ok); } .bar i.warn { background:var(--warn); } .bar i.bad { background:var(--bad); }
pre { white-space:pre-wrap; word-break:break-all; background:var(--bg); border:1px solid var(--line); border-radius:8px; padding:8px; margin:6px 0; }
.empty { padding:24px; text-align:center; background:var(--card); border:1px dashed var(--line); border-radius:10px; }
`;

const SCRIPT = `
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n ?? 0);
const ago = (iso) => {
  if (!iso) return "—";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return s + "s ago"; if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago"; return Math.floor(s / 86400) + "d ago";
};
const until = (sec) => {
  if (!sec) return "";
  const s = Math.round(sec - Date.now() / 1000);
  if (s <= 0) return "window reset since · outdated"; if (s < 3600) return "resets in " + Math.ceil(s / 60) + "m";
  if (s < 86400) return "resets in " + Math.round(s / 3600) + "h"; return "resets in " + Math.round(s / 86400) + "d";
};
const copyBtn = (text) => '<button data-copy="' + esc(text) + '">copy</button>';
const mask = (k) => k ? k.slice(0, 4) + "…" + k.slice(-4) : "none (any value)";
const approx = (u) => u.estimated_requests ? "≈" : "";

function bar(pct, resetAt) {
  if (pct == null) return '<span class="muted">—</span>';
  const stale = resetAt && resetAt < Date.now() / 1000;
  const cls = stale ? "" : pct >= 90 ? "bad" : pct >= 70 ? "warn" : "";
  return '<span class="bar"' + (stale ? ' style="opacity:.35"' : "") + '><i class="' + cls + '" style="width:' + Math.min(pct, 100) + '%"></i></span>' +
    (stale ? '<span class="muted">' + pct.toFixed(0) + "%</span>" : pct.toFixed(0) + "%");
}

function depCard(d) {
  const u = d.usage;
  const accounts = Object.entries(u.by_account || {});
  const curl = "curl " + d.base_url + "/chat/completions -H 'Content-Type: application/json'" +
    (d.api_key ? " -H 'Authorization: Bearer " + d.api_key + "'" : "") +
    " -d '{\\"model\\":\\"" + d.model_id + "\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"hi\\"}],\\"stream\\":true}'";
  return '<div class="dep ' + d.status + '">' +
    '<h3><span>' + esc(d.name) + '</span><span class="badge ' + d.status + '">' + d.status + '</span></h3>' +
    '<div class="kv">' +
      '<span>backend</span><span>' + esc(d.transport) + '</span>' +
      '<span>model</span><span class="row"><span class="mono">' + esc(d.model_id) + '</span>' + copyBtn(d.model_id) + '</span>' +
      '<span>base url</span><span class="row"><span class="mono">' + esc(d.base_url) + '</span>' + copyBtn(d.base_url) + '</span>' +
      '<span>api key</span><span class="row"><span class="mono">' + esc(mask(d.api_key)) + '</span>' + (d.api_key ? copyBtn(d.api_key) : "") + '</span>' +
      (d.accounts.length ? '<span>accounts</span><span>' + esc(d.accounts.join(", ")) + '</span>' : "") +
      '<span>started</span><span>' + ago(d.started_at) + (d.status === "running" ? " · pid " + d.pid : " · stopped " + ago(d.stopped_at)) + '</span>' +
    '</div>' +
    '<div class="nums">' +
      '<div><b>' + u.requests + '</b><span class="muted">requests</span></div>' +
      '<div><b class="' + (u.errors ? "bad" : "") + '">' + u.errors + '</b><span class="muted">errors</span></div>' +
      '<div><b>' + approx(u) + num(u.prompt_tokens) + '</b><span class="muted">tokens in</span></div>' +
      '<div><b>' + approx(u) + num(u.completion_tokens) + '</b><span class="muted">tokens out</span></div>' +
    '</div>' +
    '<div class="muted">last request ' + ago(u.last_request_at) + (u.cached_tokens ? " · cached " + num(u.cached_tokens) : "") + '</div>' +
    '<details data-key="' + esc(d.name) + '"><summary>details</summary>' +
      (accounts.length ? '<table><tr><th>account</th><th>requests</th><th>errors</th><th>in</th><th>out</th></tr>' +
        accounts.map(([k, t]) => '<tr><td>' + esc(k) + '</td><td>' + t.requests + '</td><td>' + t.errors + '</td><td>' + num(t.prompt_tokens) + '</td><td>' + num(t.completion_tokens) + '</td></tr>').join("") +
        '</table>' : "") +
      '<p class="muted">recent requests</p>' +
      (d.recent.length ? '<table><tr><th>when</th><th>endpoint</th><th>in / out</th><th>time</th><th></th></tr>' +
        d.recent.map((r) => '<tr><td>' + ago(r.at) + '</td><td>' + esc(r.endpoint.replace("/v1/", "")) + (r.stream ? " ⇢" : "") + (r.account ? " · " + esc(r.account) : "") +
          '</td><td>' + (r.estimated ? "≈" : "") + num(r.prompt_tokens) + " / " + num(r.completion_tokens) + '</td><td>' + (r.ms / 1000).toFixed(1) + 's</td><td class="' + (r.ok ? "" : "bad") + '" title="' + esc(r.error) + '">' + (r.ok ? "ok" : "error") + '</td></tr>').join("") +
        '</table>' : '<p class="muted">none yet</p>') +
      '<p class="muted">try it ' + copyBtn(curl) + '</p><pre class="mono">' + esc(curl) + '</pre>' +
      '<p class="muted">command</p><pre class="mono">' + esc(d.command) + '</pre>' +
      (d.log_file ? '<p class="muted">log: <span class="mono">' + esc(d.log_file) + '</span></p>' : "") +
    '</details></div>';
}

function render() {
  const running = DATA.records.filter((d) => d.status === "running");
  const sum = (k) => DATA.records.reduce((a, d) => a + (d.usage[k] || 0), 0);
  const anyApprox = DATA.records.some((d) => d.usage.estimated_requests);
  $("#generated").textContent = "updated " + ago(DATA.generatedAt);
  $("#cards").innerHTML = [
    ["running APIs", running.length + " / " + DATA.records.length],
    ["requests", num(sum("requests")) + (sum("errors") ? " (" + sum("errors") + " err)" : "")],
    ["tokens in", (anyApprox ? "≈" : "") + num(sum("prompt_tokens"))],
    ["tokens out", (anyApprox ? "≈" : "") + num(sum("completion_tokens"))],
  ].map(([k, v]) => '<div class="stat"><span class="muted">' + k + '</span><b>' + v + '</b></div>').join("");
  $("#deps").innerHTML = DATA.records.length
    ? DATA.records.map(depCard).join("")
    : '<div class="empty muted">No deployments yet. Start one with <span class="mono">cli2api codex &lt;model&gt; &lt;effort&gt;</span></div>';
  $("#accounts-section").hidden = !DATA.accounts.length;
  const login = { live: '<span class="badge running">live</span>', ok: "", expired: ' <span class="bad">login expired</span>', missing: ' <span class="bad">no login</span>' };
  $("#accounts").innerHTML = '<tr><th>account</th><th>plan</th><th>5-hour window</th><th>weekly</th><th>quota data</th></tr>' +
    DATA.accounts.map((a) => '<tr><td>' + esc(a.label) + " " + (login[a.login] || "") +
      '</td><td>' + esc(a.plan || "") + '</td><td>' + bar(a.usage?.fiveHourPercent, a.usage?.fiveHourResetAt) + ' <span class="muted">' + until(a.usage?.fiveHourResetAt) +
      '</span></td><td>' + bar(a.usage?.weekPercent, a.usage?.weekResetAt) + ' <span class="muted">' + until(a.usage?.weekResetAt) +
      '</span></td><td class="muted">' + (a.usage?.fetchedAt ? ago(new Date(a.usage.fetchedAt * 1000).toISOString()) : "—") + '</td></tr>').join("");

  const open = JSON.parse(localStorage.getItem("cli2api-open") || "[]");
  document.querySelectorAll("details[data-key]").forEach((el) => {
    el.open = open.includes(el.dataset.key);
    el.addEventListener("toggle", () => {
      const keys = new Set(JSON.parse(localStorage.getItem("cli2api-open") || "[]"));
      el.open ? keys.add(el.dataset.key) : keys.delete(el.dataset.key);
      localStorage.setItem("cli2api-open", JSON.stringify([...keys]));
    });
  });
}

document.addEventListener("click", (e) => {
  const text = e.target?.dataset?.copy;
  if (text == null) return;
  navigator.clipboard.writeText(text).then(() => { e.target.textContent = "copied"; setTimeout(() => (e.target.textContent = "copy"), 1200); });
});
const auto = $("#auto");
auto.checked = localStorage.getItem("cli2api-auto") !== "0";
auto.addEventListener("change", () => localStorage.setItem("cli2api-auto", auto.checked ? "1" : "0"));
setInterval(() => { if (auto.checked) location.reload(); }, 5000);
render();
`;

export function renderDashboard(records: DeploymentRecord[], accounts: CtcAccount[]): string {
  const data = JSON.stringify({
    generatedAt: new Date().toISOString(),
    records,
    accounts: accounts.map(({ label, plan, login, usage }) => ({ label, plan, login, usage })),
  }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>cli2api</title>
<style>${STYLE}</style>
</head>
<body>
<main>
  <header>
    <h1>cli2api</h1>
    <span class="muted"><span id="generated"></span> · <label><input type="checkbox" id="auto"> auto refresh</label></span>
  </header>
  <div class="cards" id="cards"></div>
  <h2>APIs</h2>
  <div class="deps" id="deps"></div>
  <section id="accounts-section">
    <h2>Codex accounts <span class="muted">(quota as last fetched by ctc)</span></h2>
    <table id="accounts"></table>
  </section>
</main>
<script>const DATA = ${data};</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
