require('dotenv').config();
const path   = require('path');
const fs     = require('fs');
const crypto = require('crypto');
const express  = require('express');
const sgMail   = require('@sendgrid/mail');
const twilio   = require('twilio');

sgMail.setApiKey(process.env.SENDGRID_API_KEY);

// ── File paths ──
const LEADS_FILE     = path.join(__dirname, 'leads.json');
const STATUS_FILE    = path.join(__dirname, 'statuses.json');
const CUSTOMERS_FILE = path.join(__dirname, 'customers.json');
const PRICING_FILE   = path.join(__dirname, 'pricing-config.json');

// ── JSON helpers ──
function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function readLeads()     { return fs.existsSync(LEADS_FILE) ? readJSON(LEADS_FILE, []) : []; }
function readStatuses()  { return readJSON(STATUS_FILE, {}); }
function readCustomers() { return readJSON(CUSTOMERS_FILE, []); }
function readPricing()   {
  return readJSON(PRICING_FILE, {
    baseRatePerMile: 6.50, fuelSurcharge: 45,
    weightSurcharges: { under5000: 0, '5000to10000': 45, '10000to20000': 85, '20000to26000': 135, over26000: 200 },
    priceDisplayMode: 'range', priceRangePercent: 10,
  });
}

function saveLead(lead) {
  const leads = readLeads();
  leads.unshift(lead);
  writeJSON(LEADS_FILE, leads);
}

// ── Weight string → tier key ──
function weightToTier(w) {
  if (!w) return 'under5000';
  w = w.toLowerCase();
  if (w.includes('under'))                              return 'under5000';
  if (w.includes('5,000') && w.includes('10,000'))     return '5000to10000';
  if (w.includes('10,000') && w.includes('20,000'))    return '10000to20000';
  if (w.includes('20,000') && w.includes('26,000'))    return '20000to26000';
  if (w.includes('over') || w.startsWith('over'))      return 'over26000';
  return 'under5000';
}

// ── Google Maps distance ──
async function getDistanceMiles(pickup, delivery) {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) { console.log('[DISTANCE] GOOGLE_MAPS_API_KEY not set — skipping.'); return null; }
  try {
    const url = `https://maps.googleapis.com/maps/api/distancematrix/json` +
      `?origins=${encodeURIComponent(pickup)}` +
      `&destinations=${encodeURIComponent(delivery)}` +
      `&mode=driving&key=${key}`;
    const res  = await fetch(url);
    const data = await res.json();
    const el   = data?.rows?.[0]?.elements?.[0];
    if (el?.status !== 'OK') { console.error('[DISTANCE] API status:', el?.status); return null; }
    return Math.round(el.distance.value / 1609.34);
  } catch (err) {
    console.error('[DISTANCE] Failed:', err.message);
    return null;
  }
}

// ── Pricing engine ──
function calculatePrice(miles, weightStr, isExisting, selectedCompany) {
  if (miles == null) return null;
  const config    = readPricing();
  const customers = readCustomers();
  const tier      = weightToTier(weightStr);

  let ratePerMile   = config.baseRatePerMile;
  let fuelSurcharge = config.fuelSurcharge;

  if (isExisting && selectedCompany) {
    const cust = customers.find(c => c.companyName === selectedCompany && c.active !== false);
    if (cust) {
      if (cust.ratePerMile != null && cust.ratePerMile !== '') ratePerMile   = Number(cust.ratePerMile);
      if (cust.fuelSurcharge != null && cust.fuelSurcharge !== '') fuelSurcharge = Number(cust.fuelSurcharge);
    }
  }

  const weightSurcharge = config.weightSurcharges[tier] ?? 0;
  const total           = miles * ratePerMile + weightSurcharge + fuelSurcharge;
  const pct             = (config.priceRangePercent || 10) / 100;

  if (config.priceDisplayMode === 'exact') {
    return { exact: Math.round(total), miles, ratePerMile, weightSurcharge, fuelSurcharge, tier };
  }
  return {
    low:  Math.round(total * (1 - pct) / 10) * 10,
    high: Math.round(total * (1 + pct) / 10) * 10,
    miles, ratePerMile, weightSurcharge, fuelSurcharge, tier,
  };
}

