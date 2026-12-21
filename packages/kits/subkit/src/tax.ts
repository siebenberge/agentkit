export type TaxConfig = {
  /**
   * Rate in basis points: 810 = 8.1 % (Swiss standard VAT). Plans and
   * usage charges with their own `taxRateBps` override it.
   */
  rateBps: number;
  /** `true` (default): plan prices include the tax. */
  inclusive?: boolean;
  /** Round invoice totals in CHF to 5 Rappen (cash rounding). */
  roundToFiveRappen?: boolean;
};

/** VAT of the lines at one rate. */
export type TaxBreakdown = {
  rateBps: number;
  /** Net amount at this rate. */
  net: number;
  tax: number;
};

/** Nearest multiple of 5 Rappen (Swiss cash rounding, .025 → .05). */
export function roundToFive(amount: number) {
  return Math.round(amount / 5) * 5;
}

/**
 * Totals of lines with their own rates (`rateBps` per line): VAT per rate,
 * then 5-Rappen rounding of the total in CHF when configured. The
 * invoice's `taxRateBps` is the rate of the largest amount.
 */
export function computeInvoiceTotals(
  lines: { amount: number; rateBps: number }[],
  currency: string,
  tax?: TaxConfig,
) {
  const byRate = new Map<number, number>();

  for (const line of lines) {
    byRate.set(line.rateBps, (byRate.get(line.rateBps) ?? 0) + line.amount);
  }

  if (byRate.size === 0) byRate.set(tax?.rateBps ?? 0, 0);

  const taxes: TaxBreakdown[] = [];
  let subtotal = 0;
  let taxTotal = 0;
  let total = 0;
  let main = { rateBps: 0, amount: -Infinity };

  for (const [rateBps, sum] of [...byRate].sort((a, b) => b[0] - a[0])) {
    const totals = computeTotals(sum, {
      rateBps,
      inclusive: tax?.inclusive,
    });

    taxes.push({ rateBps, net: totals.subtotal, tax: totals.tax });
    subtotal += totals.subtotal;
    taxTotal += totals.tax;
    total += totals.total;

    if (Math.abs(sum) > main.amount) main = { rateBps, amount: Math.abs(sum) };
  }

  const rounded =
    tax?.roundToFiveRappen && currency.toUpperCase() === 'CHF'
      ? roundToFive(total)
      : total;

  return {
    subtotal,
    tax: taxTotal,
    total: rounded,
    taxRateBps: main.rateBps,
    taxes,
    rounding: rounded - total,
  };
}

/**
 * What the customer pays for a price (adds the tax to prices without it) –
 * at `rateBps` (a plan's own rate) or the configured one.
 */
export function grossAmount(
  amount: number,
  tax?: TaxConfig | null,
  rateBps?: number,
) {
  return computeTotals(
    amount,
    tax ? { ...tax, rateBps: rateBps ?? tax.rateBps } : undefined,
  ).total;
}

export function computeTotals(lineSum: number, tax?: TaxConfig) {
  const rate = tax?.rateBps ?? 0;

  if (rate === 0) {
    return { subtotal: lineSum, tax: 0, total: lineSum, taxRateBps: 0 };
  }

  if (tax?.inclusive === false) {
    const taxAmount = Math.round((lineSum * rate) / 10_000);

    return {
      subtotal: lineSum,
      tax: taxAmount,
      total: lineSum + taxAmount,
      taxRateBps: rate,
    };
  }

  const taxAmount = Math.round((lineSum * rate) / (10_000 + rate));

  return {
    subtotal: lineSum - taxAmount,
    tax: taxAmount,
    total: lineSum,
    taxRateBps: rate,
  };
}
