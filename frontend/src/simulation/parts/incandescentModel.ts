/** Simplified incandescent lamp: fixed hot resistance, not a thermal/startup model. */
export const LAMP_RATED_VOLTS_RMS = 230;
export const LAMP_DEFAULT_WATTS = 60;

export function lampWatts(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 && n <= 500 ? n : LAMP_DEFAULT_WATTS;
}

export function lampResistance(value: unknown): number {
  return LAMP_RATED_VOLTS_RMS ** 2 / lampWatts(value);
}
