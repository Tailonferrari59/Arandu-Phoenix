/*
 * gerar-icones.mjs - cria os icones PNG do PWA sem depender de imagem externa.
 *
 * Escreve PNG na mao: cabecalho IHDR + linha de filtro 0 por scanline + zlib
 * do proprio Node. 192x192, 512x512 e 512x512 maskable (com folga para o
 * Android cortar em circulo).
 *
 * USO: node gerar-icones.mjs
 */
import fs from "node:fs";
import zlib from "node:zlib";

const RAIZ = "C:\\Users\\tailo\\Documents\\codex\\2026-06-02\\ai-trader-bridge\\icone";

// cores do painel (fundo #010409, acento verde #3fb950)
const FUNDO = [1, 4, 9];
const CARDS = [13, 17, 23];
const BORDA = [48, 54, 61];
const VERDE = [63, 185, 80];
const VERDE_FRACO = [35, 134, 54];
const BRANCO = [230, 237, 243];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = c ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(tipo, dados) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(dados.length, 0);
  const corpo = Buffer.concat([Buffer.from(tipo, "ascii"), dados]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(corpo), 0);
  return Buffer.concat([len, corpo, crc]);
}

function png(tam, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(tam, 0);
  ihdr.writeUInt32BE(tam, 4);
  ihdr[8] = 8;   // 8 bits por canal
  ihdr[9] = 6;   // RGBA
  const linhas = [];
  for (let y = 0; y < tam; y++) {
    const linha = Buffer.alloc(1 + tam * 4);
    linha[0] = 0; // filtro None
    pixels.copy(linha, 1, y * tam * 4, (y + 1) * tam * 4);
    linhas.push(linha);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(linhas), { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const px = (x, y) => x / Math.max(x, y, 1);

/* Desenha o icone: cartao escuro com borda, e um grafico de "barra de candles"
 * em verde - remete ao robo operando. Legivel a 48px. */
function desenha(tam, maskable) {
  const buf = Buffer.alloc(tam * tam * 4);
  const margem = maskable ? tam * 0.18 : tam * 0.08; // folga p/ corte do Android
  const raio = maskable ? 0 : tam * 0.18;
  const dentro = (x, y) => {
    if (x < margem || y < margem || x > tam - margem || y > tam - margem) return false;
    if (!raio) return true;
    // cantos arredondados
    const cx = Math.min(Math.max(x, margem + raio), tam - margem - raio);
    const cy = Math.min(Math.max(y, margem + raio), tam - margem - raio);
    return (x - cx) ** 2 + (y - cy) ** 2 <= raio ** 2;
  };

  const w = tam - margem * 2;
  // 4 candles: corpo verde + pavio, widths ~14% do card
  const barras = [0.62, 0.30, 0.46, 0.16];      // altura de cada candle (fração)
  const n = barras.length;
  const passo = w / n;
  const corpoL = passo * 0.46;
  const base = margem + w * 0.80;               // linha do "piso"

  for (let y = 0; y < tam; y++) {
    for (let x = 0; x < tam; x++) {
      const i = (y * tam + x) * 4;
      let c = FUNDO, a = 255;
      if (dentro(x, y)) {
        c = CARDS;
        // borda
        const dist = Math.min(
          x - margem, y - margem, (tam - margem) - x, (tam - margem) - y
        );
        if (dist < Math.max(1, tam * 0.012)) c = BORDA;
      } else if (!maskable) {
        a = 0; // fora do cartao arredondado fica transparente
      }

      for (let b = 0; b < n; b++) {
        const cx = margem + passo * (b + 0.5);
        const altura = w * barras[b];
        const topo = base - altura;
        // pavio
        if (Math.abs(x - cx) < Math.max(1, corpoL * 0.12) &&
            y >= topo - altura * 0.30 && y <= base + altura * 0.10) {
          c = VERDE_FRACO;
        }
        // corpo
        if (Math.abs(x - cx) < corpoL * 0.5 && y >= topo && y <= base) {
          c = b === n - 1 ? BRANCO : VERDE;
        }
      }

      // linha de base
      if (dentro(x, y) && Math.abs(y - base) < Math.max(1, tam * 0.006)) c = BORDA;

      buf[i] = c[0]; buf[i + 1] = c[1]; buf[i + 2] = c[2]; buf[i + 3] = a;
    }
  }
  return buf;
}

fs.mkdirSync(RAIZ, { recursive: true });
const alvos = [
  ["icone-192.png", 192, false],
  ["icone-512.png", 512, false],
  ["icone-maskable-512.png", 512, true],
];
for (const [nome, tam, mask] of alvos) {
  const dados = png(tam, desenha(tam, mask));
  fs.writeFileSync(`${RAIZ}\\${nome}`, dados);
  console.log(`${nome.padEnd(26)} ${tam}x${tam}  ${dados.length} bytes`);
}
console.log("\nicones gerados em " + RAIZ);