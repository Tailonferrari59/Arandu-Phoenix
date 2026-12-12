// Volume baseline robusto para o Phoenix.
//
// O EA envia tick_volumes_60 (60 velas M5, da mais antiga para a mais nova).
// O calculo antigo era: ultima vela fechada / media das 20 anteriores.
// Um unico pico de volume inflava a media e fazia o volume normal parecer
// fraco por ate 100 minutos (20 velas).
//
// Este modulo usa mediana por padrao. A mediana ignora o tamanho dos picos:
// se 10 velas tiveram 400 ticks e uma teve 6.000, a base continua ~400.
// Tambem calcula z-score (em log) e percentil para diagnostico.
//
// Variavel de ambiente:
//   AI_TRADER_VOLUME_BASELINE=median   (padrao)
//   AI_TRADER_VOLUME_BASELINE=trimmed  (media aparada em 10%)
//   AI_TRADER_VOLUME_BASELINE=mean     (calculo antigo, para comparar)

function finiteSeries(value) {
  return Array.isArray(value) &&
    value.every((item) => typeof item === "number" && Number.isFinite(item) && item >= 0)
    ? value.slice()
    : [];
}

function mean(values) {
  return values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : 0;
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function volumeStats(volumes) {
  const series = finiteSeries(volumes);
  const last = series.length ? series.at(-1) : 0;
  const sample = series.length >= 21
    ? series.slice(-21, -1)
    : series.slice(0, -1);

  if (!sample.length) {
    return {
      last,
      sampleSize: 0,
      mean: 0,
      median: 0,
      trimmedMean: 0,
      mad: 0,
      zScore: 0,
      percentile: 50,
      ratioMean: 1,
      ratioMedian: 1,
      ratioTrimmed: 1,
    };
  }

  const average = mean(sample);
  const middle = median(sample);
  const sorted = [...sample].sort((a, b) => a - b);
  const trim = Math.max(1, Math.floor(sorted.length * 0.1));
  const trimmed = sorted.length > trim * 2
    ? sorted.slice(trim, sorted.length - trim)
    : sorted;
  const trimmedMean = mean(trimmed);
  const mad = median(sample.map((value) => Math.abs(value - middle)));

  // z-score em log: volume e assimetrico (picos altos), log estabiliza.
  const logs = sample.map((value) => Math.log(Math.max(1, value)));
  const logMean = mean(logs);
  const logVariance = mean(logs.map((value) => (value - logMean) ** 2));
  const logStdDev = Math.sqrt(logVariance);
  const zScore = logStdDev > 0
    ? (Math.log(Math.max(1, last)) - logMean) / logStdDev
    : 0;

  const percentile = Math.round(
    (sample.filter((value) => value <= last).length / sample.length) * 100
  );
  const ratio = (base) => last / Math.max(1, base);

  return {
    last,
    sampleSize: sample.length,
    mean: average,
    median: middle,
    trimmedMean,
    mad,
    zScore,
    percentile,
    ratioMean: ratio(average),
    ratioMedian: ratio(middle),
    ratioTrimmed: ratio(trimmedMean),
  };
}

export function baselineMode(value = process.env.AI_TRADER_VOLUME_BASELINE) {
  const mode = String(value || "median").toLowerCase();
  return ["mean", "median", "trimmed"].includes(mode) ? mode : "median";
}

export function requestVolumeStats(request, mode = baselineMode()) {
  const volumes = finiteSeries(
    request?.tick_volumes_60 ||
      request?.volumes_60 ||
      request?.candles?.map((candle) => candle.v) ||
      []
  );
  const stats = volumeStats(volumes);
  const reported = Number(request?.volume_ratio);
  const reportedOk = Number.isFinite(reported) && reported > 0;
  const hasSample = stats.sampleSize >= 5;

  const ratio = hasSample
    ? mode === "mean"
      ? stats.ratioMean
      : mode === "trimmed"
        ? stats.ratioTrimmed
        : stats.ratioMedian
    : reportedOk
      ? reported
      : 1;

  return {
    ...stats,
    ratio,
    baseline: hasSample ? mode : reportedOk ? "reported" : "none",
    reported: reportedOk ? reported : null,
  };
}
