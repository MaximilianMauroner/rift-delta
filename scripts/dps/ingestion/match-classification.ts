function finiteGameCreation(value: unknown): boolean {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && Number.isFinite(new Date(parsed).getTime());
}

export function classifyDpsMatch(info: {
  queueId?: unknown;
  mapId?: unknown;
  gameDuration?: unknown;
  gameCreation?: unknown;
  participants?: unknown;
} | null | undefined): "invalid" | "excluded-short" | "eligible" {
  if (info?.queueId !== 420 || info.mapId !== 11 || !Array.isArray(info.participants) ||
      info.participants.length !== 10 || typeof info.gameDuration !== "number" ||
      !Number.isFinite(info.gameDuration) || info.gameDuration < 0 ||
      !finiteGameCreation(info.gameCreation)) return "invalid";
  return info.gameDuration < 900 ? "excluded-short" : "eligible";
}
