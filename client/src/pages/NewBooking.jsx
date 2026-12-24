import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import dayjs from 'dayjs';
import { Save, CheckCircle, Plus, Check, X } from 'lucide-react';
import api from '../api';
import { autoPartnerCost, PartnerCostField } from '../components/PartnerCost';
import { useCompany } from '../CompanyContext';
import { Money, Badge } from '../components/ui';

const emptyClient = { name: '', phone: '', email: '', company: '', taxCategory: 'NON_GST', gstNumber: '', state: 'Rajasthan', address: '', categoryId: '' };

// Duration presets. Value encodes the tenure; the label is what the user picks.
export const DURATIONS = [
  ['7D', '1 Week'], ['15D', '15 Days'],
  ['1M', '1 Month'], ['2M', '2 Months'], ['3M', '3 Months'],
  ['6M', '6 Months'], ['9M', '9 Months'], ['12M', '12 Months'],
];

// Loose media is a short display (1–2 days up to under a month) and is billed by
// the day — it never runs in month-long tenures, so its duration picker offers
// only day counts (1 to 29).
export const LOOSE_MAX_DAYS = 29;
export const LOOSE_DURATIONS = Array.from({ length: LOOSE_MAX_DAYS }, (_, i) => [`${i + 1}D`, `${i + 1} Day${i ? 's' : ''}`]);

// End date for a preset, using the inclusive last-active-day convention: a month
// tenure from the 23rd runs to the 22nd of the target month (start + N months − 1
// day); a day tenure of N days ends on start + N − 1.
export function presetEnd(startDate, val) {
  const start = dayjs(startDate);
  if (val.endsWith('M')) return start.add(Number(val.replace('M', '')), 'month').subtract(1, 'day').format('YYYY-MM-DD');
  return start.add(Number(val.replace('D', '')) - 1, 'day').format('YYYY-MM-DD');
}

// Statuses that actually hold a site's calendar (WAITLIST does not).
const HOLDING = ['TENTATIVE', 'CONFIRMED', 'LIVE'];

// Is a site free for the requested [start, end]? Uses the booking calendar, not
// the date-blind `status` flag — so a site whose live campaign ends before the
// range (or whose only booking is a later one) is correctly offered. Inclusive
// overlap: existing.start <= new.end AND existing.end >= new.start.
export function siteFreeForRange(site, start, end) {
  if (!start || !end) return site.status === 'AVAILABLE';
  const s = new Date(start);
  const e = new Date(end);
  return !(site.bookings || []).some(
    (b) => HOLDING.includes(b.status) && new Date(b.startDate) <= e && new Date(b.endDate) >= s,
  );
}

// Billed days for an inclusive [start, end] span — mirrors the server's
// computeLine (flat 30-day months). Returns 0 for an invalid span.
export function billedDays(startDate, endDate) {
  const start = dayjs(startDate).startOf('day');
  const end = dayjs(endDate).startOf('day');
  if (!startDate || !endDate || end.isBefore(start)) return 0;
  const takeDown = end.add(1, 'day');
  const months = takeDown.diff(start, 'month');
  const remainingDays = takeDown.diff(start.add(months, 'month'), 'day');
  return Math.max(1, months * 30 + remainingDays);
}

