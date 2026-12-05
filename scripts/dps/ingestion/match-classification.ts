export function classifyDpsMatch(info: {
  queueId?: unknown;
  mapId?: unknown;
  gameDuration?: unknown;
  participants?: unknown;
} | null | undefined): "invalid" | "excluded-short" | "eligible" {
  if (info?.queueId !== 420 || info.mapId !== 11 || !Array.isArray(info.participants) ||
      info.participants.length !== 10 || typeof info.gameDuration !== "number" ||
      !Number.isFinite(info.gameDuration) || info.gameDuration < 0) return "invalid";
  return info.gameDuration < 900 ? "excluded-short" : "eligible";
}