// ── Price block for owner email ──
function priceBlock(price, isExisting, selectedCompany) {
  if (!price) return '\n(Distance unavailable — no price estimate generated)\n';
  const line = '─'.repeat(33);
  const custLine = isExisting && selectedCompany
    ? `Customer: ${selectedCompany} ✅ Returning Customer\nCustom rate: $${Number(price.ratePerMile).toFixed(2)}/mile`
    : 'Customer: NEW ⭐ Standard rates applied';
  const totalLine = price.exact != null
    ? `ESTIMATED TOTAL: $${price.exact.toLocaleString()}`
    : `ESTIMATED TOTAL: $${price.low.toLocaleString()} - $${price.high.toLocaleString()}`;
  return (
    `\n${line}\n` +
    `💰 PRICE ESTIMATE\n${line}\n` +
    `${custLine}\n\n` +
    `Distance: ${price.miles} miles\n` +
    `Rate: $${Number(price.ratePerMile).toFixed(2)}/mile\n` +
    `Weight surcharge (${price.tier}): $${price.weightSurcharge}\n` +
    `Fuel surcharge: $${price.fuelSurcharge}\n` +
    `${line}\n${totalLine}\n${line}\n` +
    `Estimate for reference only.\n` +
    `Final price confirmed by dispatcher.\n`
  );
}

// ── Express app ──
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const FROM_EMAIL = 'dispatch@riosaiautomations.com';

function fromAddr(name) { return { name, email: FROM_EMAIL }; }

async function sendEmail({ from, replyTo, to, subject, text }) {
  await sgMail.send({
    from,
    replyTo,
    to,
    subject,
    text,
  });
}

const twilioReady =
  process.env.TWILIO_ACCOUNT_SID &&
  process.env.TWILIO_AUTH_TOKEN &&
  process.env.TWILIO_PHONE_NUMBER &&
  !['FILL-IN-LATER'].includes(process.env.TWILIO_ACCOUNT_SID);

const twilioClient = twilioReady
  ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN)
  : null;

