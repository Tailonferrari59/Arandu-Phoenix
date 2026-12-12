/* Replay das correcoes de entrada sobre os trades REAIS dos ultimos dias.
 *
 * O que faz: pega cada entrada que o robo realmente executou (auditoria do EA),
 * reconstroi os numeros da decisao (score bruto, margem, posicao no macro) e
 * refaz a decisao com as correcoes de hoje:
 *
 *   1. regua de esticado: extensao >= 0,75 desconta 8; >= 0,90 desconta 18;
 *      >= 0,95 desconta 30 e sobe o piso minimo para 78.
 *
 * E compara: resultado de verdade vs resultado se as correcoes valessem desde o
 * primeiro dia do periodo.
 *
 * LIMITE HONESTO (importante): o replay so REMOVE entradas - nao cria. Ele
 * responde "quanto do prejuizo as correcoes teriam barrado". Ele NAO mede o que
 * uma leitura nova (vela, reversao) teria aberto, porque isso precisa dos dados
 * do EA naquele minuto, que nao ficaram guardados. Tambem nao remonta a margem
 * da conta rolando: assume que o lote e as saidas seriam os mesmos.
 *
 * Uso: node simular-correcoes.mjs [dias] [ativos]
 *   node simular-correcoes.mjs 10 BTCUSDm,ETHUSDm
 */
import fs from 'node:fs';
import path from 'node:path';

const CONTA = '195952882';
const BASE = path.join(process.env.APPDATA, 'MetaQuotes', 'Terminal', 'Common', 'Files', 'AI_Trader');
const DIAG = path.join(BASE, 'diagnostics');

const dias = Math.max(1, Number(process.argv[2]) || 10);
const ativos = (process.argv[3] || 'BTCUSDm,ETHUSDm').split(',').map((s) => s.trim()).filter(Boolean);

function isoDay(offsetDias) {
  const d = new Date(Date.now() - offsetDias * 86400000);
  return d.toISOString().slice(0, 10);
}

function diaArquivo(iso) {
  return iso.slice(0, 4) + '.' + iso.slice(5, 7) + '.' + iso.slice(8, 10);
}

/* ---------- 1. autoridade: trades realmente executados ---------- */
function lerAuditoria(iso, ativo) {
  const f = path.join(BASE, `Audit_${CONTA}_${ativo}_${diaArquivo(iso)}.csv`);
  if (!fs.existsSync(f)) return { entradas: [], saidas: new Map() };
  const linhas = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean);
  const entradas = [];
  const saidas = new Map();
  for (const l of linhas.slice(1)) {
    const c = l.split(';');
    if (c.length < 16) continue;
    const evento = c[4];
    const origem = c[5];
    const posId = c[7];
    if (evento === 'ENTRY_CONTEXT') {
      entradas.push({ posId, t: c[1], preco: Number(c[11]), texto: c.slice(15).join(';') });
    } else if (evento === 'DEAL' && origem === 'DEAL_ENTRY_OUT') {
      saidas.set(posId, (saidas.get(posId) || 0) + Number(c[13] || 0));
    }
  }
  return { entradas, saidas };
}

/* ---------- 2. decisoes gravadas: piso e margem minimos da epoca ---------- */
function lerDecisoes(iso) {
  const f = path.join(DIAG, `signals-${iso}.jsonl`);
  if (!fs.existsSync(f)) return [];
  const out = [];
  for (const l of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    if (!l || l.length < 40) continue;
    let j;
    try { j = JSON.parse(l); } catch { continue; }
    const e = j?.decision?.entryDiagnostics;
    if (!e) continue;
    out.push({
      t: Date.parse(j.recorded_at),
      ativo: j?.request?.symbol,
      acao: j?.decision?.action,
      score: Number(e.score),
      minimo: Number(e.minimumScore),
      margem: Number(e.margin),
      margemMinima: Number(e.minimumMargin),
    });
  }
  return out;
}

