import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const URL_FEED = 'https://fomo.family/feed';
const URL_LEADERBOARD = 'https://fomo.family/leaderboard';
const SAVE_FILE = path.join(process.cwd(), 'fomo-traders.json');
const SCREENSHOT_FILE = path.join(process.cwd(), 'fomo-screenshot.png');

// Armazena respostas de API capturadas
const apiResponses = [];

// ================================================================
// Intercepta respostas de rede para encontrar APIs de traders
// ================================================================
async function setupResponseListener(page) {
  page.on('response', async (response) => {
    try {
      const url = response.url();
      const contentType = response.headers()['content-type'] || '';

      // Só interessa respostas JSON ou de texto
      if (!contentType.includes('application/json') && !contentType.includes('text/')) {
        return;
      }

      // Ignora assets estáticos (css, js, imagens, fontes)
      if (/\.(css|js|png|jpg|jpeg|gif|svg|woff|ico|map)$/i.test(url)) {
        return;
      }

      const status = response.status();
      if (status < 200 || status >= 300) return;

      const body = await response.text();

      // Só guarda se parecer conter dados de traders/ativos
      const lowerBody = body.toLowerCase();
      const isRelevant = [
        'trader', 'trade', 'buy', 'sell', 'btc', 'eth', 'sol', 'profit',
        'leaderboard', 'feed', 'position', 'pnl', 'wallet', 'user',
      ].some(kw => lowerBody.includes(kw));

      if (isRelevant && body.length > 50 && body.length < 500000) {
        apiResponses.push({
          url,
          status,
          contentType,
          body: body.slice(0, 20000), // limita tamanho
          timestamp: new Date().toISOString(),
        });
        console.log(`[API] ${status} ${url} (${body.length} bytes)`);
      }
    } catch (e) {
      // ignora erros de leitura de corpo
    }
  });
}

// ================================================================
// Extrai dados do feed
// ================================================================
async function extractFeed(page) {
  console.log('\n=== ACESSANDO FEED ===');
  await page.goto(URL_FEED, { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(8000); // espera JS renderizar e APIs responderem

  await page.screenshot({ path: SCREENSHOT_FILE, fullPage: true });
  console.log(`Screenshot salvo: ${SCREENSHOT_FILE}`);

  const html = await page.content();
  console.log(`Tamanho do HTML: ${html.length} caracteres`);

  // Tenta encontrar qualquer texto que pareça nome de cripto ou trader
  const bodyText = await page.locator('body').innerText().catch(() => '');
  console.log(`Texto visível (primeiros 500 chars): ${bodyText.slice(0, 500)}`);

  return { source: 'feed', html, visibleText: bodyText };
}

// ================================================================
// Extrai dados do leaderboard
// ================================================================
async function extractLeaderboard(page) {
  console.log('\n=== ACESSANDO LEADERBOARD ===');
  await page.goto(URL_LEADERBOARD, { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(8000);

  const bodyText = await page.locator('body').innerText().catch(() => '');
  console.log(`Texto visível (primeiros 500 chars): ${bodyText.slice(0, 500)}`);

  return { source: 'leaderboard', visibleText: bodyText };
}

// ================================================================
// Main
// ================================================================
(async () => {
  console.log('Iniciando analisador do fomo.family (modo interceptação de API)...');

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  await setupResponseListener(page);

  try {
    const feed = await extractFeed(page);
    const leaderboard = await extractLeaderboard(page);

    const result = {
      generatedAt: new Date().toISOString(),
      feed,
      leaderboard,
      apiResponses: apiResponses.slice(0, 50), // limita a 50 chamadas
      apiCount: apiResponses.length,
    };

    fs.writeFileSync(SAVE_FILE, JSON.stringify(result, null, 2));
    console.log(`\n=== RESULTADO ===`);
    console.log(`Dados salvos: ${SAVE_FILE}`);
    console.log(`API responses capturadas: ${apiResponses.length}`);

    if (apiResponses.length > 0) {
      console.log('\n--- URLs de API encontradas ---');
      apiResponses.slice(0, 20).forEach((r, i) => {
        console.log(`${i + 1}. [${r.status}] ${r.url}`);
      });
    } else {
      console.log('\nNenhuma API de dados encontrada automaticamente.');
      console.log('Verifique o screenshot para entender o que aparece na tela.');
    }

    // Mostra texto visível resumido
    console.log('\n--- TEXTO VISÍVEL (resumo) ---');
    console.log((feed.visibleText || '').slice(0, 1500));
  } catch (err) {
    console.error('Erro durante a execução:', err.message);
  } finally {
    await browser.close();
    console.log('\nNavegador fechado.');
  }
})();