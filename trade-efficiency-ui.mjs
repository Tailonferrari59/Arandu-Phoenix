const $ = (id) => document.getElementById(id);
const fmt = (n, digits = 2) => n === null || n === undefined ? "--" : Number(n).toLocaleString("pt-BR", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const escape = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const tone = (n) => n > 0 ? "positive" : n < 0 ? "negative" : "muted";
const accountName = (s) => s === "unknown" ? "Conta nao identificada" : s;
let report, page = 0, sequence = 0;

function updateOptions(id, values, label) {
  const selected = $(id).value;
  const first = $(id).options[0].cloneNode(true);
  $(id).replaceChildren(first);
  for (const value of values) { const option = document.createElement("option"); option.value = value; option.textContent = label(value); $(id).append(option); }
  if ([...$(id).options].some((o) => o.value === selected)) $(id).value = selected;
}
function drawChart() {
  const canvas = $("chart"), width = canvas.clientWidth, height = Math.max(140, (report?.groups.length || 1) * 45 + 40);
  canvas.style.height = height + "px";
  const dpr = window.devicePixelRatio || 1; canvas.width = width * dpr; canvas.height = height * dpr;
  const ctx = canvas.getContext("2d"); ctx.scale(dpr, dpr); ctx.font = "12px Segoe UI";
  const groups = report?.groups || [];
  if (!groups.length) { ctx.fillStyle = "#606a74"; ctx.fillText("Sem operacoes neste periodo.", 12, 30); return; }
  const labelWidth = width < 500 ? 105 : 190, available = Math.max(30, width - labelWidth - 65);
  const max = Math.max(1, ...groups.flatMap((g) => [g.meanMfeR || 0, g.meanMaeR || 0]));
  ctx.fillStyle = "#087557"; ctx.fillRect(labelWidth, 2, 10, 10); ctx.fillText("MFE", labelWidth + 15, 12);
  ctx.fillStyle = "#ba263a"; ctx.fillRect(labelWidth + 65, 2, 10, 10); ctx.fillText("MAE", labelWidth + 80, 12);
  groups.forEach((g, i) => {
    const y = 35 + i * 45; ctx.fillStyle = "#38424c";
    ctx.fillText(g.symbol, 0, y + 7); ctx.font = "10px Segoe UI"; ctx.fillText(accountName(g.account), 0, y + 21); ctx.font = "12px Segoe UI";
    [[g.meanMfeR, "#19936e"], [g.meanMaeR, "#cf4054"]].forEach(([value, color], j) => {
      ctx.fillStyle = color; const bar = Math.max(0, (value || 0) / max * available);
      ctx.fillRect(labelWidth, y - 4 + j * 16, bar, 10); ctx.fillText(fmt(value) + "R", labelWidth + bar + 5, y + 5 + j * 16);
    });
  });
}
function renderRows() {
  const pages = Math.max(1, Math.ceil(report.rows.length / 50)); page = Math.min(page, pages - 1);
  $("trades").innerHTML = report.rows.slice(page * 50, page * 50 + 50).map((r) => {
    const tooltip = `Entrada: ${r.opened || "nao vinculada"} @ ${fmt(r.entry)} | Saida @ ${fmt(r.close)} | MFE preco ${fmt(r.mfe)} | MAE preco ${fmt(r.mae)} | ${r.quality}`;
    return `<tr title="${escape(tooltip)}"><td>${escape(r.closed)}</td><td>${escape(accountName(r.account))}</td><td>${escape(r.symbol)} / ${escape(r.direction)}</td><td class="num">${fmt(r.lot)}</td><td class="num">${r.durationSeconds === null ? "--" : fmt(r.durationSeconds / 60, 1) + " min"}</td><td class="num ${tone(r.result)}">${fmt(r.result)}</td><td class="num">${fmt(r.mfeR)}</td><td class="num">${fmt(r.maeR)}</td><td class="num">${fmt(r.givebackR)}</td><td>${escape(r.closeReason)}</td><td>${escape(r.diagnosis)}</td></tr>`;
  }).join("") || '<tr><td colspan="11" class="empty">Sem operacoes neste filtro.</td></tr>';
  $("pageLabel").textContent = `${page + 1} / ${pages}`; $("previous").disabled = page === 0; $("next").disabled = page >= pages - 1;
}
async function refresh() {
  const ownSequence = ++sequence; $("refresh").disabled = true;
  $("status").classList.remove("error"); $("status").textContent = "Lendo registros...";
  const query = new URLSearchParams(Object.fromEntries(["account", "symbol", "period", "month"].map((id) => [id, $(id).value])));
  try {
    const response = await fetch(`/api/trade-efficiency?${query}`, { cache: "no-store" });
    if (!response.ok) throw new Error("Historico indisponivel. Tente atualizar.");
    const nextReport = await response.json(); if (ownSequence !== sequence) return;
    report = nextReport; page = 0;
    updateOptions("account", report.accounts, accountName); updateOptions("month", report.months, (x) => x);
    $("events").textContent = report.total.events; $("result").textContent = fmt(report.total.result); $("result").className = tone(report.total.result);
    $("afterAdvance").textContent = report.total.lossesAfterAdvance; $("littleAdvance").textContent = report.total.lossesLittleAdvance;
    $("coverage").textContent = `${report.total.measured} com metricas / ${report.total.missing} sem metricas${report.truncated ? " | ultimas 500 saidas na tabela" : ""}`;
    $("groups").innerHTML = report.groups.map((g) => `<tr><td>${escape(accountName(g.account))} / ${escape(g.symbol)}</td><td class="num">${g.events}</td><td class="num">${g.measured}</td><td class="num ${tone(g.result)}">${fmt(g.result)}</td><td class="num">${fmt(g.meanMfeR)}</td><td class="num">${fmt(g.meanMaeR)}</td><td class="num">${fmt(g.meanGivebackR)}</td><td class="num">${g.stopLossExits}</td></tr>`).join("") || '<tr><td colspan="8" class="empty">Sem operacoes neste filtro.</td></tr>';
    $("notes").replaceChildren(...[...report.notes, ...(report.warnings || []).map((w) => "Leitura incompleta: " + w)].map((note) => { const p = document.createElement("p"); p.textContent = note; return p; }));
    $("status").textContent = `Atualizado ${new Date(report.generatedAt).toLocaleTimeString("pt-BR")} | ${report.total.events} eventos${report.from ? " | corte: " + report.from + " (servidor)" : ""}`;
    if (report.warnings?.length) { $("status").textContent += " | REGISTROS INCOMPLETOS"; $("status").classList.add("error"); }
    renderRows(); drawChart();
  } catch (error) { if (ownSequence === sequence) { $("status").textContent = error.message; $("status").classList.add("error"); } }
  finally { if (ownSequence === sequence) $("refresh").disabled = false; }
}
$("refresh").addEventListener("click", refresh);
for (const id of ["account", "symbol", "period", "month"]) $(id).addEventListener("change", () => {
  if (id === "month" && $(id).value) $("period").value = "all";
  if (id === "period" && $(id).value !== "all") $("month").value = "";
  refresh();
});
$("previous").addEventListener("click", () => { page--; renderRows(); });
$("next").addEventListener("click", () => { page++; renderRows(); });
window.addEventListener("resize", drawChart);
refresh();
