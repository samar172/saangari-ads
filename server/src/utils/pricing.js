const dayjs = require('dayjs');

const GST_RATE = 18;

// Day rate is derived from the site's monthly rate (30-day month).
function dayRateOf(monthlyRate) {
  return Math.round(monthlyRate / 30);
}

// Price a single site line: rental for the display period.
// endDate is the *inclusive* last active day of the display. Billing uses flat
// 30-day months: a display from the 23rd for one month runs 23rd → 22nd of the
// next month and bills 30 days, regardless of the calendar length of that month.
//
// To count consistently we work off the exclusive take-down day (end + 1): whole
// months then contribute exactly 30 each and any leftover days are added on. This
// avoids the old off-by-one where a full calendar month billed 30 but a 31-day
// span billed 31.
function computeLine({ monthlyRate, startDate, endDate, dayRateOverride, monthlyRateOverride, dayRate: siteDayRate, billPerDay, rentalFree }) {
  const start = dayjs(startDate).startOf('day');
  const end = dayjs(endDate).startOf('day');
  if (end.isBefore(start)) throw new Error('End date must be on or after start date');

  const takeDown = end.add(1, 'day'); // exclusive day the hoarding comes down
  const months = takeDown.diff(start, 'month');
  const remainingDays = takeDown.diff(start.add(months, 'month'), 'day');
  const days = Math.max(1, (months * 30) + remainingDays);

  // Rental free of cost: the days still count, the rent is nil.
  if (rentalFree) return { days, dayRate: 0, subtotal: 0 };

  const hasDayOverride = dayRateOverride != null && dayRateOverride !== '' && Number(dayRateOverride) > 0;
  const effMonthly = monthlyRateOverride != null && monthlyRateOverride !== '' && Number(monthlyRateOverride) > 0
    ? Number(monthlyRateOverride) : Number(monthlyRate);
  // Effective day rate: an explicit per-line override wins; otherwise a loose
  // (per-day) line uses the site's own dayRate when set, falling back to
  // monthlyRate / 30.
  const effDayRate = hasDayOverride
    ? Number(dayRateOverride)
    : (siteDayRate != null && Number(siteDayRate) > 0 ? Number(siteDayRate) : dayRateOf(effMonthly));

  // Per-day billing for loose media and for explicit day-rate overrides (e.g. a
  // stopped display billed for the days it actually ran): day-rate × days.
  // Otherwise bill whole months at the full monthly rate and only the leftover
  // days at the day rate, so a one-month display equals exactly one month's rent.
  const perDay = billPerDay || hasDayOverride;
  const subtotal = perDay
    ? Math.round(effDayRate * days)
    : Math.round(months * effMonthly + remainingDays * (effMonthly / 30));

  return { days, dayRate: effDayRate, subtotal };
}

// Given a rental subtotal already in hand, layer on the order-level charges,
// the discount and the GST split. Shared by computeOrder (which prices lines
// from scratch) and recomputeOrderTotals (which re-prices a saved order from
// its existing line subtotals, after a stop or a shift changed the dates).
// `reprintTotal`: client-paid reprints — added after the discount (never discounted).
// GST rates a client can carry: standard 18%, or 5%.
const GST_RATES = [18, 5];
function normalizeGstRate(v) { const n = Number(v); return GST_RATES.includes(n) ? n : GST_RATE; }

function applyOrderCharges({ rentalSubtotal, addOnTotal, printingTotal, mountingTotal, discountPct, discountFlat, taxCategory, interState, reprintTotal = 0, gstRate = GST_RATE }) {
  const rate = normalizeGstRate(gstRate);
  const preDiscount = rentalSubtotal + addOnTotal + printingTotal + mountingTotal;
  // A flat ₹ discount (when > 0) overrides the percentage; capped at the pre-discount total.
  const flat = Math.round(Number(discountFlat) || 0);
  const discountAmount = flat > 0
    ? Math.min(flat, preDiscount)
    : Math.round(preDiscount * (Number(discountPct) || 0) / 100);
  const taxableAmount = preDiscount - discountAmount + Math.round(Number(reprintTotal) || 0);

  const gstApplicable = taxCategory === 'GST';
  const gstAmount = gstApplicable ? Math.round(taxableAmount * rate / 100) : 0;

  let cgst = 0, sgst = 0, igst = 0;
  if (gstApplicable) {
    if (interState) {
      igst = gstAmount;
    } else {
      cgst = Math.round(gstAmount / 2);
      sgst = gstAmount - cgst; // keep the split exactly summing to gstAmount
    }
  }

  return {
    rentalSubtotal, addOnTotal, printingTotal, mountingTotal,
    discountAmount, taxableAmount, reprintTotal: Math.round(Number(reprintTotal) || 0),
    cgst, sgst, igst, gstAmount,
    grandTotal: taxableAmount + gstAmount,
    gstRate: gstApplicable ? rate : 0,
  };
}

