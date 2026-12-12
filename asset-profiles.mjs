import { BASE_ENTRY, DEFAULT_PROFILE } from "./profiles/common-profile.mjs";
import { BTC_PROFILE } from "./profiles/btc-profile.mjs";
import { ETH_PROFILE } from "./profiles/eth-profile.mjs";
import { XAU_PROFILE } from "./profiles/xau-profile.mjs";

const ASSET_PROFILES = Object.freeze({
  DEFAULT: DEFAULT_PROFILE,
  BTC: BTC_PROFILE,
  ETH: ETH_PROFILE,
  XAU: XAU_PROFILE,
});

function assetProfileFor(symbol) {
  const normalized = String(symbol || "").toUpperCase();
  if (normalized.startsWith("BTC")) return ASSET_PROFILES.BTC;
  if (normalized.startsWith("ETH")) return ASSET_PROFILES.ETH;
  if (normalized.startsWith("XAU")) return ASSET_PROFILES.XAU;
  return ASSET_PROFILES.DEFAULT;
}

function side(value) {
  const normalized = String(value || "WAIT").toUpperCase();
  return normalized === "BUY" || normalized === "SELL" ? normalized : "WAIT";
}

function channelBreakoutConflictsWithImpulse(channelMap, structureMap, profile) {
  if (!channelMap?.edgeSignal || !structureMap) return false;

  const edgeDirection = side(channelMap.edgeSignal.direction);
  const impulseDirection = side(structureMap.impulseDirection);
  const edgeType = String(channelMap.edgeSignal.type || "").toUpperCase();
  const impulseDistanceAtr = Number(structureMap.impulseDistanceAtr) || 0;
  const threshold = Number(profile?.entry?.conflictingChannelImpulseAtr) || 1.35;
  return (
    edgeDirection !== "WAIT" &&
    impulseDirection !== "WAIT" &&
    edgeDirection !== impulseDirection &&
    edgeType.includes("BREAKOUT_CONTINUATION") &&
    impulseDistanceAtr >= threshold
  );
}

function decisiveConflictForecastSupport(
  count,
  average,
  strongest,
  profile
) {
  const entry = profile?.entry || BASE_ENTRY;
  return (
    Number(count) >= entry.conflictForecastMinCount &&
    Number(average) >= entry.conflictForecastMinAverage &&
    Number(strongest) >= entry.conflictForecastMinStrongest
  );
}

function macroExtremeEntryAssessment(context, profile) {
  const entry = profile?.entry || BASE_ENTRY;
  const direction = side(context?.direction);
  const rangePosition = Number(context?.rangePosition);
  const enabled = entry.macroExtremeGuardEnabled === true;
  const valid = direction !== "WAIT" && Number.isFinite(rangePosition);
  const extreme = enabled && valid && (
    (direction === "BUY" && rangePosition >= entry.macroExtremeBuyPosition) ||
    (direction === "SELL" && rangePosition <= entry.macroExtremeSellPosition)
  );

  const channelDirection = side(context?.channelDirection);
  const channelPosition = Number(context?.channelPosition);
  const channelLabel = String(context?.channelLabel || "").toUpperCase();
  const channelHasRoom =
    channelDirection === direction &&
    context?.channelExtremeRisk !== true &&
    (
      channelLabel.includes("MEIO_CANAL") ||
      (
        Number.isFinite(channelPosition) &&
        (
          (direction === "BUY" && channelPosition <= 0.72) ||
          (direction === "SELL" && channelPosition >= 0.28)
        )
      )
    );
  const coreChannelContinuation =
    side(context?.coreDirection) === direction &&
    Number(context?.coreStrength) >= entry.macroExtremeCoreStrength &&
    channelHasRoom;
  const aiContinuation =
    Number(context?.aiSupportCount) >= entry.macroExtremeAiMinCount &&
    Number(context?.aiAverage) >= entry.macroExtremeAiMinAverage &&
    Number(context?.aiStrongest) >= entry.macroExtremeAiMinStrongest;
  const breakoutContinuation = context?.strongBreakout === true;
  const continuationConfirmed =
    breakoutContinuation || coreChannelContinuation || aiContinuation;

  return {
    enabled,
    extreme,
    blocked: extreme && !continuationConfirmed,
    continuationConfirmed,
    breakoutContinuation,
    coreChannelContinuation,
    aiContinuation,
    channelHasRoom,
    rangePosition,
  };
}

