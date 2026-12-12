/*
 * ==================================================================
 * FOMO.INJECTOR.JS
 * Script para colar no console do navegador (F12 → Console)
 * quando estiver LOGADO no fomo.family.
 * 
 * Ele lê os dados do feed/leaderboard dentro da pagina logada
 * e envia em tempo real para o painel Phoenix (localhost:8790).
 * 
 * Nao toca em dinheiro real. Nao executa trades. So observa.
 * ==================================================================
 */

(function() {
  const PAINEL_URL = 'http://127.0.0.1:8790';
  const INTERVALO_MS = 15000; // envia a cada 15s
  let enviando = false;

  // ------------------------------------------------------------------
  // 1. Tenta ler dados do DOM (seletores comuns do fomo.family)
  // ------------------------------------------------------------------
  function extrairDoDOM() {
    const resultado = { feed: [], leaderboard: [], fonte: 'dom' };

    // Seletores que podem existir no fomo.family (ajuste se necessario)
    const seletoresCard = [
      '.trader-card', '.trade-card', '.user-card', '.position-card',
      '[data-testid="trader-card"]', '[data-testid="trade-card"]',
      '.feed-item', '.leaderboard-item', '.copy-item',
    ];

    const seletoresNome = [
      '.trader-name', '.user-name', '.username', '.name',
      '[data-testid="trader-name"]', '.author', '.profile-name',
    ];

    const seletoresAtivo = [
      '.asset', '.symbol', '.ticker', '.pair', '.coin',
      '[data-testid="asset"]', '.currency', '.token',
    ];

    const seletoresDirecao = [
      '.direction', '.side', '.type', '.action',
      '[data-testid="direction"]', '.buy-sell', '.trade-type',
    ];

    const seletoresLucro = [
      '.profit', '.pnl', '.gain', '.return',
      '[data-testid="profit"]', '.earnings', '.performance',
    ];

    const seletoresTempo = [
      '.time', '.timestamp', '.date', '.ago',
      '[data-testid="time"]', '.created-at',
    ];

    // Tenta encontrar cards
    let cards = [];
    for (const sel of seletoresCard) {
      const encontrados = document.querySelectorAll(sel);
      if (encontrados.length > 0) {
        cards = Array.from(encontrados);
        break;
      }
    }

    if (cards.length === 0) {
      // Se nao achou cards, tenta pegar qualquer elemento que pareça ter nome + ativo
      cards = Array.from(document.querySelectorAll('div, section, article'))
        .filter(el => {
          const txt = el.innerText || '';
          return txt.length > 5 && txt.length < 200 &&
            (txt.toLowerCase().includes('buy') || txt.toLowerCase().includes('sell') ||
             txt.toLowerCase().includes('btc') || txt.toLowerCase().includes('eth') ||
             txt.toLowerCase().includes('sol'));
        })
        .slice(0, 20);
    }

    for (const card of cards) {
      const getTexto = (seletores) => {
        for (const sel of seletores) {
          const el = card.querySelector(sel);
          if (el) return el.innerText.trim();
        }
        // fallback: tenta pegar o texto direto se nao achou seletor especifico
        return '';
      };

      const nome = getTexto(seletoresNome) || card.getAttribute('data-trader') || '';
      const ativo = getTexto(seletoresAtivo) || '';
      const direcao = getTexto(seletoresDirecao) || '';
      const lucro = getTexto(seletoresLucro) || '';
      const tempo = getTexto(seletoresTempo) || '';

      if (nome || ativo) {
        resultado.feed.push({
          nome,
          ativo,
          direcao,
          lucro,
          tempo,
          extraidoEm: new Date().toISOString(),
        });
      }
    }

    return resultado;
  }

  // ------------------------------------------------------------------
  // 2. Intercepta fetch do site para capturar respostas de API
  // ------------------------------------------------------------------
  const apiDados = { feed: [], leaderboard: [] };

  const originalFetch = window.fetch;
  window.fetch = async function(input, init) {
    const resposta = await originalFetch(input, init);
    try {
      const url = String(input);
      const ct = resposta.headers.get('content-type') || '';
      if (ct.includes('application/json') && resposta.status === 200) {
        const corpo = await resposta.clone().text();
        const lower = corpo.toLowerCase();
        // Sinais de que a resposta contem dados de traders/ativos
        if (
          (lower.includes('trader') || lower.includes('trade') || lower.includes('position')) &&
          corpo.length < 500000
        ) {
          try {
            const json = JSON.parse(corpo);
            apiDados.feed.push({
              url,
              corpo: corpo.slice(0, 5000),
              recebidoEm: new Date().toISOString(),
            });
            // tenta extrair dados estruturados
            if (json && typeof json === 'object') {
              const achados = extrairDeJSON(json);
              if (achados.length > 0) {
                apiDados.leaderboard = achados;
              }
            }
          } catch {}
        }
      }
    } catch {}
    return resposta;
  };

  function extrairDeJSON(obj, profundidade = 0) {
    const resultados = [];
    if (profundidade > 4) return resultados;
    if (Array.isArray(obj)) {
      for (const item of obj) {
        resultados.push(...extrairDeJSON(item, profundidade + 1));
      }
    } else if (obj && typeof obj === 'object') {
      // Verifica se parece um trader
      const chaves = Object.keys(obj);
      const temNome = chaves.some(c => /name|user|trader|author/.test(c));
      const temAtivo = chaves.some(c => /symbol|asset|ticker|pair|coin/.test(c));
      if (temNome || temAtivo) {
        resultados.push({
          nome: obj.userName || obj.name || obj.traderName || obj.author || '',
          ativo: obj.symbol || obj.asset || obj.ticker || obj.pair || '',
          direcao: obj.direction || obj.side || obj.type || obj.action || '',
          lucro: obj.profit || obj.pnl || obj.gain || obj.return || '',
          tempo: obj.time || obj.timestamp || obj.date || obj.createdAt || '',
          extraidoEm: new Date().toISOString(),
        });
      }
      for (const v of Object.values(obj)) {
        resultados.push(...extrairDeJSON(v, profundidade + 1));
      }
    }
    return resultados;
  }

  // ------------------------------------------------------------------
  // 3. Monta o pacote e envia para o painel
  // ------------------------------------------------------------------
  async function enviarParaPainel() {
    if (enviando) return;
    enviando = true;

    try {
      const dom = extrairDoDOM();
      const combinado = {
        feed: [...apiDados.leaderboard, ...dom.feed].slice(0, 50),
        leaderboard: apiDados.leaderboard.slice(0, 20),
        rawHtml: document.documentElement.innerHTML.slice(0, 5000),
        fonte: 'navegador-injetado',
        timestamp: new Date().toISOString(),
        url: window.location.href,
      };

      const resposta = await fetch(`${PAINEL_URL}/api/fomo-data`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(combinado),
      });

      if (resposta.ok) {
        console.log('[FOMO] Dados enviados para o painel:', combinado.feed.length, 'itens');
      } else {
        console.warn('[FOMO] Painel respondeu erro:', resposta.status);
      }
    } catch (e) {
      console.warn('[FOMO] Falha ao enviar para o painel:', e.message);
    } finally {
      enviando = false;
    }
  }

  // ------------------------------------------------------------------
  // 4. Loop principal
  // ------------------------------------------------------------------
  async function loop() {
    while (true) {
      await enviarParaPainel();
      await new Promise(r => setTimeout(r, INTERVALO_MS));
    }
  }

  console.log('[FOMO] Injetor iniciado. Enviando dados para', PAINEL_URL);
  console.log('[FOMO] Mantenha esta aba aberta e logada no fomo.family');
  loop();

})();