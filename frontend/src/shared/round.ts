/** A number to one decimal place, for the ms and MB fields observe events carry. */
export const round1 = (n: number): number => Math.round(n * 10) / 10;