/* ---------- 3. os numeros escondidos no texto da decisao ---------- */
function lerTexto(texto) {
  const lado = (texto.match(/CENTRAL (BUY|SELL)/) || [])[1] || null;
  const m = texto.match(/BUY=([\d.]+)\s+SELL=([\d.]+)\s+margem=([\d.]+)/);
  const compra = m ? Number(m[1]) : null;
  const venda = m ? Number(m[2]) : null;
  let posMacro = null;
  let extensaoTexto = null;
  const p = texto.match(/preco esticado no macro penaliza (BUY|SELL) -(\d+) \(pos macro=([\d.]+), extensao=([\d.]+)\)/);
  if (p) { posMacro = Number(p[3]); extensaoTexto = Number(p[4]); }
  if (posMacro === null) {
    const mm = texto.match(/MACROTREND_ZOOM\s+(BUY|SELL)\s+\d+[^|]*?pos\s+([\d.]+)/);
    if (mm) posMacro = Number(mm[2]);
  }
  // terceira fonte: o mapa de estrutura publica a faixa macro (macroH/macroL)
  // e a posicao do preco dentro dela - da para conferir a extensao sem o linha
  // do macro. "pos" solto no texto seria a posicao DO CANAL, entao o padrao
  // exige macroH/macroL antes.
  if (posMacro === null) {
    const em = texto.match(/macroH\s+([\d.]+)\s+macroL\s+([\d.]+)[^|]*?pos\s+([\d.]+)/);
    if (em) {
      const [, alto, baixo, pos] = em;
      if (Number(alto) > Number(baixo)) posMacro = Number(pos);
    }
  }
  const idade = (texto.match(/idadeBreak=(\d+)v/) || [])[1] || null;
  return { lado, compra, venda, posMacro, extensaoTexto, idade: idade ? Number(idade) : null };
}

/* ---------- 4. a correcao testada ---------- */
function descontoCorrigido(extensao) {
  if (extensao === null) return null;
  if (extensao >= 0.95) return 30;
  if (extensao >= 0.90) return 18;
  if (extensao >= 0.75) return 8;
  return 0;
}

const resultados = [];
for (const ativo of ativos) {
  const porDia = [];
  for (let i = dias - 1; i >= 0; i--) {
    const iso = isoDay(i);
    const { entradas, saidas } = lerAuditoria(iso, ativo);
    if (!entradas.length) continue;
    const saidasAmanha = lerAuditoria(isoDay(i - 1), ativo).saidas;
    const decisoes = lerDecisoes(iso).filter((d) => d.ativo === ativo).sort((a, b) => a.t - b.t);

    let pnlAtual = 0, pnlCorrigido = 0, barradas = 0, semDado = 0, lucroPerdido = 0;
    const listaBarradas = [];

    for (const en of entradas) {
      const pnl = saidas.has(en.posId) ? saidas.get(en.posId) : (saidasAmanha.get(en.posId) || 0);
      const t = Date.parse(en.t.replace(' ', 'T') + 'Z');
      const info = lerTexto(en.texto);
      const lado = info.lado;
      let extensao = info.extensaoTexto;
      if (extensao === null && info.posMacro !== null && lado) {
        extensao = lado === 'BUY' ? info.posMacro : 1 - info.posMacro;
      }
      const decisao = decisoes.filter((d) => d.t <= t + 3000).pop() || null;
      const scoreBruto = lado === 'BUY' ? info.compra : info.venda;
      const outro = lado === 'BUY' ? info.venda : info.compra;
      const pisoEpoca = decisao && Number.isFinite(decisao.minimo) ? decisao.minimo : 0;
      const margemMinima = decisao && Number.isFinite(decisao.margemMinima) ? decisao.margemMinima : 10;

      pnlAtual += pnl;

      if (extensao === null || scoreBruto === null || outro === null) {
        semDado++;
        pnlCorrigido += pnl;
        continue;
      }

      const desconto = descontoCorrigido(extensao);
      const scoreNovo = Math.max(0, scoreBruto - desconto);
      const margemNova = scoreNovo - outro;
      const pisoNovo = Math.max(pisoEpoca, extensao >= 0.95 ? 78 : 0);
      let motivo = '';
      if (scoreNovo < pisoNovo) motivo = `score ${scoreNovo.toFixed(1)} < piso ${pisoNovo}`;
      else if (margemNova < margemMinima) motivo = `margem ${margemNova.toFixed(1)} < ${margemMinima}`;

      if (motivo) {
        barradas++;
        if (pnl > 0) lucroPerdido += pnl;
        listaBarradas.push({ hora: en.t.slice(11, 19), lado, preco: en.preco, extensao, scoreBruto, scoreNovo, piso: pisoNovo, pnl, motivo });
      } else {
        pnlCorrigido += pnl;
      }
    }

    porDia.push({ iso, total: entradas.length, pnlAtual, pnlCorrigido, barradas, semDado, lucroPerdido, listaBarradas });
  }

  const soma = (campo) => porDia.reduce((s, d) => s + d[campo], 0);
  resultados.push({
    ativo, porDia,
    totalEntradas: soma('total'),
    pnlAtual: soma('pnlAtual'),
    pnlCorrigido: soma('pnlCorrigido'),
    barradas: soma('barradas'),
    semDado: soma('semDado'),
    lucroPerdido: soma('lucroPerdido'),
  });
}