function swingContinuationEntryAssessment(context, profile) {
  const entry = profile?.entry || BASE_ENTRY;
  const direction = side(context?.direction);
  const rawRsi = context?.rsi;
  const rsi =
    rawRsi === null || rawRsi === undefined || rawRsi === ""
      ? Number.NaN
      : Number(rawRsi);
  const score = Number(context?.score) || 0;
  const margin = Number(context?.margin) || 0;
  const pathEfficiency = Number(context?.pathEfficiency) || 0;
  const pathNetAtr = Number(context?.pathNetAtr) || 0;
  const maxPathNetAtr = Math.max(0, Number(context?.maxPathNetAtr) || 0);
  const volumeRatio = Number(context?.volumeRatio) || 0;
  const earlyTrendDirection = side(context?.earlyTrendDirection);
  const earlyTrendConfidence = Number(context?.earlyTrendConfidence) || 0;
  const rsiHasRoom =
    Number.isFinite(rsi) &&
    (
      (direction === "BUY" && rsi < entry.continuationRsiBuyMax) ||
      (direction === "SELL" && rsi > entry.continuationRsiSellMin)
    );
  const scoreReady =
    score >= entry.swingContinuationMinimumScore &&
    margin >= entry.swingContinuationMinimumMargin;
  const trendEvidence =
    context?.centralTrendConfirmation === true ||
    context?.macroAndDriftAgree === true ||
    context?.strongChannelBreakout === true ||
    context?.alignedStructureBreakout === true ||
    context?.alignedStructureImpulse === true ||
    (
      earlyTrendDirection === direction &&
      earlyTrendConfidence >= entry.swingContinuationEarlyTrendConfidence
    );
  const persistentDirectionalPath =
    pathEfficiency >= entry.swingContinuationMinimumEfficiency &&
    pathNetAtr >= entry.swingContinuationMinimumNetAtr;
  const confirmedBreakoutExpansion =
    (
      context?.strongChannelBreakout === true ||
      context?.alignedStructureBreakout === true
    ) &&
    pathEfficiency >= entry.swingContinuationBreakoutMinimumEfficiency &&
    pathNetAtr >= entry.swingContinuationBreakoutMinimumNetAtr &&
    volumeRatio >= entry.swingContinuationBreakoutMinimumVolume;
  const marketQuality = persistentDirectionalPath || confirmedBreakoutExpansion;
  const noLateEntryConflict =
    context?.lateMacroChase !== true &&
    context?.lateChannelChase !== true &&
    context?.channelEdgeAgainst !== true &&
    context?.oppositeStructureImpulse !== true &&
    context?.liveFlowAgainst !== true &&
    context?.liveCoreAgainst !== true;
  // 2026-11-11: o override de swing nao tinha teto de extensao. Acima de
  // ~3,0 ATR de movimento liquido o preco ja andou demais para continuar
  // (backtest 22/09-11/11: bloqueia 83 trades, -$45,67). 0 = desligado.
  const notOverextended =
    maxPathNetAtr <= 0 || pathNetAtr <= maxPathNetAtr + 1e-9;
  const qualified =
    entry.swingContinuationAuthorityEnabled === true &&
    direction !== "WAIT" &&
    context?.positionOpen !== true &&
    context?.sharedChaseBlocked === true &&
    context?.relaxedStrongContext === true &&
    context?.localAligned === true &&
    scoreReady &&
    rsiHasRoom &&
    trendEvidence &&
    marketQuality &&
    noLateEntryConflict &&
    notOverextended;

  return {
    enabled: entry.swingContinuationAuthorityEnabled === true,
    qualified,
    mode: qualified ? "TREND" : "NONE",
    scoreReady,
    rsiHasRoom,
    trendEvidence,
    marketQuality,
    persistentDirectionalPath,
    confirmedBreakoutExpansion,
    pathEfficiency,
    pathNetAtr,
    maxPathNetAtr,
    volumeRatio,
    noLateEntryConflict,
    notOverextended,
    score,
    margin,
  };
}

