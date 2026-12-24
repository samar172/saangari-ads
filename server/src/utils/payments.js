const prisma = require('../db');
const { computeTds } = require('./pricing');

// Apply an edit to a recorded payment: re-derive TDS/net, update the Payment row
// (so the order balance re-derives) and adjust the matching client-ledger credit
// (so the client balance stays right). Used by the direct manager edit and by the
// approved EDIT_PAYMENT request, so both paths behave identically.
async function applyPaymentEdit(paymentId, body = {}) {
  const gross = Math.round(Number(body.amount));
  if (!(gross > 0)) throw new Error('Amount must be greater than zero');
  const pct = body.tdsApplicable ? Math.min(100, Math.max(0, Number(body.tdsPct) || 0)) : 0;
  const mode = body.mode || undefined;

  // Allow the payment date to be corrected too (back-dating a mis-entered date).
  let when;
  if (body.receivedAt) {
    const d = new Date(body.receivedAt);
    if (!Number.isNaN(d.getTime())) when = d;
  }

  return prisma.$transaction(async (tx) => {
    const pay = await tx.payment.findUnique({ where: { id: paymentId }, include: { order: { select: { taxCategory: true, gstRate: true } } } });
    if (!pay) throw new Error('Payment no longer exists');

    // Fixed-amount TDS overrides the % calc; otherwise TDS is on the pre-GST value.
    let tdsAmount, netReceived;
    if (body.tdsApplicable && (body.tdsMode === 'FIXED' || body.tdsAmount != null)) {
      tdsAmount = Math.min(gross, Math.max(0, Math.round(Number(body.tdsAmount) || 0)));
      netReceived = gross - tdsAmount;
    } else {
      ({ tdsAmount, netReceived } = computeTds(gross, pct, pay.order?.taxCategory === 'GST', pay.order?.gstRate));
    }

    await tx.payment.update({
      where: { id: paymentId },
      data: {
        amount: gross,
        ...(mode ? { mode } : {}),
        ...(when ? { receivedAt: when } : {}),
        reference: body.reference !== undefined ? (body.reference || null) : pay.reference,
        tdsApplicable: tdsAmount > 0, tdsPct: pct, tdsAmount, netReceived,
      },
    });

    // The order is credited the full gross. Adjust the linked ledger credit; for
    // payments recorded before the paymentId link existed, best-effort match the
    // old credit (same client + amount) and adopt it so future edits are exact.
    let led = await tx.ledgerEntry.findFirst({ where: { paymentId, type: 'CREDIT' } });
    if (!led) {
      const order = pay.orderId ? await tx.order.findUnique({ where: { id: pay.orderId }, select: { orderNo: true } }) : null;
      led = await tx.ledgerEntry.findFirst({
        where: {
          clientId: pay.clientId, type: 'CREDIT', paymentId: null, amount: pay.amount,
          ...(order ? { narration: { contains: order.orderNo } } : {}),
        },
        orderBy: { date: 'desc' },
      });
    }
    if (led) await tx.ledgerEntry.update({ where: { id: led.id }, data: { amount: gross, paymentId } });

    return tx.payment.findUnique({ where: { id: paymentId } });
  });
}

module.exports = { applyPaymentEdit };