/* ---------- 5. relatorio ---------- */
for (const r of resultados) {
  console.log('');
  console.log('  ================= ' + r.ativo + '  (' + dias + ' dias) =================');
  console.log('  dia        entradas    resultado real    barradas    resultado corrigido');
  for (const d of r.porDia) {
    console.log('  ' + d.iso.slice(5) + '     ' + String(d.total).padStart(4) + '        '
      + ((d.pnlAtual >= 0 ? '+' : '') + d.pnlAtual.toFixed(2)).padStart(9) + '      '
      + String(d.barradas).padStart(3) + '         '
      + ((d.pnlCorrigido >= 0 ? '+' : '') + d.pnlCorrigido.toFixed(2)).padStart(9));
  }
  console.log('  ---------------------------------------------------------------------');
  console.log('  TOTAL    ' + String(r.totalEntradas).padStart(4) + '        '
    + ((r.pnlAtual >= 0 ? '+' : '') + r.pnlAtual.toFixed(2)).padStart(9) + '      '
    + String(r.barradas).padStart(3) + '         '
    + ((r.pnlCorrigido >= 0 ? '+' : '') + r.pnlCorrigido.toFixed(2)).padStart(9));
  console.log('');
  console.log('  DIFERENCA: ' + ((r.pnlCorrigido - r.pnlAtual) >= 0 ? '+' : '') + (r.pnlCorrigido - r.pnlAtual).toFixed(2)
    + '   |   entradas barradas: ' + r.barradas + '/' + r.totalEntradas
    + '   |   lucro que deixaria de existir: ' + r.lucroPerdido.toFixed(2)
    + '   |   sem dado para simular: ' + r.semDado);
  console.log('');
  console.log('  entradas que as correcoes barrariam:');
  if (!r.barradas) console.log('    (nenhuma)');
  for (const d of r.porDia) for (const b of d.listaBarradas) {
    console.log('    ' + d.iso.slice(5) + ' ' + b.hora + '  ' + b.lado.padEnd(4) + ' @' + b.preco.toFixed(2).padStart(10)
      + '  extensao=' + String(b.extensao).padEnd(4) + '  score ' + b.scoreBruto + ' -> ' + b.scoreNovo.toFixed(1)
      + '  (' + b.motivo + ')  real: ' + (b.pnl >= 0 ? '+' : '') + b.pnl.toFixed(2));
  }
}
