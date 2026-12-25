/** Recharts takes sizes in px. This keeps them in step with the reader's font size. */
export const chartRem = (value: number) => value * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16)
