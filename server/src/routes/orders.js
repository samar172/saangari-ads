const router = require('express').Router();
const dayjs = require('dayjs');
const PDFDocument = require('pdfkit');
const { Prisma } = require('@prisma/client');
const prisma = require('../db');
const { requireRole, requirePermission } = require('../middleware/auth');
const { computeOrder, computeLine, recomputeOrderTotals, computeTds, normalizeGstRate } = require('../utils/pricing');
const { settleInCash } = require('../utils/settle');
const { applyPaymentEdit } = require('../utils/payments');
const { advanceCampaignLifecycle } = require('../utils/lifecycle');
const { nextOrderNo, nextBookingNo } = require('../utils/counters');
const { logActivity } = require('../utils/activity');
const { writeLineNotes } = require('../utils/pdf');
const { docxToPdf } = require('../utils/docxToPdf');
const { buildQuotationDocx } = require('../utils/quotationDocx');
const { billingPlan } = require('../utils/billingPlan');
const { previewWaitlistOverride, applyWaitlistOverride } = require('../utils/waitlist');
const { planInclude, bankAccountsOf, defaultBankFor } = require('../utils/invoicing');

const INR = (n) => 'Rs ' + Number(n || 0).toLocaleString('en-IN');
const ACTIVE = ['TENTATIVE', 'CONFIRMED', 'LIVE'];

// Detect an overlapping active booking on a site.
// `db` is the prisma client or an active transaction — pass the tx so the check
// and the insert that follows it are atomic under a site-row lock (see
// lockSites), which is what actually stops two concurrent bookings racing.
// When shifting, exclude only the line being moved — a sibling line of the same
// order sitting on the target is still a real clash.
//
// endDate is the *inclusive* last active day: a display Aug 9 → Oct 8 occupies
// every day up to and including Oct 8, so a new display starting Oct 9 does NOT
// overlap, but one starting Oct 8 does. Hence inclusive bounds — two bookings
// clash iff existing.start <= new.end AND existing.end >= new.start. Back-to-back
// bookings (one ends the day before the next begins) correctly do not clash.
async function findConflict(db, siteId, startDate, endDate, { excludeOrderId, excludeBookingId } = {}) {
  return db.booking.findFirst({
    where: {
      siteId,
      ...(excludeOrderId ? { orderId: { not: excludeOrderId } } : {}),
      ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
      status: { in: ACTIVE },
      startDate: { lte: new Date(endDate) },
      endDate: { gte: new Date(startDate) },
    },
    include: { order: { include: { client: { select: { name: true } } } } },
  });
}

// Two date ranges overlap on the same site, inclusive end (mirrors findConflict).
function rangesOverlap(startA, endA, startB, endB) {
  return new Date(startA) <= new Date(endB) && new Date(endA) >= new Date(startB);
}

