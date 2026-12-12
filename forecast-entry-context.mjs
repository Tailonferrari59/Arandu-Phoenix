export const forecastContextBuild = '20260924_FORECAST_CONTEXT';

// A short-horizon forecast is not itself confirmation of a trend reversal.
export function entryForecastContext(forecast, context) {
  const raw = forecast.action || 'WAIT';
  const result = { action: raw, role: 'RAW', rawAction: raw };
  if (!context.enabled || context.positionOpen || !['BUY', 'SELL'].includes(raw)) return result;
  const trend = context.trend;
  if (!['BUY', 'SELL'].includes(trend) || raw === trend) return result;
  if (![context.coreStrength, context.flowStrength, context.macroStrength].every(Number.isFinite)) return result;
  if (context.coreSide !== trend || context.coreStrength < 78 ||
      context.flowSide !== trend || context.flowStrength < 78 ||
      context.macroSide !== trend || context.macroStrength < 62 ||
      !context.breakoutConfirmed || context.opposingStructure) return result;
  return { action: 'WAIT', role: 'COUNTERTREND_UNCONFIRMED', rawAction: raw };
}
