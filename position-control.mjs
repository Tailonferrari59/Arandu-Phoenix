import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const inFlight = new Map();
export function mt5PositionCommand(input) {
  const key = input.mode === 'close' ? input.account + ':' + input.ticket : null;
  if (key && inFlight.has(key)) return inFlight.get(key);
  const operation = new Promise((resolve, reject) => {
    const child = spawn(process.env.PHOENIX_MT5_PYTHON || 'C:\\Python314\\python.exe',
      [fileURLToPath(new URL('./close-position.py', import.meta.url))], { windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('MT5 sem resposta; confira o ticket antes de repetir')); }, 25000);
    child.stdout.on('data', b => { out += b; });
    child.stderr.on('data', b => { err += b; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(out)); } catch { reject(new Error(err || 'Resposta invalida do MT5')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
  if (key) {
    inFlight.set(key, operation);
    operation.finally(() => { setTimeout(() => inFlight.delete(key), 30000).unref(); }).catch(() => {});
  }
  return operation;
}