// Re-price a saved order from its surviving line subtotals. Cancelled and
// waitlisted lines contribute nothing; a stopped line contributes only the
// days it actually ran (its subtotal was already rewritten).
function recomputeOrderTotals(order, lines) {
  const BILLABLE = ['TENTATIVE', 'CONFIRMED', 'LIVE', 'COMPLETED', 'STOPPED'];
  const rentalSubtotal = lines
    .filter((l) => BILLABLE.includes(l.status))
    .reduce((s, l) => s + l.subtotal, 0);

  return applyOrderCharges({
    rentalSubtotal,
    addOnTotal: order.addOnTotal || 0,
    printingTotal: order.printingTotal || 0,
    mountingTotal: order.mountingCost || 0,
    discountPct: order.discountPct || 0,
    discountFlat: order.discountFlat || 0,
    taxCategory: order.taxCategory,
    interState: order.interState,
    reprintTotal: order.reprintTotal || 0,
    gstRate: order.gstRate,
  });
}

// Price a whole order: rental (many sites) + add-ons + printing + mounting,
// then discount, then GST split (CGST+SGST intra-state / IGST inter-state).
function computeOrder({
  items = [],            // [{ monthlyRate, startDate, endDate, dayRateOverride, siteId }]
  addOns = [],           // [{ label, amount }]
  noOfPrints = 0,
  printRate = 0,
  mountingCost = 0,
  discountPct = 0,
  discountFlat = 0,
  taxCategory = 'NON_GST',
  interState = false,
  // Per-site mode: each item carries its own printCharge / mountCharge and the
  // order's printing & mounting are their sums (noOfPrints/printRate ignored).
  chargesPerSite = false,
  reprintTotal = 0,      // existing client-paid reprints (edit keeps them)
  gstRate = GST_RATE,    // 18 or 5
}) {
  const lines = items.map((it) => ({
    ...computeLine(it), siteId: it.siteId,
    printCharge: chargesPerSite ? Math.round(Math.max(0, Number(it.printCharge) || 0)) : 0,
    mountCharge: chargesPerSite ? Math.round(Math.max(0, Number(it.mountCharge) || 0)) : 0,
  }));

  const totals = applyOrderCharges({
    rentalSubtotal: lines.reduce((s, l) => s + l.subtotal, 0),
    addOnTotal: (addOns || []).reduce((s, a) => s + (Number(a.amount) || 0), 0),
    printingTotal: chargesPerSite
      ? lines.reduce((s, l) => s + l.printCharge, 0)
      : Math.round((Number(noOfPrints) || 0) * (Number(printRate) || 0)),
    mountingTotal: chargesPerSite
      ? lines.reduce((s, l) => s + l.mountCharge, 0)
      : Math.round(Number(mountingCost) || 0),
    discountPct, discountFlat, taxCategory, interState, reprintTotal, gstRate,
  });

  return { lines, ...totals };
}

// TDS is deducted by the client on the taxable (pre-GST) value of a payment, not
// on the GST-inclusive gross. For a GST order the gross carries 18% GST, so strip
// it before applying the rate; a Non-GST payment has no GST to strip. `netReceived`
// is what actually reaches the bank; the order is still credited the full gross.
function computeTds(gross, pct, isGst, gstRate = GST_RATE) {
  const g = Number(gross) || 0;
  const p = Number(pct) || 0;
  const base = isGst ? g / (1 + normalizeGstRate(gstRate) / 100) : g;
  const tdsAmount = p > 0 ? Math.round(base * p / 100) : 0;
  return { tdsAmount, netReceived: g - tdsAmount };
}

module.exports = { computeOrder, computeLine, recomputeOrderTotals, applyOrderCharges, dayRateOf, GST_RATE, GST_RATES, normalizeGstRate, computeTds };