// ── Pages ──
app.get('/',          (req, res) => res.sendFile(path.join(__dirname, 'lead-form.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'dashboard.html')));
app.get('/settings',  (req, res) => res.sendFile(path.join(__dirname, 'settings.html')));

// ── Lead routes ──
app.get('/api/leads', (req, res) => res.json(readLeads()));

app.post('/api/save-status', (req, res) => {
  const { key, status } = req.body;
  if (!key || !status) return res.status(400).json({ error: 'Missing key or status' });
  const all = readStatuses();
  all[key] = status;
  writeJSON(STATUS_FILE, all);
  res.json({ success: true });
});

// ── Customer routes ──
app.get('/api/customers', (req, res) => res.json(readCustomers()));

app.post('/api/customers', (req, res) => {
  const customers = readCustomers();
  const customer  = { id: crypto.randomUUID(), ...req.body, active: req.body.active !== false, createdAt: new Date().toISOString() };
  customers.push(customer);
  writeJSON(CUSTOMERS_FILE, customers);
  res.json(customer);
});

app.put('/api/customers/:id', (req, res) => {
  const customers = readCustomers();
  const idx = customers.findIndex(c => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  customers[idx] = { ...customers[idx], ...req.body, id: req.params.id };
  writeJSON(CUSTOMERS_FILE, customers);
  res.json(customers[idx]);
});

app.delete('/api/customers/:id', (req, res) => {
  const customers = readCustomers();
  const filtered  = customers.filter(c => c.id !== req.params.id);
  if (filtered.length === customers.length) return res.status(404).json({ error: 'Not found' });
  writeJSON(CUSTOMERS_FILE, filtered);
  res.json({ success: true });
});

// ── Pricing config routes ──
app.get('/api/pricing-config',  (req, res) => res.json(readPricing()));
app.post('/api/pricing-config', (req, res) => { writeJSON(PRICING_FILE, req.body); res.json({ success: true }); });

// ── Submit lead ──
app.post('/submit-lead', async (req, res) => {
  const {
    firstName, lastName, email, phone,
    pickupLocation, deliveryLocation, loadType,
    estimatedWeight, dateNeeded, specialInstructions,
    isExistingCustomer, selectedCompany,
  } = req.body;

  const companyName = process.env.COMPANY_NAME || 'Our Team';
  const ownerEmail  = process.env.OWNER_EMAIL;
  const ownerPhone  = process.env.OWNER_PHONE;
  const isExisting  = isExistingCustomer === true || isExistingCustomer === 'true';
  const now = new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' });

  console.log(`\n--- New load request at ${now} ---`);
  console.log(`Customer: ${firstName} ${lastName} | ${email} | ${phone}`);
  console.log(`Load: ${loadType} | ${pickupLocation} → ${deliveryLocation} | ${estimatedWeight} | ${dateNeeded}`);
  console.log(`Existing: ${isExisting} | Company: ${selectedCompany || 'N/A'}`);

  saveLead({
    firstName, lastName, email, phone,
    pickupLocation, deliveryLocation, loadType,
    estimatedWeight, dateNeeded,
    specialInstructions: specialInstructions || '',
    isExistingCustomer: isExisting,
    selectedCompany: selectedCompany || null,
    estimatedMiles: null,
    priceEstimate: null,
    rateApplied: null,
    timestamp: now,
  });

  res.status(200).json({ success: true });

  // Distance + pricing (non-blocking, runs after response sent)
  let miles = null;
  let price = null;
  try {
    miles = await getDistanceMiles(pickupLocation, deliveryLocation);
    price = calculatePrice(miles, estimatedWeight, isExisting, selectedCompany);
    if (price) console.log(`[PRICING] ${miles} mi | $${price.low ?? price.exact}–$${price.high ?? price.exact}`);
  } catch (err) {
    console.error('[PRICING]', err.message);
  }

  // 1. Welcome email to customer
  try {
    console.log('[1/4] Sending welcome email...');
    await sendEmail({
      from: fromAddr(companyName),
      replyTo: FROM_EMAIL,
      to: email,
      subject: `Load request received — ${companyName}`,
      text:
        `Hi ${firstName},\n\n` +
        `Thanks for reaching out to ${companyName}. We received your load request for ${loadType} ` +
        `from ${pickupLocation} to ${deliveryLocation} on ${dateNeeded}. ` +
        `Estimated weight: ${estimatedWeight}.\n\n` +
        `Our dispatcher will contact you within 60 seconds to confirm availability and pricing. ` +
        `We look forward to moving your load.\n\n` +
        `— ${companyName} Dispatch`,
    });
    console.log('[1/4] Welcome email sent.');
  } catch (err) { console.error('[1/4] Welcome email failed:', err.message); }

  // 2. Customer SMS
  try {
    if (twilioClient) {
      console.log('[2/4] Sending customer SMS...');
      await twilioClient.messages.create({
        body:
          `Hi ${firstName}, ${companyName} here. ` +
          `Load request received — ${loadType} from ${pickupLocation} to ${deliveryLocation} on ${dateNeeded}. ` +
          `Dispatcher calling within 60 seconds.`,
        from: process.env.TWILIO_PHONE_NUMBER,
        to: phone,
      });
      console.log('[2/4] Customer SMS sent.');
    } else { console.log('[2/4] Customer SMS skipped.'); }
  } catch (err) { console.error('[2/4] Customer SMS failed:', err.message); }

  // 3. Owner notification email
  try {
    console.log('[3/4] Sending owner email...');
    await sendEmail({
      from: fromAddr(companyName),
      replyTo: email,
      to: ownerEmail,
      subject: `New load request — ${firstName} ${lastName} — ${companyName}`,
      text:
        `NEW LOAD REQUEST\n\n` +
        `Customer:             ${firstName} ${lastName}\n` +
        `Phone:                ${phone}\n` +
        `Email:                ${email}\n\n` +
        `Load Type:            ${loadType}\n` +
        `Pickup:               ${pickupLocation}\n` +
        `Delivery:             ${deliveryLocation}\n` +
        `Weight:               ${estimatedWeight}\n` +
        `Date Needed:          ${dateNeeded}\n` +
        `Special Instructions: ${specialInstructions || 'None'}\n\n` +
        `Submitted:            ${now}` +
        priceBlock(price, isExisting, selectedCompany),
    });
    console.log('[3/4] Owner email sent.');
  } catch (err) { console.error('[3/4] Owner email failed:', err.message); }

  // 4. Owner SMS
  try {
    if (twilioClient && ownerPhone) {
      console.log('[4/4] Sending owner SMS...');
      const existLine = isExisting && selectedCompany ? `\n✅ ${selectedCompany}` : '';
      const priceLine = price
        ? (price.exact != null
            ? `\n💰 Est: $${price.exact.toLocaleString()}`
            : `\n💰 Est: $${price.low.toLocaleString()}-$${price.high.toLocaleString()}`)
        : '';
      const sms =
        `🚛 NEW LOAD REQUEST\n` +
        `${firstName} ${lastName} — ${phone}\n` +
        `From: ${pickupLocation}\n` +
        `To: ${deliveryLocation}\n` +
        `Load: ${loadType} — ${estimatedWeight}\n` +
        `Date: ${dateNeeded}` +
        existLine + priceLine +
        `\nCheck email for full details.`;
      await twilioClient.messages.create({
        body: sms.slice(0, 320),
        from: process.env.TWILIO_PHONE_NUMBER,
        to: ownerPhone,
      });
      console.log('[4/4] Owner SMS sent.');
    } else { console.log('[4/4] Owner SMS skipped — OWNER_PHONE not set or Twilio not configured.'); }
  } catch (err) { console.error('[4/4] Owner SMS failed:', err.message); }
});

// ── Daily summary ──
function scheduleDailySummary() {
  const timeStr = process.env.DAILY_SUMMARY_TIME || '18:00';
  const [targetHour, targetMin] = timeStr.split(':').map(Number);

  function msUntilNext() {
    const now  = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const next = new Date(now);
    next.setHours(targetHour, targetMin, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    return next - now;
  }

  function sendDailySummary() {
    const companyName = process.env.COMPANY_NAME || 'Our Team';
    const ownerEmail  = process.env.OWNER_EMAIL;
    const now         = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const todayStr    = now.toLocaleDateString('en-US', { timeZone: 'America/Chicago' });
    const twoHrsAgo   = new Date(now.getTime() - 2 * 60 * 60 * 1000);

    const leads    = readLeads();
    const statuses = readStatuses();
    const today    = leads.filter(l => l.timestamp && l.timestamp.startsWith(todayStr));

    const counts = { 'new-request': 0, 'dispatcher-notified': 0, 'load-confirmed': 0, 'in-transit': 0, delivered: 0, cancelled: 0 };
    const followUp = [];

    today.forEach(lead => {
      const key    = `${lead.email}__${lead.timestamp}`;
      const status = statuses[key] || 'new-request';
      counts[status] = (counts[status] || 0) + 1;
      if (status === 'new-request') {
        const sub = new Date(lead.timestamp);
        if (!isNaN(sub) && sub < twoHrsAgo) {
          followUp.push(`  - ${lead.firstName} ${lead.lastName} (${lead.phone}) — submitted ${lead.timestamp}`);
        }
      }
    });

    const followSection = followUp.length
      ? `\n⚠️  NEEDS FOLLOW UP (New Request > 2 hours):\n${followUp.join('\n')}\n`
      : '\n✅  No overdue requests today.\n';

    const body =
      `Daily Dispatch Summary — ${companyName}\nDate: ${todayStr}\n\n` +
      `Total Load Requests Today: ${today.length}\n\n` +
      `--- Status Breakdown ---\n` +
      `New Request:         ${counts['new-request']}\n` +
      `Dispatcher Notified: ${counts['dispatcher-notified']}\n` +
      `Load Confirmed:      ${counts['load-confirmed']}\n` +
      `In Transit:          ${counts['in-transit']}\n` +
      `Delivered:           ${counts['delivered']}\n` +
      `Cancelled:           ${counts['cancelled']}\n` +
      followSection;

    sendEmail({
      from: fromAddr(companyName),
      replyTo: FROM_EMAIL,
      to: ownerEmail,
      subject: `Daily dispatch summary — ${companyName} — ${todayStr}`,
      text: body,
    }).then(() => console.log(`[DAILY SUMMARY] Sent for ${todayStr}`))
      .catch(err => console.error('[DAILY SUMMARY] Failed:', err.message));

    setTimeout(() => { sendDailySummary(); }, msUntilNext() + 60000);
  }

  setTimeout(sendDailySummary, msUntilNext());
  console.log(`[DAILY SUMMARY] Scheduled for ${timeStr} CT each day.`);
}

scheduleDailySummary();

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Speed-to-Lead server running on port ${PORT}`));
