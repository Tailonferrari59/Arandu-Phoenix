import fs from 'node:fs';

// 2026-10-29: modo "sempre ligada".
// - ON  : a ponte nao e morta por ausencia de navegador. O painel ainda monitora
//         e controla tudo pelo navegador/painel dedicado, mas a vida da ponte
//         nao depende da aba.
// - OFF : comportamento antigo (15 min de carencia depois que o navegador some).
// O arquivo fica ao lado do painel para sobreviver a reinicios e para o painel
// dedicado poder trocar o modo sem editar script.
const file = new URL('./bridge-mode.json', import.meta.url);

export function bridgeAlwaysOn() {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).alwaysOn === true;
  } catch (e) {
    if (e && e.code === 'ENOENT') return false;
    return false;
  }
}

export function setBridgeAlwaysOn(alwaysOn) {
  if (typeof alwaysOn !== 'boolean') throw new Error('Estado invalido');
  const temp = new URL('./bridge-mode.json.tmp', import.meta.url);
  fs.writeFileSync(temp, JSON.stringify({ alwaysOn, updatedAt: new Date().toISOString() }, null, 2) + '\n');
  fs.renameSync(temp, file);
  return { alwaysOn };
}
