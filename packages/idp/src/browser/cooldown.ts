export const MAGIC_LINK_COOLDOWN_SECONDS = 60;

export function parseRetryAfterSeconds(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.min(3600, Math.ceil(parsed));
}

export function startMagicLinkCooldown(
  seconds: number,
  onTick: (remaining: number) => void,
  onComplete: () => void,
): () => void {
  let remaining = Math.min(
    3600,
    Math.max(1, Math.ceil(seconds)),
  );
  onTick(remaining);
  const timer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(timer);
      onComplete();
      return;
    }
    onTick(remaining);
  }, 1_000);
  return () => clearInterval(timer);
}