// Serialize concurrent bookings on the same physical sites: take a row lock on
// the Site rows up front so a second transaction touching any of the same sites
// blocks until this one commits. Without it, two overlapping bookings can both
// pass findConflict (time-of-check) before either inserts (time-of-use).
async function lockSites(tx, siteIds) {
  const ids = [...new Set(siteIds.map(Number))].filter(Number.isInteger);
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT id FROM "Site" WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`;
}

// Thrown inside a booking transaction when a REGULAR line clashes; mapped to 409.
class BookingConflict extends Error {
  constructor(message) { super(message); this.status = 409; }
}

const orderInclude = {
  client: true,
  category: true,
  company: true,
  createdBy: { select: { id: true, name: true } },
  printingPartner: true,
  addOns: true,
  payments: { include: { recordedBy: { select: { name: true } } }, orderBy: { receivedAt: 'desc' } },
  reminders: { orderBy: { dueDate: 'asc' } },
  invoices: true,
  reprints: { orderBy: { id: 'desc' }, include: { printingPartner: { select: { id: true, name: true } } } },
  items: {
    include: {
      site: true,
      photos: { include: { uploadedBy: { select: { name: true } } }, orderBy: { takenAt: 'asc' } },
      shifts: {
        orderBy: { shiftedAt: 'desc' },
        include: {
          fromSite: { select: { code: true, location: true } },
          toSite: { select: { code: true, location: true } },
          by: { select: { name: true } },
        },
      },
    },
  },
};

// Release a site back to AVAILABLE unless another live REGULAR booking still
// holds it. Loose bookings are rotational and never occupy the inventory tile, so
// they don't keep a site marked BOOKED.
async function releaseSite(tx, siteId, exceptBookingId) {
  const stillHeld = await tx.booking.findFirst({
    where: { siteId, status: { in: ACTIVE }, type: { not: 'LOOSE' }, id: exceptBookingId ? { not: exceptBookingId } : undefined },
  });
  if (!stillHeld) await tx.site.update({ where: { id: siteId }, data: { status: 'AVAILABLE' } });
}

// Re-price the order from its saved lines (dates change when a line is stopped
// or shifted, so the stored order totals go stale).
async function repriceOrder(tx, orderId) {
  const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
  const t = recomputeOrderTotals(order, order.items);
  await tx.order.update({
    where: { id: orderId },
    data: {
      rentalSubtotal: t.rentalSubtotal, discountAmount: t.discountAmount, taxableAmount: t.taxableAmount,
      cgst: t.cgst, sgst: t.sgst, igst: t.igst, gstAmount: t.gstAmount, grandTotal: t.grandTotal,
    },
  });
}

// A quotation is a proposal, not a receivable — nobody owes anything until it is
// confirmed — and a cancelled order is dead. Neither carries a balance, so they
// must never surface as money due on the order list, the client's balance or the
// dashboard. Only RECEIVABLE statuses do.
const RECEIVABLE = ['CONFIRMED', 'LIVE', 'COMPLETED'];

function withDerived(order) {
  const paid = (order.payments || []).reduce((s, p) => s + p.amount, 0);
  const receivable = RECEIVABLE.includes(order.status);
  // How much of the campaign has actually been billed so far (live invoices).
  const invoicedToDate = (order.invoices || [])
    .filter((i) => i.status !== 'CANCELLED')
    .reduce((s, i) => s + (i.total || 0), 0);
  return {
    ...order,
    amountPaid: paid,
    receivable,
    // Whole-contract balance (total − paid) kept for existing callers.
    balanceDue: receivable ? Math.max(0, (order.grandTotal || 0) - paid) : 0,
    // Invoice-based view: what's been billed, and what's outstanding on billed
    // amounts (invoiced − paid). unbilled = contract value not yet invoiced.
    invoicedToDate,
    outstanding: receivable ? Math.max(0, invoicedToDate - paid) : 0,
    unbilled: receivable ? Math.max(0, (order.grandTotal || 0) - invoicedToDate) : 0,
  };
}

// List orders (Sales sees only their own)
router.get('/', async (req, res) => {
  const { status, clientId, mine, companyId, excludeStatus } = req.query;
  const where = {};
  if (status) where.status = status;
  // The Campaigns list asks for everything-but-quotations; without this a
  // quotation shows up alongside real bookings.
  else if (excludeStatus) where.status = { notIn: String(excludeStatus).split(',') };
  if (clientId) where.clientId = Number(clientId);
  if (companyId) where.companyId = Number(companyId);
  // Sales can view every campaign (business decision); `?mine=true` still lets
  // any user narrow the list to their own.
  if (mine === 'true') where.createdById = req.user.id;

  const orders = await prisma.order.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: {
      client: { select: { id: true, name: true, phone: true, company: true, taxCategory: true } },
      category: { select: { id: true, name: true } },
      company: { select: { id: true, name: true, code: true, gstHidden: true } },
      createdBy: { select: { id: true, name: true } },
      // startDate/endDate drive the display-period columns on the orders table.
      items: {
        select: {
          id: true, siteId: true, status: true, startDate: true, endDate: true, type: true,
          site: { select: { code: true } }, photos: { select: { id: true } },
        },
      },
      payments: { select: { amount: true } },
      invoices: { select: { id: true, invoiceNo: true, status: true, issuedAt: true, total: true, editableUntil: true, periodLabel: true } },
    },
  });
  // Flag orders that have an open Sales-raised approval (confirm/invoice) so the
  // list can show a "Pending approval" badge without a per-row query.
  const pending = await prisma.approvalRequest.findMany({
    where: { status: 'PENDING', action: { in: ['CONFIRM_ORDER', 'GENERATE_INVOICE', 'OVERRIDE_WAITLIST'] }, entityType: 'order' },
    select: { entityId: true, action: true },
  });
  const pendingByOrder = {};
  for (const p of pending) (pendingByOrder[p.entityId] ||= []).push(p.action);
  res.json(orders.map((o) => ({ ...withDerived(o), pendingApprovals: pendingByOrder[o.id] || [] })));
});

// Campaign access is open to all internal roles (Sales included) — cancellation
// and deletion are the only sensitive actions, and those go through the approval
// queue. Kept as a hook so per-order scoping can be reinstated if policy changes.
function salesForbidden() {
  return false;
}

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const order = await prisma.order.findUnique({ where: { id }, include: orderInclude });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (salesForbidden(req, order)) return res.status(404).json({ error: 'Order not found' });
  const pending = await prisma.approvalRequest.findMany({
    where: { status: 'PENDING', action: { in: ['CONFIRM_ORDER', 'GENERATE_INVOICE', 'OVERRIDE_WAITLIST'] }, entityType: 'order', entityId: id },
    select: { action: true },
  });
  res.json({ ...withDerived(order), pendingApprovals: pending.map((p) => p.action) });
});

// Live quote (no persistence) for the order form
router.post('/quote', async (req, res) => {
  try {
    const priced = await priceFromBody(req.body || {});
    res.json(priced.result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Shared: load sites for the requested lines and price the whole order.
// Per-site printing detail saved on each line (per-site charging only):
// no. of prints and material. Null when not given → order-level values apply.
function sitePrintFields(src, chargesPerSite) {
  if (!chargesPerSite) return { prints: null, printMaterial: null };
  const n = src.prints === '' || src.prints == null ? null : Math.max(0, Math.round(Number(src.prints) || 0));
  return { prints: n, printMaterial: src.printMaterial ? String(src.printMaterial).slice(0, 80) : null };
}

async function priceFromBody(body) {
  const {
    items = [], addOns = [], noOfPrints = 0, printRate = 0, mountingCost = 0,
    discountPct = 0, discountFlat = 0, taxCategory = 'NON_GST', interState = false, type = 'REGULAR',
    chargesPerSite = false, reprintTotal = 0, gstRate = 18,
  } = body;
  if (!Array.isArray(items) || items.length === 0) throw new Error('Add at least one site');

  const siteIds = items.map((i) => Number(i.siteId));
  const sites = await prisma.site.findMany({ where: { id: { in: siteIds } } });
  const byId = Object.fromEntries(sites.map((s) => [s.id, s]));

  // Loose media is billed by the day (site.dayRate, falling back to monthly/30).
  const billPerDay = type === 'LOOSE';
  const pricedItems = items.map((i) => {
    const site = byId[Number(i.siteId)];
    if (!site) throw new Error(`Site ${i.siteId} not found`);
    // Refuse a ₹0 line: a site with no rate silently priced the booking at nothing.
    const hasRate = !!i.rentalFree || Number(i.monthlyRateOverride) > 0 || Number(i.dayRateOverride) > 0
      || Number(site.monthlyRate) > 0 || (billPerDay && Number(site.dayRate) > 0);
    if (!hasRate) throw new Error(`${site.code} has no rate set — set its rate in Inventory, or enter a rate on the line.`);
    return {
      siteId: site.id, monthlyRate: site.monthlyRate, dayRate: site.dayRate, billPerDay, startDate: i.startDate, endDate: i.endDate,
      dayRateOverride: i.dayRateOverride, monthlyRateOverride: i.monthlyRateOverride,
      printCharge: i.printCharge, mountCharge: i.mountCharge, rentalFree: !!i.rentalFree,
    };
  });

  // Discount is a percentage — clamp to [0,100] so a stray value can't drive
  // taxable/GST/grand-total negative.
  const discPct = Math.min(100, Math.max(0, Number(discountPct) || 0));
  const result = computeOrder({
    items: pricedItems, addOns, noOfPrints, printRate, mountingCost,
    discountPct: discPct, discountFlat: Math.max(0, Number(discountFlat) || 0), taxCategory, interState,
    chargesPerSite: !!chargesPerSite, reprintTotal, gstRate,
  });
  return { result, sites: byId };
}

// Create an order (quotation) with its site line-items, add-ons and reminders.
router.post('/', requirePermission('campaigns', 'add'), async (req, res) => {
  const body = req.body || {};
  const {
    clientId, categoryId, companyId, items = [], type = 'REGULAR', bookingDate, description,
    printingPartnerId, printMaterial, noOfPrints = 0, printRate = 0, printCost = 0, mountingCost = 0,
    monitoring = false, monitorStart = false, monitorMid = false, monitorEnd = false,
    taxCategory: rawTaxCategory = 'NON_GST', interState = false, placeOfSupply,
    paymentTerms: rawPaymentTerms = 'ADVANCE',
    discountPct = 0, discountFlat = 0, discountRemarks, printRemarks, addOns = [], notes, status = 'QUOTATION',
    billingCycle = null, nextBillingDate = null, chargesPerSite = false, gstRate: rawGstRate,
  } = body;

  // Only the two known terms are allowed; anything else falls back to ADVANCE.
  const paymentTerms = rawPaymentTerms === 'POSTPAID' ? 'POSTPAID' : 'ADVANCE';

  // Sales cannot confirm a booking directly — a Sales-created CONFIRMED booking
  // is saved as a quotation (which still holds the sites as TENTATIVE) and a
  // CONFIRM_ORDER approval is filed for a Manager/Admin to activate it.
  const needsConfirmApproval = status === 'CONFIRMED' && req.user.role === 'SALES';
  const effectiveStatus = needsConfirmApproval ? 'QUOTATION' : status;

  // Look up the company and enforce GST rules
  if (!companyId) return res.status(400).json({ error: 'Company is required' });
  const company = await prisma.company.findUnique({ where: { id: Number(companyId) } });
  if (!company) return res.status(400).json({ error: 'Invalid company' });

  // Saangari Ads: gstHidden=true  → force NON_GST
  // Saangari Company: gstMandatory=true → force GST
  let taxCategory = rawTaxCategory;
  if (company.gstHidden) taxCategory = 'NON_GST';
  if (company.gstMandatory) taxCategory = 'GST';

  if (!clientId) return res.status(400).json({ error: 'Client is required' });
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Add at least one site' });

  // Category lives on the client now, so an order inherits it. An explicit
  // categoryId in the body still wins, which keeps older callers working.
  let effectiveCategoryId = categoryId ? Number(categoryId) : null;
  if (!effectiveCategoryId) {
    const client = await prisma.client.findUnique({
      where: { id: Number(clientId) },
      select: { categoryId: true },
    });
    if (!client) return res.status(400).json({ error: 'Invalid client' });
    effectiveCategoryId = client.categoryId;
  }

  for (const it of items) {
    if (!it.siteId || !it.startDate || !it.endDate) return res.status(400).json({ error: 'Each site needs a start and end date' });
  }

  // GST rate: the one chosen on the booking, else the client's (18% or 5%).
  const clientRow = await prisma.client.findUnique({ where: { id: Number(clientId) }, select: { gstRate: true } });
  const gstRate = normalizeGstRate(rawGstRate ?? clientRow?.gstRate);

  // Price it
  let priced;
  try { priced = await priceFromBody({ items, addOns, noOfPrints, printRate, mountingCost, discountPct, discountFlat, taxCategory, interState, type, chargesPerSite, gstRate }); }
  catch (e) { return res.status(400).json({ error: e.message }); }

  // Reject a request that double-books the same site against itself: two lines
  // on one site with overlapping dates would each pass the DB conflict check
  // (neither is persisted yet), so guard it here before we touch the database.
  for (let a = 0; a < items.length; a++) {
    for (let b = a + 1; b < items.length; b++) {
      if (Number(items[a].siteId) !== Number(items[b].siteId)) continue;
      if (rangesOverlap(items[a].startDate, items[a].endDate, items[b].startDate, items[b].endDate)) {
        const code = priced.sites[Number(items[a].siteId)]?.code || 'A site';
        return res.status(409).json({ error: `${code} appears twice with overlapping dates in this order.` });
      }
    }
  }

  const r = priced.result;

  // Reminder due dates from the campaign envelope
  const starts = items.map((i) => dayjs(i.startDate));
  const ends = items.map((i) => dayjs(i.endDate));
  const minStart = starts.reduce((a, b) => (b.isBefore(a) ? b : a));
  const maxEnd = ends.reduce((a, b) => (b.isAfter(a) ? b : a));
  const midDate = minStart.add(Math.round(maxEnd.diff(minStart, 'day') / 2), 'day');
  const reminders = [];
  if (monitoring) {
    if (monitorStart) reminders.push({ phase: 'START', dueDate: minStart.toDate() });
    if (monitorMid) reminders.push({ phase: 'MID', dueDate: midDate.toDate() });
    if (monitorEnd) reminders.push({ phase: 'END', dueDate: maxEnd.toDate() });
  }

  let order;
  try {
    order = await prisma.$transaction(async (tx) => {
    // Lock the involved sites, then re-check conflicts inside the transaction so
    // a concurrent booking on the same site can't slip between check and insert.
    await lockSites(tx, items.map((i) => i.siteId));
    // Status is tracked per line index, not per site: one order can legitimately
    // carry the same site twice (back-to-back dates), and keying by siteId would
    // let the second line clobber the first.
    const lineStatus = [];
    for (const it of items) {
      const conflict = await findConflict(tx, Number(it.siteId), it.startDate, it.endDate);
      if (conflict && type === 'REGULAR')
        throw new BookingConflict(`${priced.sites[Number(it.siteId)]?.code || 'Site'} is already booked for these dates by ${conflict.order.client.name}. Use a Loose booking to waitlist.`);
      lineStatus.push(conflict && type === 'LOOSE' ? 'WAITLIST' : (effectiveStatus === 'CONFIRMED' ? 'CONFIRMED' : 'TENTATIVE'));
    }

    // Allocate the order number only after the checks pass, so a rejected
    // booking doesn't burn a number and leave a gap in the SO- sequence.
    const orderNo = await nextOrderNo();
    const created = await tx.order.create({
      data: {
        orderNo, clientId: Number(clientId), createdById: req.user.id,
        companyId: Number(companyId),
        categoryId: effectiveCategoryId,
        status: effectiveStatus === 'CONFIRMED' ? 'CONFIRMED' : 'QUOTATION',
        bookingDate: bookingDate ? new Date(bookingDate) : new Date(),
        description,
        billingCycle: billingCycle || null,
        // On a billing cycle the first bill is due when the campaign starts,
        // unless a date was chosen; it then rolls forward with each bill.
        nextBillingDate: nextBillingDate ? new Date(nextBillingDate) : (billingCycle ? new Date(minStart.format('YYYY-MM-DD')) : null),
        printingPartnerId: printingPartnerId ? Number(printingPartnerId) : null,
        printMaterial: printMaterial || null,
        noOfPrints: Number(noOfPrints) || 0, printRate: Number(printRate) || 0, printingTotal: r.printingTotal,
        printCost: Math.round(Number(printCost) || 0),
        mountingCost: r.mountingTotal, chargesPerSite: !!chargesPerSite,
        monitoring: !!monitoring, monitorStart: !!monitorStart, monitorMid: !!monitorMid, monitorEnd: !!monitorEnd,
        taxCategory, gstRate, interState: !!interState, placeOfSupply: placeOfSupply || 'Rajasthan',
        paymentTerms,
        discountPct: Math.min(100, Math.max(0, Number(discountPct) || 0)),
        discountFlat: Math.max(0, Number(discountFlat) || 0), discountRemarks, printRemarks: printRemarks || null,
        rentalSubtotal: r.rentalSubtotal, addOnTotal: r.addOnTotal, discountAmount: r.discountAmount,
        taxableAmount: r.taxableAmount, cgst: r.cgst, sgst: r.sgst, igst: r.igst,
        gstAmount: r.gstAmount, grandTotal: r.grandTotal, notes,
        addOns: { create: (addOns || []).filter((a) => a.label).map((a) => ({ label: a.label, amount: Number(a.amount) || 0 })) },
        reminders: { create: reminders },
      },
    });

    // r.lines is index-aligned with items (computeOrder maps items 1:1), so pair
    // each priced line with its own source item and status by position.
    for (let i = 0; i < r.lines.length; i++) {
      const line = r.lines[i];
      const bookingNo = await nextBookingNo();
      const st = lineStatus[i];
      const src = items[i];
      await tx.booking.create({
        data: {
          bookingNo, orderId: created.id, siteId: line.siteId, type,
          status: st,
          startDate: new Date(src.startDate),
          endDate: new Date(src.endDate),
          days: line.days, dayRate: line.dayRate, subtotal: line.subtotal,
          printCharge: line.printCharge, mountCharge: line.mountCharge, rentalFree: !!src.rentalFree,
          ...sitePrintFields(src, chargesPerSite),
          displayNotes: src.displayNotes || null,
        },
      });
      // Reflect hold on the tile — but a loose booking never occupies the tile
      // (rotational), so it leaves the site AVAILABLE in inventory.
      if (type !== 'LOOSE') {
        if (st === 'TENTATIVE') await tx.site.update({ where: { id: line.siteId }, data: { status: 'TENTATIVE' } });
        if (st === 'CONFIRMED') await tx.site.update({ where: { id: line.siteId }, data: { status: 'BOOKED' } });
      }
    }

    return tx.order.findUnique({ where: { id: created.id }, include: orderInclude });
    });
  } catch (e) {
    if (e instanceof BookingConflict) return res.status(409).json({ error: e.message });
    throw e;
  }

  // A confirmed campaign entered with past dates should settle right away — go
  // LIVE/COMPLETED and free its sites now, instead of waiting for the hourly sweep.
  if (order.status === 'CONFIRMED') {
    try {
      await advanceCampaignLifecycle();
      order = await prisma.order.findUnique({ where: { id: order.id }, include: orderInclude });
    } catch (e) { console.error('[lifecycle] post-create failed:', e.message); }
  }

  // Sales asked to confirm → file the approval instead of activating.
  let pendingApprovals = [];
  if (needsConfirmApproval) {
    await prisma.approvalRequest.create({
      data: {
        action: 'CONFIRM_ORDER', entityType: 'order', entityId: order.id,
        label: `${order.orderNo} · ${order.client?.company?.trim() || order.client?.name || ''} · confirm booking`,
        requestedById: req.user.id,
      },
    });
    pendingApprovals = ['CONFIRM_ORDER'];
  }

  logActivity({
    type: 'BOOKING', user: req.user, orderId: order.id, orderNo: order.orderNo,
    summary: needsConfirmApproval ? `Booking awaiting approval · ${order.orderNo}` : `New booking · ${order.orderNo}`,
    detail: `${order.items?.length || 0} site${(order.items?.length || 0) !== 1 ? 's' : ''} · ₹${Number(order.grandTotal || 0).toLocaleString('en-IN')}`,
  });
  res.status(201).json({ ...withDerived(order), pendingApprovals });
});

// Full campaign edit — SUPER_ADMIN only. Rewrites order-level fields, printing,
// discount, add-ons and the whole site line-up in one shot. Line items are
// diffed by their existing booking id so kept lines (and their monitoring photos
// / shift history) survive; only sites dropped from the campaign are deleted.
// Refuses once an invoice exists — editing amounts would desync the bill.
router.put('/:id', requireRole('SUPER_ADMIN'), async (req, res) => {
  const id = Number(req.params.id);
  const existing = await prisma.order.findUnique({
    where: { id },
    include: { items: true, invoices: true },
  });
  if (!existing) return res.status(404).json({ error: 'Order not found' });
  // Cancelled invoices don't count — once a wrong bill is cancelled the
  // campaign can be corrected and re-billed.
  if (existing.invoices.some((i) => i.status !== 'CANCELLED')) {
    return res.status(409).json({ error: 'This campaign already has an invoice. Cancel the invoice before editing it.' });
  }

  const body = req.body || {};
  const {
    clientId = existing.clientId, categoryId, companyId = existing.companyId,
    items = [], type = existing.items?.[0]?.type || 'REGULAR', bookingDate, description,
    printingPartnerId, printMaterial, noOfPrints = 0, printRate = 0, printCost = 0, mountingCost = 0,
    monitoring = false, monitorStart = false, monitorMid = false, monitorEnd = false,
    taxCategory: rawTaxCategory = 'NON_GST', interState = false, placeOfSupply,
    paymentTerms: rawPaymentTerms = 'ADVANCE',
    discountPct = 0, discountFlat = existing.discountFlat, discountRemarks, printRemarks = existing.printRemarks, addOns = [], notes,
    billingCycle = existing.billingCycle, nextBillingDate = existing.nextBillingDate,
    chargesPerSite = existing.chargesPerSite, gstRate: rawGstRate = existing.gstRate,
  } = body;

  const paymentTerms = rawPaymentTerms === 'POSTPAID' ? 'POSTPAID' : 'ADVANCE';

  const company = await prisma.company.findUnique({ where: { id: Number(companyId) } });
  if (!company) return res.status(400).json({ error: 'Invalid company' });
  let taxCategory = rawTaxCategory;
  if (company.gstHidden) taxCategory = 'NON_GST';
  if (company.gstMandatory) taxCategory = 'GST';

  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Add at least one site' });
  for (const it of items) {
    if (!it.siteId || !it.startDate || !it.endDate) return res.status(400).json({ error: 'Each site needs a start and end date' });
  }

  // Category falls back to the client's, matching create.
  let effectiveCategoryId = categoryId ? Number(categoryId) : null;
  if (!effectiveCategoryId) {
    const client = await prisma.client.findUnique({ where: { id: Number(clientId) }, select: { categoryId: true } });
    if (!client) return res.status(400).json({ error: 'Invalid client' });
    effectiveCategoryId = client.categoryId;
  }

  const gstRate = normalizeGstRate(rawGstRate);
  let priced;
  try { priced = await priceFromBody({ items, addOns, noOfPrints, printRate, mountingCost, discountPct, discountFlat, taxCategory, interState, type, chargesPerSite, gstRate, reprintTotal: existing.reprintTotal || 0 }); }
  catch (e) { return res.status(400).json({ error: e.message }); }

  // Same self-overlap guard as create: two lines on one site with overlapping
  // dates would each pass the DB conflict check before either is written.
  for (let a = 0; a < items.length; a++) {
    for (let b = a + 1; b < items.length; b++) {
      if (Number(items[a].siteId) !== Number(items[b].siteId)) continue;
      if (rangesOverlap(items[a].startDate, items[a].endDate, items[b].startDate, items[b].endDate)) {
        const code = priced.sites[Number(items[a].siteId)]?.code || 'A site';
        return res.status(409).json({ error: `${code} appears twice with overlapping dates in this order.` });
      }
    }
  }

  const r = priced.result;

  // Reminder envelope from the new dates.
  const starts = items.map((i) => dayjs(i.startDate));
  const ends = items.map((i) => dayjs(i.endDate));
  const minStart = starts.reduce((a, b) => (b.isBefore(a) ? b : a));
  const maxEnd = ends.reduce((a, b) => (b.isAfter(a) ? b : a));
  const midDate = minStart.add(Math.round(maxEnd.diff(minStart, 'day') / 2), 'day');
  const reminders = [];
  if (monitoring) {
    if (monitorStart) reminders.push({ phase: 'START', dueDate: minStart.toDate() });
    if (monitorMid) reminders.push({ phase: 'MID', dueDate: midDate.toDate() });
    if (monitorEnd) reminders.push({ phase: 'END', dueDate: maxEnd.toDate() });
  }

  // Confirmed-ish orders keep their commitment on edit; lifecycle re-derives
  // LIVE/COMPLETED from the new dates afterwards. Quotations stay tentative.
  const confirmedish = ['CONFIRMED', 'LIVE', 'COMPLETED'].includes(existing.status);
  const baseLineStatus = confirmedish ? 'CONFIRMED' : 'TENTATIVE';

  let order;
  try {
    order = await prisma.$transaction(async (tx) => {
      // Lock every site that is involved before or after the edit.
      const allSiteIds = [...new Set([...existing.items.map((b) => b.siteId), ...items.map((i) => Number(i.siteId))])];
      await lockSites(tx, allSiteIds);

      // Conflict-check each new line against OTHER orders (this order's own
      // bookings are excluded, so a kept line never clashes with itself).
      const lineStatus = [];
      for (const it of items) {
        const conflict = await findConflict(tx, Number(it.siteId), it.startDate, it.endDate, { excludeOrderId: id });
        if (conflict && type === 'REGULAR')
          throw new BookingConflict(`${priced.sites[Number(it.siteId)]?.code || 'Site'} is already booked for these dates by ${conflict.order.client.name}. Use a Loose booking to waitlist.`);
        // A loose line that is already a real booking (e.g. a waitlist that was
        // overridden) and whose site and dates are unchanged keeps its place — an
        // edit must not push it back onto the waitlist.
        const prev = existing.items.find((b) => b.id === Number(it.id));
        const sameSpot = prev && prev.status !== 'WAITLIST' && prev.siteId === Number(it.siteId)
          && dayjs(prev.startDate).isSame(dayjs(it.startDate), 'day') && dayjs(prev.endDate).isSame(dayjs(it.endDate), 'day');
        lineStatus.push(conflict && type === 'LOOSE' && !sameSpot ? 'WAITLIST' : baseLineStatus);
      }

      // Diff lines by existing booking id. Anything the payload no longer keeps
      // is removed (its photos cascade away) and its site freed.
      const keptIds = new Set(items.map((i) => Number(i.id)).filter(Boolean));
      const removed = existing.items.filter((b) => !keptIds.has(b.id));
      for (const b of removed) {
        await tx.booking.delete({ where: { id: b.id } });
        await releaseSite(tx, b.siteId);
      }

      // Update kept lines in place; create genuinely new ones. r.lines is index-
      // aligned with items (computeOrder maps 1:1).
      for (let i = 0; i < r.lines.length; i++) {
        const line = r.lines[i];
        const src = items[i];
        const st = lineStatus[i];
        const data = {
          siteId: line.siteId, type, status: st,
          startDate: new Date(src.startDate), endDate: new Date(src.endDate),
          days: line.days, dayRate: line.dayRate, subtotal: line.subtotal,
          printCharge: line.printCharge, mountCharge: line.mountCharge, rentalFree: !!src.rentalFree,
          ...sitePrintFields(src, chargesPerSite),
          displayNotes: src.displayNotes || null,
        };
        const matchId = Number(src.id) || null;
        if (matchId && existing.items.some((b) => b.id === matchId)) {
          await tx.booking.update({ where: { id: matchId }, data });
        } else {
          await tx.booking.create({ data: { ...data, bookingNo: await nextBookingNo(), orderId: id } });
        }
        if (type !== 'LOOSE') {
          if (st === 'TENTATIVE') await tx.site.update({ where: { id: line.siteId }, data: { status: 'TENTATIVE' } });
          if (st === 'CONFIRMED') await tx.site.update({ where: { id: line.siteId }, data: { status: 'BOOKED' } });
        }
      }

      // Rebuild reminders from the fresh monitoring settings + date envelope.
      await tx.reminder.deleteMany({ where: { orderId: id } });

      await tx.order.update({
        where: { id },
        data: {
          // Relation FKs go through connect/disconnect: the nested add-on/reminder
          // writes below force Prisma's "checked" update input, which rejects raw
          // scalar foreign keys (clientId/companyId/…).
          client: { connect: { id: Number(clientId) } },
          company: { connect: { id: Number(companyId) } },
          category: effectiveCategoryId ? { connect: { id: effectiveCategoryId } } : { disconnect: true },
          printingPartner: printingPartnerId ? { connect: { id: Number(printingPartnerId) } } : { disconnect: true },
          // Normalise confirmed-ish states to CONFIRMED so lifecycle can re-derive
          // LIVE/COMPLETED from the edited dates; quotations/cancelled are left be.
          status: confirmedish ? 'CONFIRMED' : existing.status,
          bookingDate: bookingDate ? new Date(bookingDate) : existing.bookingDate,
          description,
          printMaterial: printMaterial || null,
          noOfPrints: Number(noOfPrints) || 0, printRate: Number(printRate) || 0, printingTotal: r.printingTotal,
          printCost: Math.round(Number(printCost) || 0),
          mountingCost: r.mountingTotal, chargesPerSite: !!chargesPerSite,
          monitoring: !!monitoring, monitorStart: !!monitorStart, monitorMid: !!monitorMid, monitorEnd: !!monitorEnd,
          taxCategory, gstRate, interState: !!interState, placeOfSupply: placeOfSupply || 'Rajasthan',
          paymentTerms,
          billingCycle: billingCycle || null,
          nextBillingDate: nextBillingDate ? new Date(nextBillingDate) : (billingCycle ? new Date(minStart.format('YYYY-MM-DD')) : null),
          discountPct: Math.min(100, Math.max(0, Number(discountPct) || 0)),
          discountFlat: Math.max(0, Number(discountFlat) || 0), discountRemarks, printRemarks: printRemarks || null,
          rentalSubtotal: r.rentalSubtotal, addOnTotal: r.addOnTotal, discountAmount: r.discountAmount,
          taxableAmount: r.taxableAmount, cgst: r.cgst, sgst: r.sgst, igst: r.igst,
          gstAmount: r.gstAmount, grandTotal: r.grandTotal, notes,
          addOns: { deleteMany: {}, create: (addOns || []).filter((a) => a.label).map((a) => ({ label: a.label, amount: Number(a.amount) || 0 })) },
          reminders: { create: reminders },
        },
      });

      return tx.order.findUnique({ where: { id }, include: orderInclude });
    });
  } catch (e) {
    if (e instanceof BookingConflict) return res.status(409).json({ error: e.message });
    // Never let an unexpected edit error crash the process (async throws in a
    // route become unhandled rejections). Log it and report a clean 500.
    console.error('[order edit] failed:', e);
    return res.status(500).json({ error: e.message || 'Failed to save campaign' });
  }

  // Re-settle by the calendar so an edit that moves dates into the past/future
  // lands in the right status and frees/holds sites immediately.
  try {
    await advanceCampaignLifecycle();
    order = await prisma.order.findUnique({ where: { id }, include: orderInclude });
  } catch (e) { console.error('[lifecycle] post-edit failed:', e.message); }

  logActivity({
    type: 'CAMPAIGN_EDIT', user: req.user, orderId: id, orderNo: order?.orderNo,
    summary: `Campaign edited · ${order?.orderNo || ''}`.trim(),
    detail: `${order?.items?.length || 0} site${(order?.items?.length || 0) !== 1 ? 's' : ''} · ₹${Number(order?.grandTotal || 0).toLocaleString('en-IN')}`,
  });
  res.json(withDerived(order));
});

// Order status transitions with cascade to line + site status.
router.post('/:id/status', requirePermission('campaigns', 'edit'), async (req, res) => {
  const { status } = req.body || {};
  const id = Number(req.params.id);
  const order = await prisma.order.findUnique({ where: { id }, include: { items: true } });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (salesForbidden(req, order)) return res.status(403).json({ error: 'This campaign belongs to another user' });

  // Cancelling a campaign is sensitive: Sales cannot do it directly — it must go
  // through the approval queue for a manager/super-admin to sign off.
  if (status === 'CANCELLED' && req.user.role === 'SALES') {
    return res.status(403).json({ error: 'Sales cannot cancel a campaign directly. File a cancellation request for approval.', needsApproval: true });
  }

  // Sales cannot confirm a booking directly either — file a CONFIRM_ORDER
  // approval; the sites stay held (TENTATIVE) until a Manager/Admin signs off.
  if (status === 'CONFIRMED' && req.user.role === 'SALES') {
    const existing = await prisma.approvalRequest.findFirst({
      where: { status: 'PENDING', action: 'CONFIRM_ORDER', entityType: 'order', entityId: id },
    });
    if (!existing) {
      await prisma.approvalRequest.create({
        data: {
          action: 'CONFIRM_ORDER', entityType: 'order', entityId: id,
          label: `${order.orderNo} · confirm booking`, requestedById: req.user.id,
        },
      });
    }
    return res.status(202).json({ pending: true, message: 'Sent for Manager/Admin approval. The sites stay held until it is approved.' });
  }

  const lineFor = { CONFIRMED: 'CONFIRMED', LIVE: 'LIVE', COMPLETED: 'COMPLETED', CANCELLED: 'CANCELLED' };
  const siteFor = { CONFIRMED: 'BOOKED', LIVE: 'BOOKED', COMPLETED: 'AVAILABLE', CANCELLED: 'AVAILABLE' };

  await prisma.$transaction(async (tx) => {
    await tx.order.update({ where: { id }, data: { status } });
    if (lineFor[status]) {
      for (const line of order.items) {
        // A stopped line is finished — never drag it back into the order's status
        if (line.status === 'STOPPED') continue;
        // Leave waitlisted lines alone unless we're cancelling/completing the order
        if (line.status === 'WAITLIST' && !['CANCELLED', 'COMPLETED'].includes(status)) continue;
        await tx.booking.update({ where: { id: line.id }, data: { status: lineFor[status] } });
        // Completing/cancelling frees the tile only if no other live booking
        // still holds it (a site can carry back-to-back or overlapping campaigns);
        // confirming/going live marks it booked.
        if (siteFor[status] === 'AVAILABLE') await releaseSite(tx, line.siteId, line.id);
        else if (siteFor[status] && line.type !== 'LOOSE') await tx.site.update({ where: { id: line.siteId }, data: { status: siteFor[status] } });
      }
    }
  });

  const full = await prisma.order.findUnique({ where: { id }, include: orderInclude });
  if (status !== order.status) {
    logActivity({
      type: status === 'CANCELLED' ? 'CANCEL' : 'CAMPAIGN_EDIT', user: req.user, orderId: id, orderNo: order.orderNo,
      summary: status === 'CANCELLED' ? `Campaign cancelled · ${order.orderNo}` : `Status → ${status} · ${order.orderNo}`,
    });
  }
  res.json(withDerived(full));
});

// Record a payment received against the order (credits the client ledger).
// `amount` is the gross settled against the order. Where the client deducts TDS
// at source they remit it to the government on our behalf, so the order is
// still credited the full gross; `netReceived` is what reached the bank.
router.post('/:id/payments', requirePermission('payments', 'add'), async (req, res) => {
  const id = Number(req.params.id);
  const { amount, mode = 'CASH', reference, notes, tdsApplicable = false, tdsPct = 0, tdsMode, tdsAmount: tdsAmountBody, receivedAt } = req.body || {};
  const order = await prisma.order.findUnique({ where: { id } });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (salesForbidden(req, order)) return res.status(403).json({ error: 'This campaign belongs to another user' });

  // Money must not be collected against a proposal: the credit would land on the
  // client's ledger with no matching debit and skew their balance. Confirm the
  // quotation first.
  if (!RECEIVABLE.includes(order.status)) {
    return res.status(400).json({
      error: order.status === 'QUOTATION'
        ? `${order.orderNo} is still a quotation — confirm it before recording a payment.`
        : `${order.orderNo} is ${order.status.toLowerCase()}; payments cannot be recorded against it.`,
    });
  }

  const gross = Number(amount);
  if (!gross || gross <= 0) return res.status(400).json({ error: 'Amount must be greater than zero' });

  const pct = tdsApplicable ? Number(tdsPct) || 0 : 0;
  if (pct < 0 || pct > 100) return res.status(400).json({ error: 'TDS rate must be between 0 and 100' });
  // Fixed-amount TDS: an explicit rupee value entered by the user overrides the
  // percentage calc (capped at the gross). Otherwise TDS is computed on the
  // pre-GST value for a GST order (client deducts on the taxable, not the gross).
  let tdsAmount, netReceived;
  if (tdsApplicable && (tdsMode === 'FIXED' || tdsAmountBody != null)) {
    tdsAmount = Math.min(gross, Math.max(0, Math.round(Number(tdsAmountBody) || 0)));
    netReceived = gross - tdsAmount;
  } else {
    ({ tdsAmount, netReceived } = computeTds(gross, pct, order.taxCategory === 'GST', order.gstRate));
  }

  // Payment date defaults to now but can be back-dated (a payment logged a few
  // days late, or received on a holiday). Guard against an unparseable/future-junk
  // value by falling back to now.
  let when;
  if (receivedAt) {
    const d = new Date(receivedAt);
    if (!Number.isNaN(d.getTime())) when = d;
  }

  await prisma.$transaction(async (tx) => {
    const payment = await tx.payment.create({
      data: {
        orderId: id, clientId: order.clientId, companyId: order.companyId, amount: gross, mode,
        tdsApplicable: !!tdsApplicable && tdsAmount > 0, tdsPct: pct, tdsAmount, netReceived,
        reference, notes, recordedById: req.user.id,
        ...(when ? { receivedAt: when } : {}),
      },
    });
    const tdsNote = tdsAmount ? ` · TDS ${pct}% ₹${tdsAmount.toLocaleString('en-IN')} deducted` : '';
    await tx.ledgerEntry.create({
      data: {
        clientId: order.clientId, companyId: order.companyId, type: 'CREDIT', amount: gross,
        paymentId: payment.id,
        narration: `Payment received · ${order.orderNo}${reference ? ' · ' + reference : ''}${tdsNote}`,
      },
    });
  });

  const full = await prisma.order.findUnique({ where: { id }, include: orderInclude });
  logActivity({
    type: 'PAYMENT', user: req.user, orderId: id, orderNo: order.orderNo,
    summary: `Payment received · ${order.orderNo}`,
    detail: `₹${gross.toLocaleString('en-IN')} via ${mode}${tdsAmount ? ` · TDS ₹${tdsAmount.toLocaleString('en-IN')}` : ''}`,
  });
  res.status(201).json(withDerived(full));
});

// Add an extra charge to an existing order — e.g. a mid-campaign re-print or an
// extra mount when the client sends a new design. Stored as an OrderAddOn line,
// folded into addOnTotal, then the order is re-priced so tax + grand total stay
// in step (and any receivable balance grows accordingly).
// Edit a recorded payment directly — reviewers only (Manager / Super-Admin).
// Everyone else routes an edit through the approval queue (EDIT_PAYMENT).
router.patch('/:id/payments/:pid', requirePermission('payments', 'edit'), async (req, res) => {
  const orderId = Number(req.params.id);
  const pid = Number(req.params.pid);
  if (!Number.isInteger(orderId) || !Number.isInteger(pid)) return res.status(400).json({ error: 'Invalid id' });
  const pay = await prisma.payment.findUnique({ where: { id: pid } });
  if (!pay || pay.orderId !== orderId) return res.status(404).json({ error: 'Payment not found on this order' });
  try {
    await applyPaymentEdit(pid, req.body || {});
  } catch (e) {
    return res.status(400).json({ error: e.message || 'Could not edit the payment' });
  }
  const full = await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
  logActivity({
    type: 'PAYMENT_EDIT', user: req.user, orderId, orderNo: full?.orderNo,
    summary: `Payment edited · ${full?.orderNo || ''}`.trim(),
    detail: `₹${Number(pay.amount).toLocaleString('en-IN')} → ₹${Number(req.body?.amount || 0).toLocaleString('en-IN')}`,
  });
  res.json(withDerived(full));
});

router.post('/:id/addons', requirePermission('campaigns', 'edit'), async (req, res) => {
  const id = Number(req.params.id);
  const { label, amount, kind } = req.body || {};
  const amt = Math.round(Number(amount) || 0);
  const text = String(label || '').trim();
  if (!text || amt <= 0) return res.status(400).json({ error: 'Add-on needs a label and a positive amount' });

  const order = await prisma.order.findUnique({ where: { id } });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (salesForbidden(req, order)) return res.status(403).json({ error: 'This campaign belongs to another user' });
  if (order.status === 'CANCELLED') return res.status(400).json({ error: 'Cannot add charges to a cancelled order' });

  // Tag the line with its kind so print vs mount is legible on the invoice.
  const prefix = kind === 'PRINT' ? 'Print: ' : kind === 'MOUNT' ? 'Mount: ' : '';
  await prisma.$transaction(async (tx) => {
    await tx.orderAddOn.create({ data: { orderId: id, label: `${prefix}${text}`, amount: amt } });
    await tx.order.update({ where: { id }, data: { addOnTotal: (order.addOnTotal || 0) + amt } });
    await repriceOrder(tx, id);
  });

  const full = await prisma.order.findUnique({ where: { id }, include: orderInclude });
  logActivity({
    type: 'ADDON', user: req.user, orderId: id, orderNo: order.orderNo,
    summary: `Charge added · ${order.orderNo}`,
    detail: `${prefix}${text} · ₹${amt.toLocaleString('en-IN')}`,
  });
  res.status(201).json(withDerived(full));
});

// Switch an order's tax treatment after the fact — e.g. a campaign started
// under GST that the client later asks to settle in cash (Non-GST) at billing
// time. Re-prices so CGST/SGST/IGST and the grand total update.
router.patch('/:id/tax', requirePermission('campaigns', 'edit'), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid order id' });
  const { taxCategory } = req.body || {};
  if (!['GST', 'NON_GST'].includes(taxCategory)) return res.status(400).json({ error: 'taxCategory must be GST or NON_GST' });

  const order = await prisma.order.findUnique({ where: { id }, include: { company: true, invoices: { select: { id: true } } } });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  // An issued invoice is a hard record — changing the tax now would desync the
  // campaign from the bill and the client ledger. Void the invoice first.
  if (order.invoices.length)
    return res.status(400).json({ error: `${order.orderNo} has been invoiced — void the invoice before changing its tax treatment.` });

  try {
    if (taxCategory === 'NON_GST') {
      // Settle in cash: strips GST and moves the campaign (and its money) to the
      // Non-GST business.
      await settleInCash(id);
    } else {
      // Re-apply GST in place. A GST-hidden entity has no registration to bill under.
      if (order.company?.gstHidden)
        return res.status(400).json({ error: `${order.company.name} does not bill GST — move the campaign to a GST business first.` });
      await prisma.$transaction(async (tx) => {
        await tx.order.update({ where: { id }, data: { taxCategory: 'GST' } });
        await repriceOrder(tx, id);
      });
    }
  } catch (e) {
    return res.status(400).json({ error: e.message || 'Could not change the tax treatment' });
  }

  const full = await prisma.order.findUnique({ where: { id }, include: orderInclude });
  res.json(withDerived(full));
});

// Permanently delete an order — for a campaign that was committed then ditched
// before anything was collected or billed. Money and invoices are hard records,
// so refuse if either exists (cancel instead); otherwise cascade removes the
// bookings/add-ons/reminders and the freed sites are released.
router.delete('/:id', requirePermission('campaigns', 'delete'), async (req, res) => {
  const id = Number(req.params.id);
  const order = await prisma.order.findUnique({
    where: { id },
    include: { items: { select: { siteId: true } }, payments: { select: { id: true } }, invoices: { select: { id: true } } },
  });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.payments.length)
    return res.status(400).json({ error: `${order.orderNo} has recorded payments — cancel it instead, or reverse the payments first.` });
  if (order.invoices.length)
    return res.status(400).json({ error: `${order.orderNo} has been invoiced — void the invoice before deleting.` });

  const siteIds = [...new Set(order.items.map((i) => i.siteId))];
  await prisma.$transaction(async (tx) => {
    await tx.order.delete({ where: { id } }); // cascades bookings, add-ons, reminders
    for (const siteId of siteIds) await releaseSite(tx, siteId);
  });
  res.json({ ok: true });
});

// ── Line-item operations ────────────────────────────────────────────────────

// Edit a line's display notes (they print on the quotation + invoice).
router.patch('/:id/items/:lineId', requirePermission('campaigns', 'edit'), async (req, res) => {
  const { displayNotes } = req.body || {};
  const line = await prisma.booking.findUnique({ where: { id: Number(req.params.lineId) } });
  if (!line || line.orderId !== Number(req.params.id)) return res.status(404).json({ error: 'Line not found on this order' });

  await prisma.booking.update({
    where: { id: line.id },
    data: { displayNotes: displayNotes === '' ? null : displayNotes },
  });
  const full = await prisma.order.findUnique({ where: { id: line.orderId }, include: orderInclude });
  res.json(withDerived(full));
});

// Shift a live line onto a different site, keeping the same dates and price.
router.post('/:id/items/:lineId/shift', requirePermission('campaigns', 'edit'), async (req, res) => {
  const { toSiteId, reason } = req.body || {};
  const orderId = Number(req.params.id);
  const line = await prisma.booking.findUnique({ where: { id: Number(req.params.lineId) } });
  if (!line || line.orderId !== orderId) return res.status(404).json({ error: 'Line not found on this order' });
  if (['COMPLETED', 'CANCELLED', 'STOPPED'].includes(line.status))
    return res.status(422).json({ error: `A ${line.status.toLowerCase()} line cannot be shifted` });

  const target = Number(toSiteId);
  if (!target) return res.status(400).json({ error: 'Target site is required' });
  if (target === line.siteId) return res.status(400).json({ error: 'The line is already on that site' });

  const site = await prisma.site.findUnique({ where: { id: target } });
  if (!site) return res.status(404).json({ error: 'Target site not found' });

  // Moving a waitlisted line onto a free site is how a waitlist gets resolved,
  // so promote it rather than leaving the site BOOKED under a WAITLIST line.
  const status = line.status === 'WAITLIST' ? 'CONFIRMED' : line.status;

  try {
    await prisma.$transaction(async (tx) => {
      // Lock the target site and re-check the clash inside the transaction, so a
      // concurrent booking on that site can't land between check and move.
      await lockSites(tx, [target]);
      const conflict = await findConflict(tx, target, line.startDate, line.endDate, { excludeBookingId: line.id });
      if (conflict)
        throw new BookingConflict(`${site.code} is already booked for these dates by ${conflict.order.client.name}`);

      const fromSiteId = line.siteId;
      await tx.booking.update({ where: { id: line.id }, data: { siteId: target, status } });
      await tx.siteShift.create({
        data: { bookingId: line.id, fromSiteId, toSiteId: target, reason: reason || null, byId: req.user.id },
      });
      await releaseSite(tx, fromSiteId, line.id);
      // Loose lines are rotational and never occupy the inventory tile.
      if (line.type !== 'LOOSE') {
        await tx.site.update({
          where: { id: target },
          data: { status: status === 'TENTATIVE' ? 'TENTATIVE' : 'BOOKED' },
        });
      }
    });
  } catch (e) {
    if (e instanceof BookingConflict) return res.status(409).json({ error: e.message });
    throw e;
  }

  const full = await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
  logActivity({
    type: 'SITE_SHIFT', user: req.user, orderId, orderNo: full?.orderNo,
    summary: `Site shifted · ${full?.orderNo || ''}`.trim(),
    detail: `→ ${site.code}${reason ? ` · ${reason}` : ''}`,
  });
  res.json(withDerived(full));
});

// Stop a display immediately: bill only the days it actually ran, free the site.
router.post('/:id/items/:lineId/stop', requirePermission('campaigns', 'edit'), async (req, res) => {
  const { reason } = req.body || {};
  const orderId = Number(req.params.id);
  const line = await prisma.booking.findUnique({ where: { id: Number(req.params.lineId) }, include: { site: true } });
  if (!line || line.orderId !== orderId) return res.status(404).json({ error: 'Line not found on this order' });
  if (['COMPLETED', 'CANCELLED', 'STOPPED'].includes(line.status))
    return res.status(422).json({ error: `This line is already ${line.status.toLowerCase()}` });

  // End today, but never before it started — a same-day stop still bills 1 day.
  const today = dayjs().startOf('day');
  const start = dayjs(line.startDate).startOf('day');
  const endDate = today.isBefore(start) ? start : today;
  // Bill what actually ran at the line's own basis: loose lines at their day
  // rate; regular lines at their own monthly rent (÷30 per day), never the
  // site's separate loose day rate.
  const priced = line.type === 'LOOSE'
    ? computeLine({ monthlyRate: line.site.monthlyRate, startDate: line.startDate, endDate: endDate.toDate(), dayRateOverride: line.dayRate, billPerDay: true, rentalFree: line.rentalFree })
    : computeLine({
        monthlyRate: line.days ? (line.subtotal * 30) / line.days : line.site.monthlyRate,
        startDate: line.startDate, endDate: endDate.toDate(), billPerDay: false, rentalFree: line.rentalFree,
      });

  await prisma.$transaction(async (tx) => {
    await tx.booking.update({
      where: { id: line.id },
      data: {
        status: 'STOPPED', stoppedAt: new Date(), stopReason: reason || null,
        endDate: endDate.toDate(), days: priced.days, subtotal: priced.subtotal,
      },
    });
    await releaseSite(tx, line.siteId, line.id);
    await repriceOrder(tx, orderId);
  });

  const full = await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
  res.json(withDerived(full));
});

// Waitlisted loose lines → normal loose bookings (charged), with approval.
// Preview: which lines, and the campaign total before → after.
router.get('/:id/waitlist-override', requirePermission('campaigns', 'view'), async (req, res) => {
  try {
    const ids = String(req.query.lineIds || '').split(',').filter(Boolean);
    const p = await previewWaitlistOverride(Number(req.params.id), ids);
    res.json({
      lines: p.lines.map((l) => ({ id: l.id, bookingNo: l.bookingNo, site: l.site.code, location: l.site.location, startDate: l.startDate, endDate: l.endDate, subtotal: l.subtotal })),
      before: p.before, after: p.after,
    });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// Manager / Super Admin override directly; anyone else files an
// OVERRIDE_WAITLIST approval that a Manager/Admin signs off.
router.post('/:id/waitlist-override', requirePermission('campaigns', 'edit'), async (req, res) => {
  const id = Number(req.params.id);
  const { lineIds = [], reason } = req.body || {};
  try {
    const p = await previewWaitlistOverride(id, lineIds);
    if (req.user.role === 'MANAGER' || req.user.role === 'SUPER_ADMIN') {
      const r = await applyWaitlistOverride({ orderId: id, lineIds, reason, user: req.user });
      return res.json({ done: true, lines: r.lines, grandTotal: r.order.grandTotal });
    }
    const existing = await prisma.approvalRequest.findFirst({ where: { status: 'PENDING', action: 'OVERRIDE_WAITLIST', entityType: 'order', entityId: id } });
    if (existing) return res.status(409).json({ error: 'An override request for this campaign is already awaiting approval.' });
    await prisma.approvalRequest.create({
      data: {
        action: 'OVERRIDE_WAITLIST', entityType: 'order', entityId: id,
        label: `${p.order.orderNo} · override ${p.lines.length} waitlisted site${p.lines.length > 1 ? 's' : ''} (${p.lines.map((l) => l.site.code).join(', ')})`,
        reason: reason || null,
        payload: { lineIds: p.lines.map((l) => l.id), totalBefore: p.before.grandTotal, totalAfter: p.after.grandTotal },
        requestedById: req.user.id,
      },
    });
    res.status(202).json({ pending: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message || 'Could not override the waitlist' }); }
});

// The campaign's billing plan: its suggested bill periods (one for a one-time
// campaign, one per month/quarter on a cycle), which are invoiced, and a
// preview of each open period's bill.
router.get('/:id/billing-plan', requirePermission('invoices', 'view'), async (req, res) => {
  const order = await prisma.order.findUnique({ where: { id: Number(req.params.id) }, include: planInclude });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  // ?start=&end= also previews (and validates) a custom-dates bill.
  const plan = billingPlan(order, req.query.start && req.query.end ? { start: req.query.start, end: req.query.end } : undefined);
  // Bank accounts the bill can show, and the default (last used for this client).
  const def = await defaultBankFor(order);
  res.json({ ...plan, bankAccounts: bankAccountsOf(order.company), defaultBankId: def?.id ?? null });
});

// Quotation letter as an editable Word file on the Saangari letterhead — the
// same format the sales team sends today (see utils/quotationDocx.js).
router.get('/:id/quotation.docx', requireRole('SALES', 'MANAGER', 'FINANCE'), async (req, res) => {
  const order = await prisma.order.findUnique({ where: { id: Number(req.params.id) }, include: orderInclude });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (salesForbidden(req, order)) return res.status(404).json({ error: 'Order not found' });
  const mediaLabels = Object.fromEntries((await prisma.mediaType.findMany()).map((m) => [m.code, m.label]));
  const { buffer } = await buildQuotationDocx(order, { mediaLabels });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  res.setHeader('Content-Disposition', `attachment; filename="Quotation-${order.orderNo}.docx"`);
  res.end(buffer);
});

// Quotation PDF for the client — the Word letter converted to PDF so both
// downloads look the same. Falls back to the older drawn layout if LibreOffice
// isn't available on this machine.
router.get('/:id/quotation.pdf', requireRole('SALES', 'MANAGER', 'FINANCE'), async (req, res) => {
  const order = await prisma.order.findUnique({ where: { id: Number(req.params.id) }, include: orderInclude });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (salesForbidden(req, order)) return res.status(404).json({ error: 'Order not found' });
  try {
    const mediaLabels = Object.fromEntries((await prisma.mediaType.findMany()).map((m) => [m.code, m.label]));
    const { buffer } = await buildQuotationDocx(order, { mediaLabels });
    const pdf = await docxToPdf(buffer);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Quotation-${order.orderNo}.pdf"`);
    return res.end(pdf);
  } catch (e) {
    console.error('[quotation pdf] falling back to drawn layout:', e.message);
  }

  const doc = new PDFDocument({ margin: 45, size: 'A4' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="Quotation-${order.orderNo}.pdf"`);
  doc.pipe(res);

  const companyName = order.company?.legalName || order.company?.name || 'SAANGRI ADVERTISING';
  const logoPath = require('path').join(__dirname, '../assets/logo.png');
  try {
    doc.image(logoPath, 45, 45, { height: 35 });
    doc.fontSize(9).fillColor('#555').text('Outdoor Media — Bikaner, Rajasthan', 45, 85);
  } catch (e) {
    doc.fontSize(20).fillColor('#ef4444').text(companyName.toUpperCase(), 45, 45);
    doc.fontSize(9).fillColor('#555').text('Outdoor Media — Bikaner, Rajasthan');
  }
  if (order.company?.gstin) doc.fontSize(8).fillColor('#555').text(`GSTIN: ${order.company.gstin}`, 45, doc.y);
  doc.fontSize(16).fillColor('#000').text('QUOTATION', 0, 48, { align: 'right' });
  doc.fontSize(10).fillColor('#333')
    .text(`Quote No: ${order.orderNo}`, { align: 'right' })
    .text(`Date: ${new Date(order.bookingDate).toLocaleDateString('en-IN')}`, { align: 'right' });

  doc.moveDown(1.5);
  doc.fontSize(11).fillColor('#000').text('To:', 45);
  doc.fontSize(10).fillColor('#333').text(order.client.name);
  if (order.client.company) doc.text(order.client.company);
  doc.text(`Phone: ${order.client.phone}`);
  if (order.client.gstNumber) doc.text(`GSTIN: ${order.client.gstNumber}`);
  if (order.category) { doc.moveDown(0.5); doc.fillColor('#000').text('Category: ', { continued: true }).fillColor('#333').text(order.category.name); }
  if (order.description) { doc.moveDown(0.5); doc.fillColor('#000').text('Description: ', { continued: true }).fillColor('#333').text(order.description); }

  doc.moveDown();
  // Line-item table
  const x = { code: 45, loc: 110, period: 300, days: 420, amt: 470 };
  let y = doc.y + 4;
  doc.fontSize(9).fillColor('#fff');
  doc.rect(45, y - 2, 505, 18).fill('#ef4444');
  doc.fillColor('#fff')
    .text('Site', x.code, y).text('Location', x.loc, y).text('Period', x.period, y)
    .text('Days', x.days, y).text('Amount', x.amt, y, { width: 80, align: 'right' });
  y += 20;
  doc.fillColor('#333').font('Helvetica');
  for (const it of order.items) {
    const period = `${new Date(it.startDate).toLocaleDateString('en-IN')}–${new Date(it.endDate).toLocaleDateString('en-IN')}`;
    doc.font('Helvetica').fillColor('#333').fontSize(8)
      .text(it.site.code, x.code, y, { width: 60 })
      .text(it.site.location, x.loc, y, { width: 185 })
      .text(period, x.period, y, { width: 115 })
      .text(String(it.days), x.days, y, { width: 40 })
      .text(INR(it.subtotal), x.amt, y, { width: 80, align: 'right' });
    y += Math.max(16, doc.heightOfString(it.site.location, { width: 185, fontSize: 8 }));
    y = writeLineNotes(doc, it, x.loc, y);
    if (y > 720) { doc.addPage(); y = 60; }
  }

  // Totals
  y += 8;
  const totalRow = (k, v, bold) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 9).fillColor('#000')
      .text(k, 330, y, { width: 140, align: 'right' })
      .text(INR(v), x.amt, y, { width: 80, align: 'right' });
    y += bold ? 20 : 15;
  };
  totalRow('Rental Subtotal', order.rentalSubtotal);
  if (order.printingTotal) totalRow(`Printing (${order.noOfPrints} @ ${INR(order.printRate)})`, order.printingTotal);
  if (order.mountingCost) totalRow('Mounting', order.mountingCost);
  if (order.addOnTotal) totalRow('Add-ons', order.addOnTotal);
  if (order.discountAmount) totalRow(`Discount (${order.discountPct}%)`, -order.discountAmount);
  totalRow('Taxable Value', order.taxableAmount);
  const gstPct = order.gstRate || 18;
  if (order.interState && order.igst) totalRow(`IGST ${gstPct}%`, order.igst);
  if (!order.interState && order.gstAmount) { totalRow(`CGST ${gstPct / 2}%`, order.cgst); totalRow(`SGST ${gstPct / 2}%`, order.sgst); }
  totalRow('Grand Total', order.grandTotal, true);

  if (order.company?.termsAndConditions) {
    // PDFKit automatically wraps and page-breaks long text
    doc.moveDown(3);
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#000').text('Terms & Conditions:');
    doc.moveDown(0.5);
    doc.font('Helvetica').fontSize(9).fillColor('#333').text(order.company.termsAndConditions, {
      align: 'left',
      width: 505
    });
  }

  doc.font('Helvetica').fontSize(8).fillColor('#888').text('This quotation is valid for 15 days. Prices exclusive of printing/mounting unless stated.', 45, 780, { align: 'center', width: 505 });
  doc.end();
});

// Formal proposal letter (matches the printed Saangari letterhead the sales team
// hands to clients): red header, intro letter, a rate table, T&C, signature.
// The letterhead identity is fixed company stationery, kept here as constants.
const LETTER = {
  brand: '#9E2015',
  signatory: 'Anant Pareek',
  signatoryTitle: 'Business Head',
  legalName: 'Saangari Ads Private Limited',
  headOffice: '27/A Waterloo ST, Kolkata, West Bengal 70069',
  branchOffice: 'Opposite Kothari Palace, Near RaniBazar Flyover, RaniBazar, Bikaner',
  contact: 'saangariads@gmail.com, +91 988-988-1751, 988-988-2751',
};

router.get('/:id/proposal.pdf', requireRole('SALES', 'MANAGER', 'FINANCE'), async (req, res) => {
  const order = await prisma.order.findUnique({ where: { id: Number(req.params.id) }, include: orderInclude });
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (salesForbidden(req, order)) return res.status(404).json({ error: 'Order not found' });

  const path = require('path');
  const doc = new PDFDocument({ margin: 0, size: 'A4' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="Proposal-${order.orderNo}.pdf"`);
  doc.pipe(res);

  const W = doc.page.width;   // 595
  const M = 40;               // body margin
  const bodyW = W - M * 2;

  // ── Header banner with logo ──
  const bannerH = 92;
  doc.rect(0, 0, W, bannerH).fill(LETTER.brand);
  const logoPath = path.join(__dirname, '../assets/logo.png');
  try { doc.image(logoPath, (W - 150) / 2, 8, { width: 150 }); }
  catch (e) {
    doc.fillColor('#fff').font('Helvetica-Bold').fontSize(30).text('SAANGARI', 0, 24, { align: 'center', width: W });
    doc.font('Helvetica').fontSize(9).text('ADS PRIVATE LIMITED · Transforming Brands With Creativity', 0, 60, { align: 'center', width: W });
  }

  let y = bannerH + 18;
  // Ref no + date
  const prNo = `BKN/2026/PR/${String(order.orderNo).replace(/\D/g, '') || order.id}`;
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#000')
    .text(`S No. ${prNo}`, M, y, { width: bodyW / 2, align: 'left' });
  doc.text(`Date:- ${new Date(order.bookingDate).toLocaleDateString('en-GB').replace(/\//g, '-')}`, M + bodyW / 2, y, { width: bodyW / 2, align: 'right' });
  y += 26;

  // Addressee
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#000').text(order.client.name, M, y);
  y = doc.y;
  if (order.client.company) { doc.text(order.client.company, M, y); y = doc.y; }
  y += 12;

  // Letter body
  doc.font('Helvetica-Bold').fontSize(10).text('Dear Sir,', M, y);
  y = doc.y + 6;
  doc.font('Helvetica').fontSize(10).fillColor('#222');
  const para = (t) => { doc.text(t, M, y, { width: bodyW, align: 'justify', indent: 18, lineGap: 2 }); y = doc.y + 8; };
  para(`We hope this letter finds you well. On behalf of ${LETTER.legalName}, we are excited to introduce ourselves as a fresh and dynamic player in the outdoor advertising industry.`);
  para(`As a professional and innovative company, we specialize in providing top-notch advertisement sites/unipoles that can elevate your brand's visibility and reach. Our team of creative experts is dedicated to transforming your brand with innovative ideas, cutting-edge designs, and strategic placements.`);
  para(`We understand the importance of effective advertising in today's competitive market. We would be delighted to provide you with a personalized quotation for our advertisement sites/unipoles. Please find the comprehensive quote outlining our services and pricing.`);

  // ── Rate table (one row per site, styled like the reference) ──
  y += 2;
  const col = { no: M, loc: M + 34, period: M + 320, amt: M + 410 };
  const rowH = 18;
  doc.rect(M, y, bodyW, rowH).fill(LETTER.brand);
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(9)
    .text('#', col.no + 4, y + 5, { width: 26 })
    .text('Location', col.loc + 4, y + 5, { width: 280 })
    .text('Period', col.period + 4, y + 5, { width: 84 })
    .text('Amount', col.amt + 4, y + 5, { width: bodyW - (col.amt - M) - 8, align: 'right' });
  y += rowH;

  doc.font('Helvetica').fontSize(9);
  order.items.forEach((it, i) => {
    const loc = `${it.site.code} — ${it.site.location}`;
    const h = Math.max(rowH, doc.heightOfString(loc, { width: 280 }) + 8);
    if (i % 2 === 1) { doc.rect(M, y, bodyW, h).fill('#f7dede'); }
    else { doc.rect(M, y, bodyW, h).fill('#fbeded'); }
    doc.fillColor('#000')
      .text(String(i + 1), col.no + 4, y + 4, { width: 26 })
      .text(loc, col.loc + 4, y + 4, { width: 280 })
      .text(`${it.days} days`, col.period + 4, y + 4, { width: 84 })
      .text(INR(it.subtotal), col.amt + 4, y + 4, { width: bodyW - (col.amt - M) - 8, align: 'right' });
    y += h;
  });
  // Grand total row
  doc.rect(M, y, bodyW, rowH).fill('#efc9c9');
  doc.font('Helvetica-Bold').fillColor('#000')
    .text('Grand Total', col.loc + 4, y + 5, { width: 280 })
    .text(INR(order.grandTotal), col.amt + 4, y + 5, { width: bodyW - (col.amt - M) - 8, align: 'right' });
  y += rowH + 3;
  doc.font('Helvetica-Oblique').fontSize(8).fillColor('#333')
    .text(order.taxCategory === 'GST' ? `*GST Applicable ${order.gstRate || 18}%` : '*GST not applicable', M, y, { width: bodyW, align: 'right' });
  y += 16;

  // ── Terms & Conditions ──
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#000').text('Terms and Conditions:', M, y);
  y = doc.y + 4;
  const terms = [
    'Rates are excluding Print. Printing & Mounting Charges are billed per unipole.',
    'Design changes will be subject to additional costs, which will be borne by your company.',
    `Payment terms: - ${order.paymentTerms === 'POSTPAID' ? 'Postpaid.' : 'Advance.'}`,
  ];
  doc.font('Helvetica').fontSize(9.5).fillColor('#222');
  for (const t of terms) {
    doc.text('•', M + 6, y);
    doc.text(t, M + 20, y, { width: bodyW - 26 });
    y = doc.y + 3;
  }
  y += 6;

  doc.fontSize(10).fillColor('#222');
  para(`If you require any further information or would like to discuss how ${LETTER.legalName} can help amplify your brand's presence, please do not hesitate to contact us.`);
  para(`Thank you for considering ${LETTER.legalName} as your advertising partner. We look forward to the opportunity to work with you and help your brand shine.`);

  // ── Signature ──
  y += 6;
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#000').text('Best regards,', M, y, { width: bodyW, align: 'right' });
  y = doc.y + 26;
  doc.text(LETTER.signatory, M, y, { width: bodyW, align: 'right' });
  doc.font('Helvetica').fontSize(9).text(LETTER.signatoryTitle, M, doc.y, { width: bodyW, align: 'right' });
  doc.text(LETTER.legalName, M, doc.y, { width: bodyW, align: 'right' });

  // ── Footer banner ──
  const footY = doc.page.height - 46;
  doc.rect(0, footY, W, 46).fill(LETTER.brand);
  doc.font('Helvetica-Bold').fontSize(7).fillColor('#fff')
    .text('Head Office: ', M, footY + 8, { continued: true }).font('Helvetica').text(LETTER.headOffice, { continued: true })
    .font('Helvetica-Bold').text('   Branch Office: ', { continued: true }).font('Helvetica').text(LETTER.branchOffice);
  doc.font('Helvetica-Bold').text('Contact: ', M, doc.y + 2, { continued: true, width: bodyW }).font('Helvetica').text(LETTER.contact);

  doc.end();
});

module.exports = router;