function earlyTransitionEntryAssessment(context, profile) {
  const entry = profile?.entry || BASE_ENTRY;
  const direction = side(context?.direction);
  const edgeType = String(context?.edgeType || "").toUpperCase();
  const rawBreakAgeBars = context?.breakAgeBars;
  const breakAgeBars =
    rawBreakAgeBars === null || rawBreakAgeBars === undefined || rawBreakAgeBars === ""
      ? Number.NaN
      : Number(rawBreakAgeBars);
  const edgeConfidence = Number(context?.edgeConfidence) || 0;
  const trendDirection = side(context?.trendDirection);
  const trendConfidence = Number(context?.trendConfidence) || 0;
  const volumeRatio = Number(context?.volumeRatio) || 0;
  const score = Number(context?.score) || 0;
  const margin = Number(context?.margin) || 0;
  const rawRsi = context?.rsi;
  const rsi =
    rawRsi === null || rawRsi === undefined || rawRsi === ""
      ? Number.NaN
      : Number(rawRsi);
  const aiSupportCount = Number(context?.aiSupportCount) || 0;
  const aiStrongest = Number(context?.aiStrongest) || 0;
  const coreDirection = side(context?.coreDirection);
  const coreStrength = Number(context?.coreStrength) || 0;
  const flowDirection = side(context?.flowDirection);
  const flowStrength = Number(context?.flowStrength) || 0;
  const macroDirection = side(context?.macroDirection);
  const channelDirection = side(context?.channelDirection);
  const channelInvalidatedAgainst = context?.channelInvalidatedAgainst === true;
  const channelUnavailable = context?.channelUnavailable === true;
  const structureBreakConfirmed = context?.structureBreakConfirmed === true;
  const technicalDirection = side(context?.technicalDirection);
  const technicalStrong = context?.technicalStrong === true;
  const technicalStrength = Math.abs(Number(context?.technicalStrength) || 0);
  const phoenixDirection = side(context?.phoenixDirection);
  const breakoutDirection = side(context?.breakoutDirection);
  const breakoutConfidence = Number(context?.breakoutConfidence) || 0;
  const breakoutDistanceAtr = Number(context?.breakoutDistanceAtr);
  const oppositeAiSupportCount = Number(context?.oppositeAiSupportCount) || 0;
  const opposite = direction === "BUY" ? "SELL" : direction === "SELL" ? "BUY" : "WAIT";

  const enabled = entry.earlyTransitionBreakEnabled === true;
  const directionalBreak =
    direction === "BUY"
      ? edgeType.includes("BREAKOUT_CONTINUATION") && edgeType.includes("TOPO_ROMPIDO")
      : direction === "SELL"
        ? edgeType.includes("BREAKOUT_CONTINUATION") && edgeType.includes("FUNDO_ROMPIDO")
        : false;
  const recentBreak =
    Number.isFinite(breakAgeBars) &&
    breakAgeBars >= 0 &&
    breakAgeBars <= entry.earlyTransitionMaxAgeBars;
  const trendAligned =
    trendDirection === direction &&
    trendConfidence >= entry.earlyTransitionTrendConfidence;
  const scoreReady =
    score >= entry.earlyTransitionMinimumScore &&
    margin >= entry.earlyTransitionMinimumMargin;
  const rsiHasRoom =
    Number.isFinite(rsi) &&
    (
      (direction === "BUY" && rsi <= entry.earlyTransitionRsiBuyMax) ||
      (direction === "SELL" && rsi >= entry.earlyTransitionRsiSellMin)
    );
  const aiImpulse =
    aiSupportCount >= 1 &&
    aiStrongest >= entry.earlyTransitionAiStrongest &&
    volumeRatio >= entry.earlyTransitionMinimumVolumeWithAi;
  const volumeImpulse =
    volumeRatio >= entry.earlyTransitionMinimumVolumeWithoutAi;
  const strongOpposition =
    (
      coreDirection === opposite &&
      coreStrength >= entry.earlyTransitionOppositionStrength
    ) ||
    (
      flowDirection === opposite &&
      flowStrength >= entry.earlyTransitionOppositionStrength
    );
  const reversesPriorChannel =
    channelDirection === opposite &&
    channelInvalidatedAgainst &&
    macroDirection === opposite;
  const channelTransitionQualified =
    enabled &&
    directionalBreak &&
    recentBreak &&
    edgeConfidence >= entry.earlyTransitionEdgeConfidence &&
    trendAligned &&
    scoreReady &&
    rsiHasRoom &&
    (aiImpulse || volumeImpulse) &&
    reversesPriorChannel &&
    !strongOpposition;
  const structuralRsiHasRoom =
    Number.isFinite(rsi) &&
    (
      (direction === "BUY" && rsi <= entry.earlyStructuralRsiBuyMax) ||
      (direction === "SELL" && rsi >= entry.earlyStructuralRsiSellMin)
    );
  const structuralTransitionQualified =
    enabled &&
    entry.earlyStructuralTransitionEnabled === true &&
    channelUnavailable &&
    structureBreakConfirmed &&
    technicalDirection === direction &&
    phoenixDirection === direction &&
    trendDirection === direction &&
    trendConfidence >= entry.earlyStructuralTrendConfidence &&
    coreDirection === direction &&
    coreStrength >= entry.earlyStructuralCoreStrength &&
    flowDirection === direction &&
    flowStrength >= entry.earlyStructuralFlowStrength &&
    macroDirection === opposite &&
    score >= entry.earlyStructuralMinimumScore &&
    margin >= entry.earlyStructuralMinimumMargin &&
    volumeRatio >= entry.earlyStructuralMinimumVolume &&
    structuralRsiHasRoom &&
    !strongOpposition;
  const independentBreakoutRsiHasRoom =
    Number.isFinite(rsi) &&
    (
      (direction === "BUY" && rsi <= entry.independentBreakoutRsiBuyMax) ||
      (direction === "SELL" && rsi >= entry.independentBreakoutRsiSellMin)
    );
  const independentBreakoutQualified =
    entry.independentBreakoutEnabled === true &&
    breakoutDirection === direction &&
    breakoutConfidence >= entry.independentBreakoutConfidence &&
    Number.isFinite(breakoutDistanceAtr) &&
    breakoutDistanceAtr <= entry.independentBreakoutMaximumDistanceAtr &&
    technicalDirection === direction &&
    technicalStrong &&
    technicalStrength >= entry.independentBreakoutTechnicalStrength &&
    coreDirection === direction &&
    coreStrength >= entry.independentBreakoutCoreStrength &&
    flowDirection === direction &&
    flowStrength >= entry.independentBreakoutFlowStrength &&
    score >= entry.independentBreakoutMinimumScore &&
    margin >= entry.independentBreakoutMinimumMargin &&
    volumeRatio >= entry.independentBreakoutMinimumVolume &&
    independentBreakoutRsiHasRoom &&
    oppositeAiSupportCount === 0 &&
    trendDirection !== opposite &&
    macroDirection !== opposite &&
    channelDirection !== opposite &&
    phoenixDirection !== opposite &&
    !strongOpposition;
  const qualified =
    channelTransitionQualified ||
    structuralTransitionQualified ||
    independentBreakoutQualified;
  const mode = channelTransitionQualified
    ? "CHANNEL"
    : structuralTransitionQualified
      ? "STRUCTURE"
      : independentBreakoutQualified
        ? "BREAKOUT"
        : "NONE";

  return {
    enabled,
    qualified,
    mode,
    channelTransitionQualified,
    structuralTransitionQualified,
    independentBreakoutQualified,
    directionalBreak,
    recentBreak,
    trendAligned,
    scoreReady,
    rsiHasRoom,
    aiImpulse,
    volumeImpulse,
    reversesPriorChannel,
    channelUnavailable,
    structureBreakConfirmed,
    structuralRsiHasRoom,
    independentBreakoutRsiHasRoom,
    breakoutDirection,
    breakoutConfidence,
    breakoutDistanceAtr,
    oppositeAiSupportCount,
    strongOpposition,
    breakAgeBars,
    edgeConfidence,
    trendConfidence,
    volumeRatio,
    score,
    margin,
  };
}

export {
  ASSET_PROFILES,
  assetProfileFor,
  channelBreakoutConflictsWithImpulse,
  decisiveConflictForecastSupport,
  earlyTransitionEntryAssessment,
  macroExtremeEntryAssessment,
  swingContinuationEntryAssessment,
};