export default function NewBooking() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { activeCompany } = useCompany();
  const quotationMode = params.get('mode') === 'quotation';
  const [sites, setSites] = useState([]);
  const [clients, setClients] = useState([]);
  const [partners, setPartners] = useState([]);
  const [categories, setCategories] = useState([]);
  const [quote, setQuote] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [newClient, setNewClient] = useState(false);
  // Full record (orders + ledger) for the selected client, shown as history.
  const [clientInfo, setClientInfo] = useState(null);
  // Two-step submit: the buttons open a read-only review holding the target
  // status ('CONFIRMED' | 'QUOTATION'); its Confirm runs the actual submit().
  const [review, setReview] = useState(null);

  const defStart = dayjs().format('YYYY-MM-DD');
  const defEnd = dayjs().add(29, 'day').format('YYYY-MM-DD'); // 30-day mounting cycle

  const [form, setForm] = useState({
    bookingType: 'REGULAR',
    clientId: '',
    categoryId: '',
    bookingDate: dayjs().format('YYYY-MM-DD'),
    description: '',
    defaultStart: defStart,
    defaultEnd: defEnd,
    printingPartnerId: '',
    printMaterial: '',
    noOfPrints: 0,
    printRate: 0,
    printCost: 0,
    printRemarks: '',
    mountingCost: 0,
    // 'PRINT' = no. of prints × rate + mounting per print; 'SITE' = an own
    // printing + mounting charge on every site line; 'TYPE' = one printing +
    // mounting rate per media type (Unipole / Gantry …) applied to its sites.
    chargeMode: 'SITE',
    typeRates: {}, // { UNIPOLE: { print, mount } } — 'TYPE' mode, blank = Inventory default
    mountings: 1,  // 'TYPE' mode: how many times each site is mounted (0 = no mounting)
    monitoring: true,
    monitorStart: true,
    monitorMid: true,
    monitorEnd: true,
    taxCategory: 'NON_GST',
    gstRate: '18',
    interState: false,
    placeOfSupply: 'Rajasthan',
    paymentTerms: 'ADVANCE',
    billingCycle: '',
    nextBillingDate: '',
    discountMode: 'PCT',
    discountPct: 0,
    discountFlat: 0,
    discountRemarks: '',
    notes: '',
  });
  const [lines, setLines] = useState([]); // { siteId, startDate, endDate, dayRateOverride, displayNotes }
  const [addOns, setAddOns] = useState([]); // { label, amount }
  const [clientForm, setClientForm] = useState(emptyClient);

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  // #9 — the default start/end should auto-map onto every site line, not just
  // the ones added afterwards. Changing a default here re-dates all sites at once.
  function setDefaultStart(v) {
    setForm((f) => ({ ...f, defaultStart: v }));
    setLines((ls) => ls.map((l) => ({ ...l, startDate: v })));
  }
  function setDefaultEnd(v) {
    setForm((f) => ({ ...f, defaultEnd: v }));
    setLines((ls) => ls.map((l) => ({ ...l, endDate: v })));
  }
  function applyDurationPreset(preset) {
    if (!preset) return;
    const end = presetEnd(form.defaultStart, preset);
    setForm((f) => ({ ...f, defaultEnd: end }));
    setLines((ls) => ls.map((l) => ({ ...l, endDate: end })));
  }

  // Fetch every site, not just the bookable ones — a line seeded from the grid may
  // point at a booked site, and we still need its code/rate to render the row.
  useEffect(() => {
    api.get('/clients').then((r) => setClients(r.data));
    api.get('/printing-partners').then((r) => setPartners(r.data.filter((p) => p.active)));
    api.get('/categories').then((r) => setCategories(r.data));
    api.get('/sites').then((r) => setSites(r.data));
  }, []);

  // Converting a saved quotation (?fromQuote=ID): pre-fill the client, its
  // inventory sites (rate, months, printing + mounting per site) and terms.
  // Free-text lines have no site, so they can't be booked — listed instead.
  const fromQuote = params.get('fromQuote');
  const [sourceQuote, setSourceQuote] = useState(null);
  useEffect(() => {
    if (!fromQuote) return;
    api.get(`/quotations/${fromQuote}`).then(({ data: q }) => {
      setSourceQuote(q);
      if (q.clientId) set('clientId', String(q.clientId));
      else {
        setNewClient(true);
        setClientForm((c) => ({ ...c, name: q.clientName || '', company: q.clientCompany || '', address: q.address || '', phone: q.contact || '' }));
      }
      const booked = (q.lines || []).filter((l) => l.siteId);
      setLines(booked.map((l) => ({
        siteId: l.siteId, startDate: defStart,
        endDate: dayjs(defStart).add(Math.max(1, Number(l.months) || 1), 'month').subtract(1, 'day').format('YYYY-MM-DD'),
        monthlyRateOverride: l.rate ? String(l.rate) : '', dayRateOverride: '', displayNotes: '',
        printCharge: String(l.pm || 0), mountCharge: '0', prints: '1', printMaterial: '', pcTouched: true, mcTouched: true,
      })));
      setForm((f) => ({ ...f, chargeMode: booked.some((l) => l.pm) ? 'SITE' : f.chargeMode, paymentTerms: q.paymentTerms || f.paymentTerms, description: f.description || `From quotation ${q.quoteNo}` }));
    }).catch(() => setError('Could not load the quotation'));
  }, [fromQuote]); // eslint-disable-line

  // Seed lines from ?siteId= (single, from the site modal) or ?siteIds= (grid multi-select)
  useEffect(() => {
    const ids = (params.get('siteIds') || params.get('siteId') || '')
      .split(',').map((s) => Number(s.trim())).filter(Boolean);
    if (ids.length) setLines(ids.map((siteId) => ({ siteId, startDate: defStart, endDate: defEnd, dayRateOverride: '', displayNotes: '' })));
  }, []); // eslint-disable-line

  // When a client is chosen, default their tax category. The order's category is
  // the client's, so it rides along here rather than being picked separately.
  useEffect(() => {
    const c = clients.find((x) => x.id === Number(form.clientId));
    if (c) setForm((f) => ({
      ...f,
      taxCategory: c.taxCategory,
      gstRate: String(c.gstRate || 18),
      interState: (c.state && c.state !== 'Rajasthan') || false,
      categoryId: c.categoryId ? String(c.categoryId) : '',
    }));
  }, [form.clientId]); // eslint-disable-line

  // Pull the chosen client's past activity for the history panel.
  useEffect(() => {
    if (!form.clientId) { setClientInfo(null); return; }
    let alive = true;
    api.get(`/clients/${form.clientId}`)
      .then((r) => { if (alive) setClientInfo(r.data); })
      .catch(() => { if (alive) setClientInfo(null); });
    return () => { alive = false; };
  }, [form.clientId]);

  const selectedClient = clients.find((x) => x.id === Number(form.clientId)) || null;
  const clientCategory = categories.find((c) => c.id === Number(form.categoryId)) || null;

  const siteById = useMemo(() => Object.fromEntries(sites.map((s) => [s.id, s])), [sites]);
  // Partner cost auto-worked from the partner's material ₹/sqft × the sites' area.
  // Business Setup → Rates & defaults for the active business.
  const settings = activeCompany?.settings || {};
  const setupRates = useMemo(() => activeCompany?.settings?.mediaRates || {}, [activeCompany]);
  const savedCharges = Array.isArray(settings.charges) ? settings.charges : [];
  // Apply the business's New Booking defaults once per business (a quotation
  // being converted fills its own values afterwards).
  const defaultsFor = useRef(null);
  useEffect(() => {
    if (!activeCompany || defaultsFor.current === activeCompany.id) return;
    defaultsFor.current = activeCompany.id;
    const b = activeCompany.settings?.booking;
    if (!b) return;
    setForm((f) => ({
      ...f,
      chargeMode: b.chargeMode === 'TYPE' ? 'SITE' : (b.chargeMode || f.chargeMode),
      mountings: b.mountings ?? f.mountings,
      printingPartnerId: b.printingPartnerId ? String(b.printingPartnerId) : f.printingPartnerId,
      printMaterial: b.printingPartnerId ? (b.printMaterial || '') : f.printMaterial,
      paymentTerms: b.paymentTerms || f.paymentTerms,
      billingCycle: b.billingCycle ?? f.billingCycle,
      monitoring: b.monitoring ?? f.monitoring,
      taxCategory: b.taxCategory || f.taxCategory,
    }));
  }, [activeCompany]);

  // 'TYPE' mode rows: each media type in the booking with its site count and
  // the rate used: typed here, else Business Setup's rate for the type, else
  // the most common Inventory rate for those sites.
  const typeRows = useMemo(() => {
    const by = {};
    for (const l of lines) { const s = siteById[l.siteId]; if (!s) continue; (by[s.type] ||= []).push(s); }
    const common = (arr, k) => { const c = {}; for (const x of arr) c[x[k] || 0] = (c[x[k] || 0] || 0) + 1; return Number(Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0] || 0); };
    return Object.entries(by).map(([type, arr]) => {
      const t = form.typeRates?.[type] || {};
      const st = setupRates[type] || {};
      const defMount = st.mount > 0 ? st.mount : common(arr, 'mountingCost');
      return {
        type, count: arr.length,
        defPrint: st.print > 0 ? st.print : common(arr, 'printingCost'),
        defMount, defRemount: st.remount > 0 ? st.remount : defMount,
        print: t.print, mount: t.mount, remount: t.remount,
      };
    });
  }, [lines, siteById, form.typeRates, setupRates]);
  const typeRateOf = (type) => {
    const r = typeRows.find((x) => x.type === type);
    if (!r) return { print: 0, mount: 0, remount: 0 };
    const pick = (v, d) => (v !== undefined && v !== '' ? Number(v) || 0 : d);
    return { print: pick(r.print, r.defPrint), mount: pick(r.mount, r.defMount), remount: pick(r.remount, r.defRemount) };
  };
  // Mounting on one site: first mounting + remount × (mountings − 1); 0 = none.
  const mountTotalOf = (r) => {
    const n = Math.max(0, Number(form.mountings) || 0);
    return n === 0 ? 0 : r.mount + r.remount * (n - 1);
  };
  const perSiteMode = form.chargeMode === 'SITE' || form.chargeMode === 'TYPE';
  // Printing / mounting charged on one site line under the current mode.
  const chargeOf = (l) => {
    if (form.chargeMode === 'TYPE') {
      const r = typeRateOf(siteById[l.siteId]?.type);
      return { printCharge: r.print, mountCharge: mountTotalOf(r) };
    }
    if (form.chargeMode === 'SITE') return { printCharge: Number(l.printCharge) || 0, mountCharge: Number(l.mountCharge) || 0 };
    return { printCharge: undefined, mountCharge: undefined };
  };
  // "Per print" fills itself in: prints = sites, rate = the material's rate (else
  // the Business Setup / Inventory printing rate, averaged over the sites) and
  // mounting per print likewise. A field stops following once someone types in it.
  const [touched, setTouched] = useState({});
  const touch = (k) => setTouched((t) => (t[k] ? t : { ...t, [k]: true }));
  useEffect(() => {
    if (form.chargeMode !== 'PRINT') return;
    const live = lines.map((l) => siteById[l.siteId]).filter(Boolean);
    if (!live.length) return;
    const avg = (f) => Math.round(live.reduce((s, x) => s + f(x), 0) / live.length);
    const st = (x) => setupRates[x.type] || {};
    const partner = partners.find((p) => String(p.id) === String(form.printingPartnerId));
    const mat = (partner?.materials || []).find((m) => m.name === form.printMaterial);
    const next = {};
    if (!touched.noOfPrints) next.noOfPrints = live.length;
    if (!touched.printRate) next.printRate = mat?.rate > 0 ? mat.rate : avg((x) => (st(x).print > 0 ? st(x).print : x.printingCost || 0));
    if (!touched.mountingCost) next.mountingCost = avg((x) => (st(x).mount > 0 ? st(x).mount : x.mountingCost || 0));
    if (Object.keys(next).some((k) => String(next[k]) !== String(form[k]))) setForm((f) => ({ ...f, ...next }));
  }, [form.chargeMode, form.printingPartnerId, form.printMaterial, lines, siteById, partners, touched, setupRates]); // eslint-disable-line

  const setTypeRate = (type, k, v) => setForm((f) => ({ ...f, typeRates: { ...f.typeRates, [type]: { ...(f.typeRates?.[type] || {}), [k]: v } } }));
  const partnerAuto = autoPartnerCost({
    partner: partners.find((p) => String(p.id) === String(form?.printingPartnerId)),
    materialName: form?.printMaterial,
    sites: lines.map((l) => siteById[l.siteId]).filter(Boolean),
    // Per print → the prints entered; per site / by media type → every site.
    prints: form?.chargeMode === 'PRINT' ? form?.noOfPrints : lines.filter((l) => siteById[l.siteId]).length,
    perSite: form?.chargeMode === 'SITE' ? lines.filter((l) => siteById[l.siteId]).map((l) => ({ prints: l.prints ?? 1, material: l.printMaterial, sqft: siteById[l.siteId].sqft })) : undefined,
  });
  // Regular bookings may only pick sites free for the chosen dates (not merely
  // ones whose current status flag reads AVAILABLE); loose bookings can override
  // onto any site.
  const available = sites.filter((s) =>
    !lines.some((l) => l.siteId === s.id)
    && (form.bookingType === 'LOOSE'
      || (!['HOLD', 'MAINTENANCE'].includes(s.status) && siteFreeForRange(s, form.defaultStart, form.defaultEnd))));

  function addSites(ids) {
    if (!ids || ids.length === 0) return;
    setLines((ls) => [
      ...ls,
      ...ids.map((id) => {
        const s = siteById[Number(id)];
        // Per-site rows start at 1 print in the default material; printing and
        // mounting fill in from Business Setup / Inventory (see the sync below).
        const perSite = form.chargeMode === 'SITE' ? { prints: '1', printMaterial: form.printMaterial || '', printCharge: '', mountCharge: '' } : {};
        void s;
        return { siteId: Number(id), startDate: form.defaultStart, endDate: form.defaultEnd, dayRateOverride: '', displayNotes: '', ...perSite };
      }),
    ]);
  }
  const updateLine = (i, k, v) => setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, [k]: v } : l)));
  const removeLine = (i) => setLines((ls) => ls.filter((_, idx) => idx !== i));

  // Shared-rate helpers: a unipole rate typed on one site auto-flows to the other
  // sites so it only needs entering once. `fillBlankRates` (on blur) is
  // non-destructive — it only fills sites that don't yet have their own rate, so
  // a site given a different rate keeps it. `applyRateToAll` (the "all" button)
  // forces every site to match, overriding customised ones.
  const fillBlankRates = (field, value) => {
    if (value == null || value === '') return;
    setLines((ls) => ls.map((l) => (l[field] == null || l[field] === '' ? { ...l, [field]: value } : l)));
  };
  const applyRateToAll = (field, value) => {
    if (value == null || value === '') return;
    setLines((ls) => ls.map((l) => ({ ...l, [field]: value })));
  };

  // Per-site printing & mounting: switching it on pre-fills every site with its
  // listed printing/mounting cost (Inventory), which can then be overridden.
  function setChargeMode(mode) {
    set('chargeMode', mode);
    if (mode !== 'SITE') return;
    setLines((ls) => ls.map((l) => ({ ...l, prints: l.prints ?? '1', printMaterial: l.printMaterial ?? (form.printMaterial || '') })));
  }

  // Per-site rows: printing = rate per print × prints, mounting = first mount +
  // remount × (mountings − 1), from Business Setup's rate for the media type,
  // else the site's Inventory rate. A field someone typed in keeps its value.
  const siteAutoCharges = (l) => {
    const s = siteById[l.siteId];
    if (!s) return { print: 0, mount: 0 };
    const st = setupRates[s.type] || {};
    const perPrint = st.print > 0 ? st.print : (s.printingCost || 0);
    const mount = st.mount > 0 ? st.mount : (s.mountingCost || 0);
    const remount = st.remount > 0 ? st.remount : mount;
    const n = Math.max(0, Number(form.mountings) || 0);
    const prints = l.prints === '' || l.prints == null ? 1 : Math.max(0, Number(l.prints) || 0);
    return { print: Math.round(perPrint * prints), mount: n === 0 ? 0 : Math.round(mount + remount * (n - 1)) };
  };
  useEffect(() => {
    if (form.chargeMode !== 'SITE') return;
    let changed = false;
    const next = lines.map((l) => {
      if (!siteById[l.siteId]) return l;
      const a = siteAutoCharges(l);
      const upd = { ...l };
      if (!l.pcTouched && String(l.printCharge ?? '') !== String(a.print)) { upd.printCharge = String(a.print); changed = true; }
      if (!l.mcTouched && String(l.mountCharge ?? '') !== String(a.mount)) { upd.mountCharge = String(a.mount); changed = true; }
      return upd;
    });
    if (changed) setLines(next);
  }, [form.chargeMode, form.mountings, lines, siteById, setupRates]); // eslint-disable-line

  // Same value on every site of one media type (or all sites).
  const applyToType = (field, value, type) => setLines((ls) => ls.map((l) => (
    !type || siteById[l.siteId]?.type === type
      ? { ...l, [field]: value, ...(field === 'printCharge' ? { pcTouched: true } : field === 'mountCharge' ? { mcTouched: true } : {}) }
      : l)));
  const typeLabel = (t) => (t ? t.charAt(0) + t.slice(1).toLowerCase() : '');

  // A saved charge from Business Setup → one "Other charges" line, sized by its
  // basis: one-time, × sites, or × campaign months (longest site, 30-day months).
  function addSavedCharge(c) {
    const amt = Number(c.amount) || 0;
    let label = c.label, amount = amt;
    if (c.basis === 'SITE') {
      const n = lines.length || 1;
      amount = amt * n; label = `${c.label} (${n} site${n === 1 ? '' : 's'} × ₹${amt.toLocaleString('en-IN')})`;
    } else if (c.basis === 'MONTH') {
      const days = Math.max(1, ...lines.map((l) => (l.startDate && l.endDate ? dayjs(l.endDate).diff(dayjs(l.startDate), 'day') + 1 : 30)));
      const m = Math.max(1, Math.ceil(days / 30));
      amount = amt * m; label = `${c.label} (${m} month${m === 1 ? '' : 's'} × ₹${amt.toLocaleString('en-IN')})`;
    }
    setAddOns((a) => [...a, { label, amount: String(amount) }]);
  }

  const updateAddOn = (i, k, v) => setAddOns((a) => a.map((x, idx) => (idx === i ? { ...x, [k]: v } : x)));

  // Live order quote
  useEffect(() => {
    const items = lines.filter((l) => l.siteId && l.startDate && l.endDate)
      .map((l) => ({ siteId: l.siteId, startDate: l.startDate, endDate: l.endDate, monthlyRateOverride: l.monthlyRateOverride || undefined, dayRateOverride: l.dayRateOverride || undefined, rentalFree: !!l.rentalFree, ...chargeOf(l) }));
    if (items.length === 0) { setQuote(null); return; }
    const t = setTimeout(() => {
      api.post('/orders/quote', {
        items,
        type: form.bookingType,
        chargesPerSite: perSiteMode,
        addOns: addOns.filter((a) => a.label),
        noOfPrints: Number(form.noOfPrints) || 0,
        printRate: Number(form.printRate) || 0,
        // Mounting is charged per print (one mount per flex), not per site. Fall
        // back to the site count when no print quantity is entered.
        mountingCost: (Number(form.mountingCost) || 0) * (Number(form.noOfPrints) > 0 ? Number(form.noOfPrints) : lines.length),
        discountPct: form.discountMode === 'FLAT' ? 0 : (Number(form.discountPct) || 0),
        discountFlat: form.discountMode === 'FLAT' ? (Number(form.discountFlat) || 0) : 0,
        taxCategory: form.taxCategory,
        gstRate: Number(form.gstRate) || 18,
        interState: form.interState,
      }).then((r) => setQuote(r.data)).catch(() => setQuote(null));
    }, 250);
    return () => clearTimeout(t);
  }, [lines, addOns, form.bookingType, form.noOfPrints, form.printRate, form.mountingCost, form.chargeMode, form.typeRates, form.mountings, siteById, form.discountPct, form.taxCategory, form.gstRate, form.interState]);

  // Validate the essentials, then open the review modal instead of posting
  // straight away — the client asked for a fill → review → confirm flow.
  function openReview(status) {
    setError('');
    if (lines.length === 0) return setError('Add at least one site');
    if (newClient) {
      if (!clientForm.name || !clientForm.phone) return setError('New client needs a name and phone');
    } else if (!form.clientId) {
      return setError('Select or create a client');
    }
    if (!activeCompany) return setError('No company selected');
    setReview(status);
  }

  async function submit(status) {
    setError(''); setBusy(true);
    try {
      let clientId = form.clientId;
      if (newClient) {
        // The client's tax treatment follows the business, not a manual toggle:
        // a GST-mandatory business files the client as GST, a GST-hidden business
        // as Non-GST; an unrestricted business mirrors the tax chosen for this
        // booking.
        const clientTax = activeCompany?.gstMandatory ? 'GST'
          : activeCompany?.gstHidden ? 'NON_GST'
          : (form.taxCategory || 'NON_GST');
        const { data } = await api.post('/clients', { ...clientForm, taxCategory: clientTax, gstRate: Number(form.gstRate) || 18 });
        clientId = data.id;
      }
      if (!clientId) throw { response: { data: { error: 'Select or create a client' } } };
      if (lines.length === 0) throw { response: { data: { error: 'Add at least one site' } } };
      if (!activeCompany) throw { response: { data: { error: 'No company selected' } } };

      // Determine taxCategory based on company GST rules
      let effectiveTaxCategory = form.taxCategory;
      if (activeCompany.gstHidden) effectiveTaxCategory = 'NON_GST';
      if (activeCompany.gstMandatory) effectiveTaxCategory = 'GST';

      const { data } = await api.post('/orders', {
        clientId: Number(clientId),
        companyId: activeCompany.id,
        categoryId: form.categoryId ? Number(form.categoryId) : undefined,
        type: form.bookingType,
        status,
        bookingDate: form.bookingDate,
        description: form.description,
        printingPartnerId: form.printingPartnerId ? Number(form.printingPartnerId) : undefined,
        printMaterial: form.printMaterial || undefined,
        noOfPrints: form.chargeMode === 'SITE' ? lines.reduce((s, l) => s + (l.prints === '' || l.prints == null ? 1 : Number(l.prints) || 0), 0) : Number(form.noOfPrints) || 0,
        printRate: Number(form.printRate) || 0,
        // What we pay the printing partner (internal cost) — drives printing P&L,
        // never the customer's taxable amount.
        printCost: Number(form.printCost) || 0,
        printRemarks: form.printRemarks || null,
        // Mounting is charged per print (one mount per flex), not per site. Fall
        // back to the site count when no print quantity is entered.
        mountingCost: (Number(form.mountingCost) || 0) * (Number(form.noOfPrints) > 0 ? Number(form.noOfPrints) : lines.length),
        chargesPerSite: perSiteMode,
        monitoring: form.monitoring,
        monitorStart: form.monitoring && form.monitorStart,
        monitorMid: form.monitoring && form.monitorMid,
        monitorEnd: form.monitoring && form.monitorEnd,
        taxCategory: effectiveTaxCategory,
        gstRate: Number(form.gstRate) || 18,
        interState: form.interState,
        placeOfSupply: form.placeOfSupply,
        paymentTerms: form.paymentTerms,
        billingCycle: form.billingCycle || null,
        nextBillingDate: form.nextBillingDate || null,
        discountPct: form.discountMode === 'FLAT' ? 0 : (Number(form.discountPct) || 0),
        discountFlat: form.discountMode === 'FLAT' ? (Number(form.discountFlat) || 0) : 0,
        discountRemarks: form.discountRemarks,
        addOns: addOns.filter((a) => a.label),
        notes: form.notes,
        items: lines.map((l) => ({
          siteId: l.siteId, startDate: l.startDate, endDate: l.endDate,
          monthlyRateOverride: l.monthlyRateOverride || undefined,
          dayRateOverride: l.dayRateOverride || undefined,
          rentalFree: !!l.rentalFree,
          displayNotes: l.displayNotes || undefined,
          ...chargeOf(l),
          ...(form.chargeMode === 'SITE' ? { prints: l.prints === '' || l.prints == null ? 1 : Number(l.prints) || 0, printMaterial: l.printMaterial || form.printMaterial || null } : {}),
        })),
      });
      // A booking made from a quotation marks that quotation converted.
      if (sourceQuote) await api.post(`/quotations/${sourceQuote.id}/status`, { status: 'CONVERTED', orderId: data.id }).catch(() => {});
      navigate(`/orders?highlight=${data.id}`);
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to save order');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <h1 className="text-2xl font-bold text-slate-800 mb-1">{quotationMode ? 'New Quotation' : 'New Booking / Quotation'}</h1>
      <p className="text-sm text-slate-500 mb-5">
        {quotationMode
          ? 'Build a client quotation from vacant sites — nothing is held until you confirm it'
          : 'Add multiple sites for one client — price updates live'}
      </p>

      {error && <div className="mb-4 rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
      {sourceQuote && (
        <div className="mb-4 rounded-lg bg-sky-50 border border-sky-200 px-3 py-2 text-sm text-sky-900">
          Booking from quotation <b>{sourceQuote.quoteNo}</b> — sites, rates and printing & mounting are pre-filled; check the dates, then confirm.
          {(sourceQuote.lines || []).some((l) => !l.siteId) && <div className="text-xs mt-1">Free-text lines can't be booked and were left out: {(sourceQuote.lines || []).filter((l) => !l.siteId).map((l) => l.name).join(', ')}.</div>}
        </div>
      )}

      <div className="grid lg:grid-cols-3 gap-5">
        <div className="lg:col-span-2 space-y-4">
          {/* Booking type */}
          <div className="card p-5">
            <div>
              <label className="label">Booking Type</label>
              {/* Side by side needs ~200px each for the descriptions; stack them on phones. */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {[['REGULAR', 'Regular', 'Available sites only'], ['LOOSE', 'Loose', 'Any site — waitlist/override (1–2 day displays)']].map(([v, l, d]) => (
                  <button type="button" key={v} onClick={() => set('bookingType', v)}
                    className={`rounded-lg border p-3 text-left transition ${form.bookingType === v ? 'border-brand bg-brand/5' : 'border-slate-200'}`}>
                    <div className="font-medium text-sm">{l}</div>
                    <div className="text-xs text-slate-500">{d}</div>
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Client — sits directly under the booking type because the client
              decides the category and tax defaults for everything below. */}
          <div className="card p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="label mb-0">Client</label>
              <button type="button" className="text-xs text-brand-light font-medium" onClick={() => setNewClient((v) => !v)}>
                {newClient ? '← Select existing' : '+ New client'}
              </button>
            </div>
            {!newClient ? (
              <>
                <select className="input" value={form.clientId} onChange={(e) => set('clientId', e.target.value)}>
                  <option value="">Select client…</option>
                  {clients.map((c) => <option key={c.id} value={c.id}>{c.company || c.name}{c.company && c.name ? ` (${c.name})` : ''} — {c.phone}</option>)}
                </select>
                {selectedClient && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-slate-500">Category:</span>
                    {clientCategory
                      ? <span className="badge bg-teal-100 text-teal-800">{clientCategory.name}</span>
                      : <span className="badge bg-slate-100 text-slate-500">Uncategorised</span>}
                    <span className="text-slate-400">
                      · inherited from the client. Change it on the Clients page.
                    </span>
                  </div>
                )}
              </>
            ) : (
              <div className="grid sm:grid-cols-2 gap-3">
                <input className="input" placeholder="Name *" value={clientForm.name} onChange={(e) => setClientForm({ ...clientForm, name: e.target.value })} />
                <input className="input" placeholder="Phone * (unique)" value={clientForm.phone} onChange={(e) => setClientForm({ ...clientForm, phone: e.target.value })} />
                <div className="sm:col-span-2">
                  <select className="input" value={clientForm.categoryId} onChange={(e) => setClientForm({ ...clientForm, categoryId: e.target.value })}>
                    <option value="">Category — uncategorised</option>
                    {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <input className="input" placeholder="Company" value={clientForm.company} onChange={(e) => setClientForm({ ...clientForm, company: e.target.value })} />
                <input className="input" placeholder="Email" value={clientForm.email} onChange={(e) => setClientForm({ ...clientForm, email: e.target.value })} />
                <input className="input" placeholder="GSTIN" value={clientForm.gstNumber} onChange={(e) => setClientForm({ ...clientForm, gstNumber: e.target.value })} />
                <input className="input" placeholder="State" value={clientForm.state} onChange={(e) => setClientForm({ ...clientForm, state: e.target.value })} />
                <input className="input sm:col-span-2" placeholder="Address" value={clientForm.address} onChange={(e) => setClientForm({ ...clientForm, address: e.target.value })} />
                {/* No per-client GST toggle: the tax treatment follows the selected business. */}
                <p className="sm:col-span-2 text-xs text-slate-500">
                  GST is decided by the business{activeCompany ? ` (${activeCompany.name})` : ''}:
                  {activeCompany?.gstMandatory ? ' this business bills GST, so the client is filed as GST.'
                    : activeCompany?.gstHidden ? ' this business is Non-GST, so the client is filed as Non-GST.'
                    : ' it follows the tax you pick for this booking below.'}
                </p>
              </div>
            )}
          </div>

          {/* Dates & description */}
          <div className="card p-5 space-y-4">
            <div className="grid sm:grid-cols-4 gap-4">
              <div>
                <label className="label">Booking Date</label>
                <input type="date" className="input" value={form.bookingDate} onChange={(e) => set('bookingDate', e.target.value)} />
              </div>
              <div>
                <label className="label">Default Start</label>
                <input type="date" className="input" value={form.defaultStart} onChange={(e) => setDefaultStart(e.target.value)} />
              </div>
              <div>
                <label className="label">Duration</label>
                <select className="input" onChange={(e) => applyDurationPreset(e.target.value)}>
                  <option value="">Custom...</option>
                  {(form.bookingType === 'LOOSE' ? LOOSE_DURATIONS : DURATIONS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </div>
              <div>
                <label className="label">Default End</label>
                <input type="date" className="input" value={form.defaultEnd} onChange={(e) => setDefaultEnd(e.target.value)} />
              </div>
            </div>
            <p className="text-xs text-slate-400 -mt-2">Changing a default date re-maps the dates of all added sites automatically.</p>
            <div>
              <div>
                <label className="label">Description</label>
                <input className="input" placeholder="e.g. Summer campaign — Diwali promo" value={form.description} onChange={(e) => set('description', e.target.value)} />
              </div>
            </div>
          </div>

          {/* Sites */}
          <div className="card p-5 space-y-3">
            <div className="flex items-center justify-between">
              <label className="label mb-0">Sites ({lines.length})</label>
              <AddSitePicker sites={available} onPickMultiple={addSites} />
            </div>
            {lines.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-400">Add one or more sites to this order</div>
            ) : (
              <div className="space-y-2">
                {lines.map((l, i) => {
                  const s = siteById[l.siteId];
                  const days = billedDays(l.startDate, l.endDate);
                  return (
                    <div key={i} className="rounded-lg border border-slate-200 p-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-semibold text-sm text-slate-800">{s?.code} <span className="font-normal text-slate-400">· {s?.type}</span></div>
                          <div className="text-xs text-slate-500 truncate">{s?.location}</div>
                        </div>
                        <button type="button" onClick={() => removeLine(i)} className="text-slate-400 hover:text-red-600 text-lg leading-none">&times;</button>
                      </div>
                      {/* Native date inputs need ~130px; two columns only fit above ~420px wide. */}
                      <div className="grid grid-cols-1 min-[420px]:grid-cols-2 sm:grid-cols-5 gap-2 mt-2">
                        <div><div className="text-[10px] text-slate-400 mb-0.5">Start</div><input type="date" className="input py-1 text-xs" value={l.startDate} onChange={(e) => { updateLine(i, 'startDate', e.target.value); updateLine(i, 'customDays', undefined); }} /></div>
                        <div>
                          <div className="text-[10px] text-slate-400 mb-0.5">Duration</div>
                          <select className="input py-1 text-xs" onChange={(e) => {
                            if (e.target.value) {
                              updateLine(i, 'endDate', presetEnd(l.startDate, e.target.value));
                              updateLine(i, 'customDays', undefined);
                            }
                          }}>
                            <option value="">Custom...</option>
                            {(form.bookingType === 'LOOSE' ? LOOSE_DURATIONS : DURATIONS).map(([v, l2]) => <option key={v} value={v}>{l2}</option>)}
                          </select>
                        </div>
                        <div><div className="text-[10px] text-slate-400 mb-0.5">End</div><input type="date" className="input py-1 text-xs" value={l.endDate} onChange={(e) => { updateLine(i, 'endDate', e.target.value); updateLine(i, 'customDays', undefined); }} /></div>
                        {form.bookingType === 'LOOSE' ? (
                          <div>
                            <div className="text-[10px] text-slate-400 mb-0.5 flex items-center justify-between">Rate/Day
                              {lines.length > 1 && l.dayRateOverride && <button type="button" className="text-brand hover:underline" title="Apply this rate to all sites" onClick={() => applyRateToAll('dayRateOverride', l.dayRateOverride)}>→ all</button>}
                            </div>
                            <input type="number" className="input py-1 text-xs" placeholder={s ? String(s.dayRate > 0 ? s.dayRate : Math.round(s.monthlyRate / 30)) : ''} value={l.dayRateOverride || ''} onChange={(e) => updateLine(i, 'dayRateOverride', e.target.value)} onBlur={(e) => fillBlankRates('dayRateOverride', e.target.value)} disabled={!!l.rentalFree} />
                            <label className="flex items-center gap-1 mt-1 text-[10px] text-slate-500 cursor-pointer"><input type="checkbox" checked={!!l.rentalFree} onChange={(e) => updateLine(i, 'rentalFree', e.target.checked)} />Free rental</label>
                          </div>
                        ) : (
                          <div>
                            <div className="text-[10px] text-slate-400 mb-0.5 flex items-center justify-between">Rate/Month
                              {lines.length > 1 && l.monthlyRateOverride && <button type="button" className="text-brand hover:underline" title="Apply this rate to all sites" onClick={() => applyRateToAll('monthlyRateOverride', l.monthlyRateOverride)}>→ all</button>}
                            </div>
                            <input type="number" className="input py-1 text-xs" placeholder={s ? String(s.monthlyRate) : ''} value={l.monthlyRateOverride || ''} onChange={(e) => updateLine(i, 'monthlyRateOverride', e.target.value)} onBlur={(e) => fillBlankRates('monthlyRateOverride', e.target.value)} disabled={!!l.rentalFree} />
                            <label className="flex items-center gap-1 mt-1 text-[10px] text-slate-500 cursor-pointer"><input type="checkbox" checked={!!l.rentalFree} onChange={(e) => updateLine(i, 'rentalFree', e.target.checked)} />Free rental</label>
                          </div>
                        )}
                        <div>
                          <div className="text-[10px] text-slate-400 mb-0.5">Days</div>
                          <input type="text" className="input py-1 text-xs" value={l.customDays !== undefined ? l.customDays : (days > 0 ? days : '')} onChange={(e) => {
                            let val = e.target.value;
                            // Loose media never runs a month or more — cap the day count at 29.
                            const isLoose = form.bookingType === 'LOOSE';
                            const parsed = parseInt(val, 10);
                            if (isLoose && parsed > LOOSE_MAX_DAYS) val = String(LOOSE_MAX_DAYS);
                            updateLine(i, 'customDays', val);
                            const d = parseInt(val, 10);
                            if (d > 0) {
                              const end = dayjs(l.startDate).add(d - 1, 'day').format('YYYY-MM-DD');
                              setLines((ls) => ls.map((line, idx) => (idx === i ? { ...line, customDays: val, endDate: end } : line)));
                            } else {
                              setLines((ls) => ls.map((line, idx) => (idx === i ? { ...line, customDays: val } : line)));
                            }
                          }} />
                        </div>
                      </div>
                      {form.chargeMode === 'SITE' && (() => {
                        const s = siteById[l.siteId];
                        const partner = partners.find((p) => String(p.id) === String(form.printingPartnerId));
                        const mats = (partner?.materials || []).filter((m) => m.active || m.name === l.printMaterial);
                        const sameType = s ? lines.filter((x) => siteById[x.siteId]?.type === s.type).length : 0;
                        const noPrint = String(l.prints) === '0';
                        const mat = mats.find((m) => m.name === (l.printMaterial || form.printMaterial));
                        const rate = mat?.costPerSqft > 0 ? mat.costPerSqft : partner?.ratePerSqft || 0;
                        const prints = l.prints === '' || l.prints == null ? 1 : Number(l.prints) || 0;
                        const shortcut = (k, v) => lines.length > 1 && v !== '' && v != null && (
                          <span className="flex gap-1.5">
                            {sameType > 1 && sameType < lines.length && <button type="button" className="text-brand hover:underline" title={`Same on every ${typeLabel(s?.type)} site`} onClick={() => applyToType(k, v, s?.type)}>→ {typeLabel(s?.type)}</button>}
                            <button type="button" className="text-brand hover:underline" title="Same on every site" onClick={() => applyToType(k, v)}>→ all</button>
                          </span>
                        );
                        return (
                          <div className="mt-2 rounded-lg bg-slate-50 border border-slate-200 p-2">
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                              <div>
                                <div className="text-[10px] text-slate-400 mb-0.5 flex items-center justify-between">Prints{shortcut('prints', l.prints)}</div>
                                <input type="number" min="0" className="input py-1 text-xs" value={l.prints ?? '1'} disabled={noPrint} onChange={(e) => updateLine(i, 'prints', e.target.value)} />
                              </div>
                              <div>
                                <div className="text-[10px] text-slate-400 mb-0.5 flex items-center justify-between">Material{shortcut('printMaterial', l.printMaterial)}</div>
                                <select className="input py-1 text-xs" value={l.printMaterial || ''} disabled={noPrint || !partner} onChange={(e) => updateLine(i, 'printMaterial', e.target.value)}>
                                  <option value="">{partner ? (form.printMaterial ? `Default (${form.printMaterial})` : 'Pick…') : 'Pick a partner below'}</option>
                                  {mats.map((m) => <option key={m.id} value={m.name}>{m.name}{m.costPerSqft ? ` · ₹${m.costPerSqft}/sqft` : ''}</option>)}
                                </select>
                              </div>
                              <div>
                                <div className="text-[10px] text-slate-400 mb-0.5 flex items-center justify-between">Printing ₹{shortcut('printCharge', l.printCharge)}</div>
                                <input type="number" min="0" className="input py-1 text-xs" value={l.printCharge ?? ''} disabled={noPrint} onChange={(e) => setLines((ls) => ls.map((x, idx) => (idx === i ? { ...x, printCharge: e.target.value, pcTouched: true } : x)))} />
                              </div>
                              <div>
                                <div className="text-[10px] text-slate-400 mb-0.5 flex items-center justify-between">Mounting ₹{shortcut('mountCharge', l.mountCharge)}</div>
                                <input type="number" min="0" className="input py-1 text-xs" value={l.mountCharge ?? ''} onChange={(e) => setLines((ls) => ls.map((x, idx) => (idx === i ? { ...x, mountCharge: e.target.value, mcTouched: true } : x)))} />
                              </div>
                            </div>
                            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500">
                              <label className="flex items-center gap-1.5">
                                <input type="checkbox" checked={noPrint} onChange={(e) => setLines((ls) => ls.map((x, idx) => (idx === i ? { ...x, prints: e.target.checked ? '0' : '1', ...(e.target.checked ? { printCharge: '0', pcTouched: true } : { pcTouched: false }) } : x)))} />
                                No printing (client gives the flex)
                              </label>
                              {s?.sqft > 0 && <span>{s.width && s.height ? `${s.width}×${s.height} · ` : ''}{s.sqft} sqft</span>}
                              {partner && !noPrint && (rate > 0
                                ? <span>Partner cost ≈ <b className="text-slate-700">₹{Math.round(prints * (s?.sqft || 0) * rate).toLocaleString('en-IN')}</b> ({prints} × {s?.sqft || 0} sqft × ₹{rate})</span>
                                : <span className="text-amber-600">No ₹/sqft for this material</span>)}
                              {(l.pcTouched || l.mcTouched) && !noPrint && (
                                <button type="button" className="text-brand hover:underline" onClick={() => setLines((ls) => ls.map((x, idx) => (idx === i ? { ...x, pcTouched: false, mcTouched: false } : x)))}>Use setup rates</button>
                              )}
                            </div>
                          </div>
                        );
                      })()}
                      <div className="mt-2">
                        <div className="text-[10px] text-slate-400 mb-0.5">Display notes <span className="text-slate-300">(prints on the billing plan)</span></div>
                        <input className="input py-1 text-xs" placeholder="e.g. Facing the highway exit — client wants it lit"
                          value={l.displayNotes || ''} onChange={(e) => updateLine(i, 'displayNotes', e.target.value)} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Printing partner (for invoicing) */}
          <div className="card p-5 space-y-4">
            <div className="text-sm font-semibold text-slate-700">Printing partner (for invoicing)</div>
            <div>
              <label className="label">Charge printing &amp; mounting</label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {[['SITE', 'On each site', 'Prints, material, printing & mounting on every site row above'], ['PRINT', 'Per print', 'No. of prints × one rate, mounting per print']].map(([v, l, d]) => (
                  <button type="button" key={v} onClick={() => setChargeMode(v)}
                    className={`rounded-lg border p-3 text-left transition ${form.chargeMode === v ? 'border-brand bg-brand/5' : 'border-slate-200'}`}>
                    <div className="font-medium text-sm">{l}</div>
                    <div className="text-xs text-slate-500">{d}</div>
                  </button>
                ))}
              </div>
              {form.chargeMode === 'SITE' && (
                <div className="mt-2 space-y-1.5">
                  <p className="text-[11px] text-slate-500">
                    Set prints, material, printing and mounting on each site above — filled in from Business Setup (else Inventory); "→ Gantry / → all" copies a value.
                    Total: <b>₹{lines.reduce((s, l) => s + (Number(l.printCharge) || 0), 0).toLocaleString('en-IN')}</b> printing
                    + <b>₹{lines.reduce((s, l) => s + (Number(l.mountCharge) || 0), 0).toLocaleString('en-IN')}</b> mounting
                    · {lines.reduce((s, l) => s + (l.prints === '' || l.prints == null ? 1 : Number(l.prints) || 0), 0)} prints.
                  </p>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                    <span>No. of mountings</span>
                    <input type="number" min="0" className="input py-1 text-xs w-20" value={form.mountings} onChange={(e) => set('mountings', e.target.value)} />
                    <span className="text-slate-400">1 = once at start · 2 = one remount · 0 = no mounting. Printing &amp; mounting go on the first bill.</span>
                  </div>
                </div>
              )}
              {form.chargeMode === 'TYPE' && (
                <div className="mt-3 space-y-2">
                  {typeRows.length === 0 ? <p className="text-[11px] text-slate-500">Add sites above — their media types appear here.</p> : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className="text-[11px] uppercase text-slate-400">
                          <tr><th className="text-left py-1 pr-2">Media</th><th className="text-right py-1 px-2">Sites</th><th className="text-left py-1 px-2">Printing ₹ / site</th><th className="text-left py-1 px-2">Mounting ₹ / site</th>{Number(form.mountings) > 1 && <th className="text-left py-1 px-2">Remount ₹ / site</th>}<th className="text-right py-1 pl-2">Total</th></tr>
                        </thead>
                        <tbody>
                          {typeRows.map((r) => {
                            const rate = typeRateOf(r.type);
                            const total = r.count * (rate.print + mountTotalOf(rate));
                            return (
                              <tr key={r.type} className="border-t border-slate-100">
                                <td className="py-1.5 pr-2 font-medium text-slate-700">{r.type.charAt(0) + r.type.slice(1).toLowerCase()}</td>
                                <td className="py-1.5 px-2 text-right">{r.count}</td>
                                <td className="py-1.5 px-2"><input type="number" min="0" className="input py-1 text-xs w-28" value={r.print ?? ''} placeholder={String(r.defPrint)} onChange={(e) => setTypeRate(r.type, 'print', e.target.value)} /></td>
                                <td className="py-1.5 px-2"><input type="number" min="0" className="input py-1 text-xs w-28" value={r.mount ?? ''} placeholder={String(r.defMount)} onChange={(e) => setTypeRate(r.type, 'mount', e.target.value)} /></td>
                                {Number(form.mountings) > 1 && <td className="py-1.5 px-2"><input type="number" min="0" className="input py-1 text-xs w-28" value={r.remount ?? ''} placeholder={String(r.defRemount)} onChange={(e) => setTypeRate(r.type, 'remount', e.target.value)} /></td>}
                                <td className="py-1.5 pl-2 text-right font-medium">₹{total.toLocaleString('en-IN')}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                    <span>No. of mountings</span>
                    <input type="number" min="0" className="input py-1 text-xs w-20" value={form.mountings} onChange={(e) => set('mountings', e.target.value)} />
                    <span className="text-slate-400">1 = once at start · 2 = one remount · 0 = no mounting. Printing &amp; mounting go on the first bill. Blank rates use Business Setup, else Inventory.</span>
                  </div>
                </div>
              )}
            </div>
            <div className="grid sm:grid-cols-2 gap-4">
              <div>
                <label className="label">Printing Partner</label>
                <select className="input" value={form.printingPartnerId}
                  onChange={(e) => setForm((f) => ({ ...f, printingPartnerId: e.target.value, printMaterial: '' }))}>
                  <option value="">None</option>
                  {partners.map((p) => <option key={p.id} value={p.id}>{p.name}{p.ratePerSqft ? ` (₹${p.ratePerSqft}/sqft)` : ''}</option>)}
                </select>
              </div>
              <div>
                <label className="label">{form.chargeMode === 'SITE' ? 'Default material (all sites)' : 'Material'}</label>
                {(() => {
                  const partner = partners.find((p) => String(p.id) === String(form.printingPartnerId));
                  const materials = (partner?.materials || []).filter((m) => m.active);
                  return (
                    <select className="input" value={form.printMaterial}
                      disabled={!form.printingPartnerId || materials.length === 0}
                      onChange={(e) => {
                        const m = materials.find((x) => x.name === e.target.value);
                        const prev = form.printMaterial;
                        // Picking a material auto-fills its rate.
                        setForm((f) => ({ ...f, printMaterial: e.target.value, printRate: m ? m.rate : f.printRate }));
                        // Sites still on the old default follow the new one.
                        if (form.chargeMode === 'SITE') setLines((ls) => ls.map((l) => (!l.printMaterial || l.printMaterial === prev ? { ...l, printMaterial: e.target.value } : l)));
                      }}>
                      <option value="">{form.printingPartnerId ? (materials.length ? 'Select material…' : 'No materials set') : 'Pick a partner first'}</option>
                      {materials.map((m) => <option key={m.id} value={m.name}>{m.name} (₹{m.rate})</option>)}
                    </select>
                  );
                })()}
              </div>
              {form.chargeMode === 'PRINT' && (<>
                <div>
                  <label className="label">No. of Prints</label>
                  <input type="number" min="0" className="input" value={form.noOfPrints} onChange={(e) => { set('noOfPrints', e.target.value); touch('noOfPrints'); }} />
                </div>
                <div>
                  <label className="label">Rate per Print</label>
                  <input type="number" min="0" className="input" value={form.printRate} onChange={(e) => { set('printRate', e.target.value); touch('printRate'); }} />
                </div>
                <div>
                  <label className="label">Mounting Cost (per print)</label>
                  <input type="number" className="input" value={form.mountingCost} onChange={(e) => { set('mountingCost', e.target.value); touch('mountingCost'); }} />
                </div>
              </>)}
              <PartnerCostField value={form.printCost} onChange={(v) => set('printCost', v)} auto={partnerAuto} />
            </div>
            {/* Internal printing P&L preview — customer never sees this. */}
            {(() => {
              const charge = perSiteMode
                ? lines.reduce((s, l) => s + (chargeOf(l).printCharge || 0), 0)
                : (Number(form.noOfPrints) || 0) * (Number(form.printRate) || 0);
              const cost = Number(form.printCost) || partnerAuto.cost;
              if (charge <= 0 && cost <= 0) return null;
              const margin = charge - cost;
              return (
                <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs flex flex-wrap gap-x-4 gap-y-1">
                  <span className="text-slate-500">Printing charged: <b className="text-slate-700">₹{charge.toLocaleString('en-IN')}</b></span>
                  <span className="text-slate-500">Partner cost{Number(form.printCost) > 0 ? '' : ' (auto)'}: <b className="text-slate-700">₹{cost.toLocaleString('en-IN')}</b></span>
                  <span className={margin >= 0 ? 'text-emerald-600' : 'text-red-600'}>Margin: <b>₹{margin.toLocaleString('en-IN')}</b></span>
                </div>
              );
            })()}
            <div>
              <label className="label">Remarks</label>
              <textarea className="input h-16" value={form.printRemarks} onChange={(e) => set('printRemarks', e.target.value)} placeholder="Notes for the printing partner / invoicing (e.g. material, sizes, delivery)" />
            </div>
          </div>

          {/* Add-ons */}
          <div className="card p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="text-sm font-semibold text-slate-700">Other charges</div>
              <button type="button" className="text-xs text-brand-light font-medium" onClick={() => setAddOns((a) => [...a, { label: '', amount: '' }])}>+ Other</button>
            </div>
            {savedCharges.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {savedCharges.map((c) => (
                  <button type="button" key={c.id} className="text-xs rounded-full border border-slate-200 px-2.5 py-1 hover:border-brand hover:bg-brand/5"
                    title={c.basis === 'SITE' ? 'Amount × no. of sites' : c.basis === 'MONTH' ? 'Amount × campaign months' : 'One-time amount'}
                    onClick={() => addSavedCharge(c)}>
                    + {c.label} <span className="text-slate-400">₹{Number(c.amount || 0).toLocaleString('en-IN')}{c.basis === 'SITE' ? '/site' : c.basis === 'MONTH' ? '/month' : ''}</span>
                  </button>
                ))}
              </div>
            )}
            {addOns.length === 0 ? <div className="text-xs text-slate-400">Add any extra line — free text + amount — and it's added to the bill. e.g. illumination, permits, transport.</div> : (
              <div className="space-y-2">
                {addOns.map((a, i) => (
                  <div key={i} className="flex gap-2">
                    <input className="input min-w-0 flex-1" placeholder="Label" value={a.label} onChange={(e) => updateAddOn(i, 'label', e.target.value)} />
                    <input type="number" className="input w-24 shrink-0 sm:w-36" placeholder="Amount" value={a.amount} onChange={(e) => updateAddOn(i, 'amount', e.target.value)} />
                    <button type="button" onClick={() => setAddOns((x) => x.filter((_, idx) => idx !== i))} className="text-slate-400 hover:text-red-600 px-1">&times;</button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Monitoring */}
          <div className="card p-5 space-y-3">
            <div className="text-sm font-semibold text-slate-700">Monitoring</div>
            <div className="flex gap-2">
              <button type="button" onClick={() => set('monitoring', true)}
                className={`flex-1 flex items-center justify-center gap-1.5 rounded-lg border p-2.5 text-sm font-medium transition ${form.monitoring ? 'border-brand bg-brand/5 text-brand' : 'border-slate-200 text-slate-600'}`}><Check size={16} /> Monitoring</button>
              <button type="button" onClick={() => set('monitoring', false)}
                className={`flex-1 rounded-lg border p-2.5 text-sm font-medium transition ${!form.monitoring ? 'border-brand bg-brand/5 text-brand' : 'border-slate-200 text-slate-600'}`}>Non-monitoring</button>
            </div>
            {form.monitoring && (
              <div>
                <div className="text-xs text-slate-500 mb-2">Reminders will appear on each selected phase's date.</div>
                <div className="flex flex-wrap gap-4">
                  {[['monitorStart', 'Start'], ['monitorMid', 'Mid'], ['monitorEnd', 'End']].map(([k, l]) => (
                    <label key={k} className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={form[k]} onChange={(e) => set(k, e.target.checked)} /> {l} date
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Payment terms — advance (paid up front) vs postpaid (billed after run) */}
          <div className="card p-5 space-y-3">
            <div className="text-sm font-semibold text-slate-700">Payment Terms</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {[
                ['ADVANCE', 'Advance', 'Client pays before the display goes up'],
                ['POSTPAID', 'Postpaid', 'Billed after the campaign runs'],
              ].map(([v, l, d]) => (
                <button type="button" key={v} onClick={() => set('paymentTerms', v)}
                  className={`rounded-lg border p-3 text-left transition ${form.paymentTerms === v ? 'border-brand bg-brand/5' : 'border-slate-200'}`}>
                  <div className="font-medium text-sm">{l}</div>
                  <div className="text-xs text-slate-500">{d}</div>
                </button>
              ))}
            </div>
            {/* Billing cycle: how often this campaign is billed + when the next
                bill is due. The next-billing date drives a reminder. */}
            <div className="grid sm:grid-cols-2 gap-4 pt-1">
              <div>
                <label className="label">Billing cycle</label>
                <select className="input" value={form.billingCycle} onChange={(e) => set('billingCycle', e.target.value)}>
                  <option value="">One-time</option>
                  <option value="MONTHLY">Monthly</option>
                  <option value="QUARTERLY">Quarterly</option>
                </select>
              </div>
              <div>
                <label className="label">Next billing date</label>
                <input type="date" className="input" value={form.nextBillingDate} onChange={(e) => set('nextBillingDate', e.target.value)} />
                <div className="text-[11px] text-slate-400 mt-1">{form.billingCycle ? `One bill per ${form.billingCycle === "QUARTERLY" ? "quarter" : "month"}. Blank = the campaign start; moves forward automatically after each bill.` : "A reminder fires when this date arrives."}</div>
              </div>
            </div>
          </div>

          {/* Tax — hidden/forced based on company */}
          <div className="card p-5 space-y-4">
            <div className="text-sm font-semibold text-slate-700">Tax &amp; Discount</div>
            {activeCompany?.gstHidden && (
              <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-700">
                {activeCompany.name}: GST is not applicable. All orders are Non-GST.
              </div>
            )}
            {activeCompany?.gstMandatory && (
              <div className="rounded-lg bg-blue-50 border border-blue-200 px-3 py-2 text-xs text-blue-700">
                {activeCompany.name}: GST is mandatory on all orders (18% or 5%, per client).
              </div>
            )}
            <div className="grid sm:grid-cols-2 gap-4">
              {!activeCompany?.gstHidden && !activeCompany?.gstMandatory && (
                <div>
                  <label className="label">Tax Category</label>
                  <select className="input" value={form.taxCategory} onChange={(e) => set('taxCategory', e.target.value)}>
                    <option value="NON_GST">Non-GST</option>
                    <option value="GST">GST</option>
                  </select>
                </div>
              )}
              {(form.taxCategory === 'GST' || activeCompany?.gstMandatory) && !activeCompany?.gstHidden && (
                <div>
                  <label className="label">Supply Type</label>
                  <select className="input" value={form.interState ? 'inter' : 'intra'} onChange={(e) => set('interState', e.target.value === 'inter')}>
                    <option value="intra">Intra-state (CGST + SGST)</option>
                    <option value="inter">Inter-state (IGST)</option>
                  </select>
                </div>
              )}
              {(form.taxCategory === 'GST' || activeCompany?.gstMandatory) && !activeCompany?.gstHidden && (
                <div>
                  <label className="label">GST rate</label>
                  <select className="input" value={form.gstRate} onChange={(e) => set('gstRate', e.target.value)}>
                    <option value="18">18% (standard)</option>
                    <option value="5">5%</option>
                  </select>
                </div>
              )}
              <div className="flex items-end">
                <label className="flex items-center gap-2 pb-2.5 cursor-pointer">
                  <input type="checkbox" checked={lines.length > 0 && lines.every((l) => l.rentalFree)} onChange={(e) => setLines((ls) => ls.map((l) => ({ ...l, rentalFree: e.target.checked })))} />
                  <span className="text-sm text-slate-700">Rental free of cost <span className="text-xs text-slate-400">(all sites — printing &amp; mounting still charged)</span></span>
                </label>
              </div>
              <div>
                <label className="label">Discount</label>
                <div className="flex gap-2">
                  <select className="input w-20 shrink-0" value={form.discountMode} onChange={(e) => set('discountMode', e.target.value)}>
                    <option value="PCT">%</option>
                    <option value="FLAT">₹</option>
                  </select>
                  {form.discountMode === 'FLAT'
                    ? <input type="number" min="0" className="input" value={form.discountFlat} onChange={(e) => set('discountFlat', e.target.value)} placeholder="Fixed ₹ off" />
                    : <input type="number" min="0" max="100" className="input" value={form.discountPct} onChange={(e) => set('discountPct', e.target.value)} placeholder="%" />}
                </div>
              </div>
              <div>
                <label className="label">Discount Remarks</label>
                <input className="input" value={form.discountRemarks} onChange={(e) => set('discountRemarks', e.target.value)} />
              </div>
            </div>
          </div>

        </div>

        {/* Price summary + the selected client's history */}
        <div className="lg:col-span-1 space-y-4 lg:sticky lg:top-6 lg:self-start">
          <div className="card p-5">
            <div className="text-sm font-semibold text-slate-700 mb-3">Order Summary</div>
            {!quote ? (
              <div className="text-sm text-slate-400 py-6 text-center">Add a site and dates</div>
            ) : (
              <dl className="space-y-2 text-sm">
                <Line k={`Rental (${lines.length} site${lines.length !== 1 ? 's' : ''})`} v={<Money value={quote.rentalSubtotal} />} />
                {quote.printingTotal > 0 && <Line k={form.chargeMode === 'SITE' ? 'Printing (per site)' : form.chargeMode === 'TYPE' ? 'Printing (by media type)' : `Printing (${form.noOfPrints})`} v={<Money value={quote.printingTotal} />} />}
                {quote.mountingTotal > 0 && <Line k="Mounting" v={<Money value={quote.mountingTotal} />} />}
                {quote.addOnTotal > 0 && <Line k="Add-ons" v={<Money value={quote.addOnTotal} />} />}
                {quote.discountAmount > 0 && <Line k={`Discount (${form.discountPct}%)`} v={<span className="text-red-600">−<Money value={quote.discountAmount} /></span>} />}
                <div className="flex justify-between border-t border-slate-200 pt-2"><dt className="text-slate-600 font-medium">Taxable</dt><dd className="font-semibold"><Money value={quote.taxableAmount} /></dd></div>
                {quote.cgst > 0 && <Line k={`CGST ${(Number(form.gstRate) || 18) / 2}%`} v={<Money value={quote.cgst} />} />}
                {quote.sgst > 0 && <Line k={`SGST ${(Number(form.gstRate) || 18) / 2}%`} v={<Money value={quote.sgst} />} />}
                {quote.igst > 0 && <Line k={`IGST ${Number(form.gstRate) || 18}%`} v={<Money value={quote.igst} />} />}
                <div className="flex justify-between border-t border-slate-200 pt-2 mt-2 text-base font-bold text-brand">
                  <span>Grand Total</span><span><Money value={quote.grandTotal} /></span>
                </div>
              </dl>
            )}
            {quotationMode ? (
              <>
                <button className="btn-primary w-full mt-4 flex justify-center items-center gap-1.5" disabled={busy || !quote} onClick={() => openReview('QUOTATION')}>
                  {busy ? 'Saving…' : <><Save size={16} /> Review &amp; Save Quotation</>}
                </button>
                <button className="btn-accent w-full mt-2 flex justify-center items-center gap-1.5" disabled={busy || !quote} onClick={() => openReview('CONFIRMED')}>
                  <CheckCircle size={16} /> Review &amp; Confirm Booking
                </button>
              </>
            ) : (
              <>
                <button className="btn-primary w-full mt-4 flex justify-center items-center gap-1.5" disabled={busy || !quote} onClick={() => openReview('CONFIRMED')}>
                  {busy ? 'Saving…' : <><CheckCircle size={16} /> Review &amp; Confirm Booking</>}
                </button>
                <button className="btn-accent w-full mt-2 flex justify-center items-center gap-1.5" disabled={busy || !quote} onClick={() => openReview('QUOTATION')}>
                  <Save size={16} /> Review &amp; Save Quotation
                </button>
              </>
            )}
            <button type="button" className="btn-ghost w-full mt-2" onClick={() => navigate(-1)}>Cancel</button>
          </div>

          {selectedClient && <ClientHistory client={selectedClient} info={clientInfo} category={clientCategory} />}
        </div>
      </div>

      {review && (
        <BookingReview
          status={review}
          form={form}
          lines={lines}
          addOns={addOns.filter((a) => a.label)}
          quote={quote}
          siteById={siteById}
          client={newClient ? clientForm : selectedClient}
          isNewClient={newClient}
          category={clientCategory}
          company={activeCompany}
          busy={busy}
          error={error}
          onCancel={() => setReview(null)}
          onConfirm={() => submit(review)}
        />
      )}
    </div>
  );
}

// Read-only recap shown before anything is posted. Confirm runs the real submit;
// on success the page navigates away, so the modal only stays up on an error.
function BookingReview({ status, form, lines, addOns, quote, siteById, client, isNewClient, category, company, busy, error, onCancel, onConfirm }) {
  const isBooking = status === 'CONFIRMED';
  return (
    <div className="fixed inset-0 bg-slate-900/50 flex items-start justify-center p-4 z-50 overflow-y-auto">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl my-auto">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-slate-800">Review &amp; {isBooking ? 'Confirm Booking' : 'Save Quotation'}</h2>
            <p className="text-xs text-slate-500">Check everything below — nothing is saved until you confirm.</p>
          </div>
          <button type="button" onClick={onCancel} className="text-slate-400 hover:text-slate-700 text-2xl leading-none">&times;</button>
        </div>

        <div className="p-6 space-y-4 max-h-[65vh] overflow-y-auto">
          <div className="grid sm:grid-cols-2 gap-3 text-sm">
            <RvRow k="Client">
              {client?.company ? <><span className="font-semibold">{client.company}</span>{client?.name ? ` · ${client.name}` : ''}</> : (client?.name || '—')}{client?.phone ? ` · ${client.phone}` : ''}{isNewClient && <span className="badge bg-emerald-100 text-emerald-700 ml-1.5 text-[10px]">New</span>}
            </RvRow>
            <RvRow k="Category">{category?.name || 'Uncategorised'}</RvRow>
            <RvRow k="Company">{company?.name || '—'}</RvRow>
            <RvRow k="Booking type">{form.bookingType === 'LOOSE' ? 'Loose' : 'Regular'}</RvRow>
            <RvRow k="Payment terms">{form.paymentTerms === 'POSTPAID' ? 'Postpaid' : 'Advance'}</RvRow>
            <RvRow k="Tax">{form.taxCategory === 'GST' ? `GST ${Number(form.gstRate) || 18}% · ${form.interState ? 'Inter-state' : 'Intra-state'}` : 'Non-GST'}</RvRow>
            {form.description && <RvRow k="Description" span>{form.description}</RvRow>}
          </div>

          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">Sites ({lines.length})</div>
            <div className="rounded-lg border border-slate-200 overflow-x-auto">
              <table className="w-full text-sm min-w-[440px]">
                <thead className="bg-slate-50 text-slate-500 text-xs">
                  <tr><th className="px-3 py-2 text-left">Site</th><th className="px-3 py-2 text-left">Period</th><th className="px-3 py-2 text-right">Days</th><th className="px-3 py-2 text-right">{form.bookingType === 'LOOSE' ? 'Rate/day' : 'Rate/mo'}</th></tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => {
                    const s = siteById[l.siteId];
                    return (
                      <tr key={i} className="border-t border-slate-100">
                        <td className="px-3 py-2"><span className="font-semibold text-slate-800">{s?.code}</span> <span className="text-slate-400 text-xs">{s?.location}</span></td>
                        <td className="px-3 py-2 text-xs text-slate-600">{dayjs(l.startDate).format('DD MMM YY')} – {dayjs(l.endDate).format('DD MMM YY')}</td>
                        <td className="px-3 py-2 text-right">{billedDays(l.startDate, l.endDate)}</td>
                        <td className="px-3 py-2 text-right">{l.rentalFree ? <span className="text-emerald-600 font-semibold text-xs">Free</span> : <Money value={form.bookingType === 'LOOSE'
                          ? (Number(l.dayRateOverride) || (s?.dayRate > 0 ? s.dayRate : Math.round((s?.monthlyRate || 0) / 30)))
                          : (Number(l.monthlyRateOverride) || s?.monthlyRate || 0)} />}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {addOns.length > 0 && (
            <div className="text-xs text-slate-600 space-y-1">
              <div className="font-semibold uppercase tracking-wide text-slate-500">Add-ons</div>
              {addOns.map((a, i) => <div key={i} className="flex justify-between"><span>{a.label}</span><Money value={Number(a.amount) || 0} /></div>)}
            </div>
          )}

          {quote && (
            <div className="rounded-lg bg-slate-50 border border-slate-200 p-4">
              <dl className="space-y-1.5 text-sm">
                <Line k="Rental" v={<Money value={quote.rentalSubtotal} />} />
                {quote.printingTotal > 0 && <Line k="Printing" v={<Money value={quote.printingTotal} />} />}
                {quote.mountingTotal > 0 && <Line k="Mounting" v={<Money value={quote.mountingTotal} />} />}
                {quote.addOnTotal > 0 && <Line k="Add-ons" v={<Money value={quote.addOnTotal} />} />}
                {quote.discountAmount > 0 && <Line k="Discount" v={<span className="text-red-600">−<Money value={quote.discountAmount} /></span>} />}
                {quote.gstAmount > 0 && <Line k="GST" v={<Money value={quote.gstAmount} />} />}
                <div className="flex justify-between border-t border-slate-300 pt-2 mt-1 text-base font-bold text-brand"><span>Grand Total</span><Money value={quote.grandTotal} /></div>
              </dl>
            </div>
          )}

          {error && <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</div>}
        </div>

        <div className="px-6 py-4 border-t border-slate-200 flex justify-end gap-3">
          <button type="button" className="btn-ghost" disabled={busy} onClick={onCancel}>Back to edit</button>
          <button type="button" className={isBooking ? 'btn-primary' : 'btn-accent'} disabled={busy} onClick={onConfirm}>
            {busy ? 'Saving…' : (isBooking ? 'Confirm Booking' : 'Save Quotation')}
          </button>
        </div>
      </div>
    </div>
  );
}

function RvRow({ k, children, span }) {
  return (
    <div className={span ? 'sm:col-span-2' : ''}>
      <div className="text-[10px] uppercase tracking-wide text-slate-400">{k}</div>
      <div className="text-slate-800 font-medium">{children}</div>
    </div>
  );
}

// Past activity for the client being booked, so the sales user can see standing
// balance and what was booked before without leaving the form.
function ClientHistory({ client, info, category }) {
  const orders = info?.orders || [];
  const recent = orders.slice(0, 5);
  const lifetime = orders.reduce((s, o) => s + (o.grandTotal || 0), 0);
  const balance = info?.balance || 0;

  return (
    <div className="card p-5">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
        <div className="text-sm font-semibold text-slate-700">Client History</div>
        {category
          ? <span className="badge bg-teal-100 text-teal-800">{category.name}</span>
          : <span className="badge bg-slate-100 text-slate-500">Uncategorised</span>}
      </div>
      <div className="text-xs text-slate-500 mb-3">{client.name}{client.company ? ` · ${client.company}` : ''}</div>

      {!info ? (
        <div className="text-sm text-slate-400 py-4 text-center">Loading…</div>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-2 mb-4">
            <Stat label="Orders" value={orders.length} />
            <Stat label="Lifetime" value={<Money value={lifetime} />} />
            <Stat
              label="Balance"
              value={<Money value={balance} />}
              tone={balance > 0 ? 'text-red-600' : 'text-emerald-600'}
            />
          </div>

          {recent.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 p-4 text-center text-xs text-slate-400">
              First booking for this client
            </div>
          ) : (
            <div className="space-y-2">
              <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Recent activity</div>
              {recent.map((o) => (
                <div key={o.id} className="rounded-lg border border-slate-200 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800">{o.orderNo}</span>
                    <span className="text-xs font-medium text-slate-700"><Money value={o.grandTotal} /></span>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="text-[11px] text-slate-500 truncate">
                      {o.items?.map((it) => it.site?.code).filter(Boolean).join(', ') || 'No sites'}
                    </span>
                    <span className="text-[10px] text-slate-400 shrink-0">
                      {dayjs(o.bookingDate || o.createdAt).format('DD MMM YY')}
                    </span>
                  </div>
                  <div className="mt-1.5"><Badge status={o.status} /></div>
                </div>
              ))}
              {orders.length > recent.length && (
                <div className="text-[11px] text-slate-400">+{orders.length - recent.length} older order{orders.length - recent.length === 1 ? '' : 's'}</div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Stat({ label, value, tone }) {
  return (
    <div className="rounded-lg bg-slate-50 p-2">
      <div className="text-[10px] uppercase tracking-wide text-slate-400">{label}</div>
      <div className={`text-sm font-bold truncate ${tone || 'text-slate-800'}`}>{value}</div>
    </div>
  );
}

function Line({ k, v }) {
  return <div className="flex justify-between"><dt className="text-slate-500">{k}</dt><dd className="font-medium text-slate-800">{v}</dd></div>;
}

const DOT = { AVAILABLE: 'bg-emerald-500', BOOKED: 'bg-red-500', TENTATIVE: 'bg-amber-500', HOLD: 'bg-indigo-500', MAINTENANCE: 'bg-slate-400' };

// Compact searchable dropdown for adding sites to the order
export function AddSitePicker({ sites, onPickMultiple }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState(new Set());
  const ref = useRef(null);

  useEffect(() => {
    if (open) { setPicked(new Set()); setQ(''); }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onEsc = (e) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onEsc);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onEsc); };
  }, [open]);

  const needle = q.trim().toLowerCase();
  const matches = sites.filter((s) => !needle || `${s.code} ${s.location} ${s.billName || ''} ${s.zone} ${s.type}`.toLowerCase().includes(needle));
  const shown = matches.slice(0, 60);

  const toggle = (id) => {
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const confirm = () => {
    if (picked.size > 0) onPickMultiple(Array.from(picked));
    setOpen(false);
  };

  const shownWide = matches.slice(0, 120);

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="btn-accent text-sm py-1.5 px-3 flex items-center gap-1">
        <Plus size={16} /> Add sites
      </button>
      {/* A large, roomy dialog so the sites are clearly visible (not a cramped
          dropdown) — search on top, a multi-column grid of site cards below. */}
      {open && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-start justify-center p-4 overflow-y-auto" onMouseDown={() => setOpen(false)}>
          <div ref={ref} className="bg-white rounded-xl shadow-2xl w-full max-w-4xl my-8 flex flex-col max-h-[85vh]" onMouseDown={(e) => e.stopPropagation()}>
            <div className="p-4 border-b border-slate-100 shrink-0 flex items-center gap-3">
              <div className="flex-1">
                <div className="font-bold text-slate-800">Add sites</div>
                <div className="text-xs text-slate-500">{matches.length} available · {picked.size} selected</div>
              </div>
              <input autoFocus className="input py-1.5 text-sm w-64" placeholder="Search code, location, zone or type…"
                value={q} onChange={(e) => setQ(e.target.value)} />
              <button type="button" className="text-slate-400 hover:text-slate-700" onClick={() => setOpen(false)}><X size={20} /></button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              {shownWide.length === 0 ? (
                <div className="px-3 py-16 text-center text-sm text-slate-400">{sites.length === 0 ? 'All sites added' : 'No matching sites'}</div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {shownWide.map((s) => (
                    <label key={s.id} className={`text-left px-3 py-2.5 rounded-lg border flex items-center gap-2.5 cursor-pointer transition ${picked.has(s.id) ? 'border-brand bg-brand/5' : 'border-slate-200 hover:border-slate-300'}`}>
                      <input type="checkbox" checked={picked.has(s.id)} onChange={() => toggle(s.id)} className="shrink-0" />
                      <span className={`h-2.5 w-2.5 rounded-full shrink-0 ${DOT[s.status] || 'bg-slate-400'}`} />
                      <span className="min-w-0">
                        <span className="block font-semibold text-sm text-slate-800">{s.code} <span className="font-normal text-slate-400 text-xs">· {s.zone}</span></span>
                        <span className="block text-xs text-slate-500 break-words">{s.billName || s.location}</span>
                        {s.monthlyRate > 0 && <span className="block text-[11px] text-slate-400">{s.type} · ₹{Number(s.monthlyRate).toLocaleString('en-IN')}/month</span>}
                      </span>
                    </label>
                  ))}
                </div>
              )}
              {matches.length > shownWide.length && (
                <div className="px-1 py-2 text-[11px] text-slate-400">Showing {shownWide.length} of {matches.length} — keep typing to narrow</div>
              )}
            </div>
            <div className="p-3 border-t border-slate-100 bg-slate-50 shrink-0 flex justify-end gap-2">
              <button type="button" className="btn-ghost text-sm" onClick={() => setOpen(false)}>Cancel</button>
              <button type="button" className="btn-primary text-sm" disabled={picked.size === 0} onClick={confirm}>
                Add {picked.size} site{picked.size !== 1 ? 's' : ''}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
