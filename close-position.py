"""MT5: listar, validar ou fechar um ticket especifico do Phoenix."""
import json
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent / 'bridge' / 'mt5-python'))
import MetaTrader5 as mt5

SYMBOLS = ('BTCUSDm', 'ETHUSDm', 'XAUUSDm')
MAGIC = 27106

def close_request(position, info, tick):
    selling = position.type == mt5.POSITION_TYPE_BUY
    filling = mt5.ORDER_FILLING_IOC if info.filling_mode & 2 else mt5.ORDER_FILLING_FOK
    return dict(action=mt5.TRADE_ACTION_DEAL, position=position.ticket,
                symbol=position.symbol, volume=position.volume,
                type=mt5.ORDER_TYPE_SELL if selling else mt5.ORDER_TYPE_BUY,
                price=tick.bid if selling else tick.ask, deviation=20,
                magic=0, comment='Phoenix painel manual',
                type_time=mt5.ORDER_TIME_GTC, type_filling=filling)

def run(command):
    symbol = command.get('symbol')
    if symbol not in SYMBOLS or command.get('mode') not in ('list', 'check', 'close'):
        raise ValueError('Comando invalido')
    if not mt5.initialize(path=r'C:\Program Files\MetaTrader 5 EXNESS\terminal64.exe', timeout=10000):
        raise RuntimeError('MT5 indisponivel: ' + str(mt5.last_error()))
    try:
        account = mt5.account_info()
        terminal = mt5.terminal_info()
        if not account or str(account.login) != str(command['account']):
            raise RuntimeError('Conta do MT5 diferente da conta do painel')
        if not terminal or not terminal.connected:
            raise RuntimeError('MT5 desconectado')
        positions = mt5.positions_get(symbol=symbol)
        if positions is None:
            raise RuntimeError('Nao foi possivel consultar posicoes')
        positions = [p for p in positions if p.magic == MAGIC]
        if command['mode'] == 'list':
            return dict(ok=True, positions=[dict(ticket=str(p.ticket), symbol=p.symbol,
                        side='BUY' if p.type == mt5.POSITION_TYPE_BUY else 'SELL',
                        volume=p.volume, profit=p.profit) for p in positions])
        ticket = int(command['ticket'])
        position = next((p for p in positions if p.ticket == ticket), None)
        if position is None:
            other = mt5.positions_get(ticket=ticket)
            if other is None:
                raise RuntimeError('Nao foi possivel verificar o ticket')
            if other:
                raise RuntimeError('Ticket nao pertence ao ativo/Phoenix selecionado')
            return dict(ok=True, closed=True, alreadyClosed=True, ticket=str(ticket))
        if not terminal.trade_allowed or terminal.tradeapi_disabled or not account.trade_allowed:
            raise RuntimeError('MT5 nao permite negociacao pela API neste momento')
        info = mt5.symbol_info(symbol)
        tick = mt5.symbol_info_tick(symbol)
        if not info or not tick or tick.bid <= 0 or tick.ask <= 0:
            raise RuntimeError('Cotacao indisponivel')
        request = close_request(position, info, tick)
        check = mt5.order_check(request)
        if check is None or check.retcode != 0:
            raise RuntimeError('MT5 recusou validacao: ' + str(check.comment if check else mt5.last_error()))
        if command['mode'] == 'check':
            return dict(ok=True, checked=True, sent=False, ticket=str(ticket))
        result = mt5.order_send(request)
        if result is None:
            raise RuntimeError('Sem resposta do MT5; confira a posicao antes de tentar novamente')
        remaining = mt5.positions_get(ticket=ticket)
        if remaining is None:
            raise RuntimeError('Ordem enviada; confirmacao indisponivel. Confira no MT5')
        closed = not remaining
        return dict(ok=closed, closed=closed, ticket=str(ticket), retcode=result.retcode,
                    remainingVolume=sum(p.volume for p in remaining),
                    message='Posicao fechada' if closed else 'Posicao ainda aberta: ' + result.comment)
    finally:
        mt5.shutdown()

if __name__ == '__main__':
    try:
        print(json.dumps(run(json.loads(sys.stdin.read()))))
    except Exception as error:
        print(json.dumps(dict(ok=False, message=str(error))))
        sys.exit(1)
