// Copies of staff alerts and a daily booking summary for CRM staff, who follow every customer.
import { db, getSetting, getUserSettings, nowIso, setSetting } from "./db.js";
import { activeClosure, oldClosedBooking } from "./lead-closures.js";
import { fillTemplate, vehicleLabel } from "./templates.js";
import { sendWhatsApp, whatsappStatus } from "./whatsapp.js";
import { workshopOwnerId } from "./workshop.js";
import { appNow } from "./staff-alerts.js";

export const CRM_ALERT_TEMPLATE = {
  name: "crm_staff_alert",
  body: "Hello CRM team, {{1}}. Customer {{2}}, mobile {{3}}, vehicle {{4}}. Details: {{5}}. Assigned CRE: {{6}}. Track this customer here: {{7}}. Akar Tata, Jaipur, Rajasthan",
};

export const CRM_DAILY_TEMPLATE = {
  name: "crm_daily_bookings",
  body: "Hello CRM team, booking update for {{1}}. Total bookings scheduled for today: {{2}}. Confirmed: {{3}}. Awaiting confirmation: {{4}}. Arrived: {{5}}. New bookings made today: {{6}}. Bookings by CRE: {{7}}. Leads closed today: {{8}}. Akar Tata, Jaipur, Rajasthan",
};

const NEW_TEMPLATES = [CRM_ALERT_TEMPLATE, CRM_DAILY_TEMPLATE];
const MAX_ATTEMPTS = 6;
const inFlight = new Set();

function india(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

const line = (value, fallback = "not saved") => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text || fallback;
};

export function crmRecipients() {
  const seen = new Set();
  const creMobiles = new Set(db.prepare("SELECT mobile FROM team_numbers WHERE owner_id = ?").all(workshopOwnerId()).map((row) => row.mobile));
  return db
    .prepare("SELECT id, user_id, whatsapp_mobile FROM users WHERE active = 1 AND role = 'user' AND whatsapp_mobile != '' ORDER BY id")
    .all()
    .filter((row) => {
      // A CRE's own number must never receive copies about other customers.
      if (creMobiles.has(row.whatsapp_mobile) || seen.has(row.whatsapp_mobile)) return false;
      seen.add(row.whatsapp_mobile);
      return true;
    });
}

export function newTemplateApproved(name) {
  const template = NEW_TEMPLATES.find((row) => row.name === name);
  if (!template) return true;
  const status = whatsappStatus();
  if (status.provider === "meta") return getSetting(`metaApproved:${name}`) === "1";
  const rows = db.prepare("SELECT status, body FROM botspace_templates WHERE name = ?").all(name);
  const approved = rows.some((row) => String(row.status).toUpperCase() === "APPROVED" && (!row.body || line(row.body) === line(template.body)));
  if (approved) return true;
  // Local mode only records the message, so the daily update can be tried before connecting WhatsApp.
  return !status.live;
}

export function confirmMetaTemplate(name, approved) {
  if (!NEW_TEMPLATES.some((row) => row.name === name)) return { status: 400, error: "Unknown template" };
  if (whatsappStatus().provider !== "meta") return { status: 409, error: "Sync approved templates from Botspace in Messages" };
  setSetting(`metaApproved:${name}`, approved ? "1" : "0");
  return { ok: true };
}

export function dailyHour(ownerId = workshopOwnerId()) {
  const raw = ownerId ? getUserSettings(ownerId).crmDailyHour : "";
  const value = raw == null || raw === "" ? 19 : Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 23 ? value : 19;
}

function retryWait() {
  const raw = process.env.STAFF_ALERT_RETRY_MS;
  if (raw == null || raw === "") return 5 * 60 * 1000;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function stillRelevant(row) {
  const recipient = crmRecipients().some((item) => item.whatsapp_mobile === row.mobile);
  if (!recipient) return false;
  if (row.kind === "daily") return row.dedupe_key.split(":")[2] === india(appNow()).date;

  const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(row.customer_id || 0);
  if (!customer || activeClosure(customer.id)) return false;
  if (row.kind === "lead") {
    const lead = db.prepare("SELECT * FROM cre_leads WHERE id = ?").get(row.lead_id || 0);
    return Boolean(lead && !lead.closed_at);
  }
  const booking = db.prepare("SELECT * FROM bookings WHERE id = ?").get(row.booking_id || 0);
  if (!booking || !["booked", "confirmed"].includes(booking.status) || booking.closed_at || oldClosedBooking(booking)) return false;
  if ((booking.assigned_team_number_id || null) !== (row.cre_id || null)) return false;
  if ((row.kind === "today" || row.kind === "showup") && (booking.arrival || "waiting") !== "waiting") return false;
  return true;
}

async function deliver(id) {
  if (inFlight.has(id)) return;
  let row = db.prepare("SELECT * FROM crm_alert_log WHERE id = ?").get(id);
  if (!row) return;
  if (!stillRelevant(row)) {
    db.prepare("UPDATE crm_alert_log SET status = 'skipped', error = ?, updated_at = ? WHERE id = ?").run("This alert is no longer needed", nowIso(), id);
    return;
  }
  if (!newTemplateApproved(row.template_name)) return;
  inFlight.add(id);
  try {
    db.prepare("UPDATE crm_alert_log SET status = 'pending', attempts = attempts + 1, updated_at = ? WHERE id = ?").run(nowIso(), id);
    let result;
    try {
      result = await sendWhatsApp({
        mobile: row.mobile,
        body: row.body,
        useTemplate: true,
        templateName: row.template_name,
        templateVariables: JSON.parse(row.variables),
      });
    } catch (error) {
      result = { ok: false, status: "failed", error: error.message || String(error), uncertain: true };
    }
    row = db.prepare("SELECT * FROM crm_alert_log WHERE id = ?").get(id);
    if (!row) return;
    db.prepare("UPDATE crm_alert_log SET status = ?, wa_id = ?, error = ?, attempts = ?, updated_at = ? WHERE id = ?").run(
      result.status,
      result.waId || "",
      result.error || "",
      result.uncertain ? MAX_ATTEMPTS : row.attempts,
      nowIso(),
      id
    );
  } finally {
    inFlight.delete(id);
  }
}

async function queue(entry) {
  const stamp = nowIso();
  const approved = newTemplateApproved(entry.template.name);
  const variables = entry.variables.map((value) => line(value));
  const inserted = db
    .prepare(
      `INSERT OR IGNORE INTO crm_alert_log (
         owner_id, dedupe_key, user_id, user_name, mobile, customer_id, booking_id, lead_id, cre_id, cre_name,
         kind, template_name, body, variables, staff_url, status, error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      entry.ownerId,
      entry.key,
      entry.recipient.id,
      entry.recipient.user_id,
      entry.recipient.whatsapp_mobile,
      entry.customerId || null,
      entry.bookingId || null,
      entry.leadId || null,
      entry.creId || null,
      entry.creName || "",
      entry.kind,
      entry.template.name,
      fillTemplate(entry.template.body, variables),
      JSON.stringify(variables),
      entry.url || "",
      approved ? "pending" : "waiting",
      approved ? "" : `Waiting for approval of ${entry.template.name}`,
      stamp,
      stamp
    );
  if (inserted.changes && approved) await deliver(Number(inserted.lastInsertRowid));
}

const LABELS = {
  booking: "a customer booked a service slot",
  today: "a customer must arrive for service today",
  showup: "the booked time has passed and arrival is not marked",
  lead: "a customer was given to a CRE to call",
};

export async function notifyCrmBooking(booking, customer, kind, template, variables, url) {
  if (!customer || activeClosure(customer.id) || oldClosedBooking(booking)) return;
  const recipients = crmRecipients();
  if (!recipients.length) return;
  if (customer.source === "sample" && whatsappStatus().live) return;
  const creName = booking.assigned_name || "Unassigned";
  const details =
    kind === "booking"
      ? `booked for ${booking.slot_date} at ${booking.slot_time}`
      : kind === "today"
        ? `arriving ${booking.slot_date} at ${booking.slot_time}`
        : `booked for ${booking.slot_date} at ${booking.slot_time}`;
  const dedicated = whatsappStatus().live && newTemplateApproved(CRM_ALERT_TEMPLATE.name);
  let chosen = template;
  let values = [...variables];
  if (dedicated) {
    chosen = CRM_ALERT_TEMPLATE;
    values = [LABELS[kind], customer.name, customer.mobile, vehicleLabel(customer), details, creName, url];
  } else {
    // The approved template stays as it is. Only the CRM copy names the CRE in the customer field.
    values[0] = `${customer.name} (CRE: ${creName})`;
  }
  const owner = kind === "booking" ? `:${booking.assigned_team_number_id || 0}` : "";
  await Promise.all(
    recipients.map((recipient) =>
      queue({
        ownerId: customer.owner_id,
        key: `${kind}:${booking.id}${owner}:${recipient.whatsapp_mobile}`,
        recipient,
        customerId: customer.id,
        bookingId: booking.id,
        creId: booking.assigned_team_number_id,
        creName,
        kind,
        template: chosen,
        variables: values,
        url,
      })
    )
  );
}

export async function notifyCrmLead(customer, lead, cre, url) {
  if (!customer || activeClosure(customer.id)) return;
  if (customer.source === "sample" && whatsappStatus().live) return;
  await Promise.all(
    crmRecipients().map((recipient) =>
      queue({
        ownerId: customer.owner_id,
        key: `lead:${lead.id}:${recipient.whatsapp_mobile}`,
        recipient,
        customerId: customer.id,
        leadId: lead.id,
        creId: cre.id,
        creName: cre.name,
        kind: "lead",
        template: CRM_ALERT_TEMPLATE,
        variables: [LABELS.lead, customer.name, customer.mobile, vehicleLabel(customer), lead.reason || "call the customer", cre.name, url],
        url,
      })
    )
  );
}

export function dailySummary(ownerId, date) {
  const bookings = db
    .prepare(
      `SELECT b.* FROM bookings b JOIN customers c ON c.id = b.customer_id
       WHERE c.owner_id = ? AND b.slot_date = ? AND b.status NOT IN ('cancelled', 'moved')`
    )
    .all(ownerId, date);
  const made = db
    .prepare(
      `SELECT COUNT(*) AS n FROM bookings b JOIN customers c ON c.id = b.customer_id
       WHERE c.owner_id = ? AND b.status != 'moved' AND date(b.created_at, '+330 minutes') = ?`
    )
    .get(ownerId, date).n;
  const closed = db
    .prepare("SELECT COUNT(*) AS n FROM lead_closures WHERE owner_id = ? AND date(closed_at, '+330 minutes') = ?")
    .get(ownerId, date).n;
  const byCre = new Map();
  for (const cre of db.prepare("SELECT id, name FROM team_numbers WHERE owner_id = ? ORDER BY name, id").all(ownerId)) {
    byCre.set(`id:${cre.id}`, { name: cre.name, total: 0, confirmed: 0, called: 0 });
  }
  for (const booking of bookings) {
    const key = booking.assigned_team_number_id ? `id:${booking.assigned_team_number_id}` : `name:${booking.assigned_name || ""}`;
    if (!byCre.has(key)) byCre.set(key, { name: booking.assigned_name || "Unassigned", total: 0, confirmed: 0, called: 0 });
    const group = byCre.get(key);
    group.total += 1;
    if (booking.confirmed_at || booking.status === "confirmed") group.confirmed += 1;
    if (booking.contact_status === "contacted") group.called += 1;
  }
  const groups = [...byCre.values()];
  let breakdown = groups.map((row) => `${line(row.name)} ${row.total} (called ${row.called}, confirmed ${row.confirmed})`).join("; ") || "no bookings";
  // WhatsApp limits the length of a template variable.
  if (breakdown.length > 600) {
    let kept = "";
    let count = 0;
    for (const part of groups.map((row) => `${line(row.name)} ${row.total} (called ${row.called}, confirmed ${row.confirmed})`)) {
      if ((kept + part).length > 540) break;
      kept += (kept ? "; " : "") + part;
      count += 1;
    }
    breakdown = `${kept}; ${groups.length - count} more CREs in the app`;
  }
  const variables = [
    date,
    bookings.length,
    bookings.filter((row) => row.confirmed_at || row.status === "confirmed").length,
    bookings.filter((row) => row.status === "booked" && !row.confirmed_at && (row.arrival || "waiting") === "waiting").length,
    bookings.filter((row) => row.arrival === "arrived").length,
    made,
    breakdown,
    closed,
  ].map(String);
  return { date, variables, body: fillTemplate(CRM_DAILY_TEMPLATE.body, variables), total: bookings.length };
}

let dailyRunning = false;
export async function processCrmDaily(now = new Date()) {
  if (dailyRunning) return;
  dailyRunning = true;
  try {
    const ownerId = workshopOwnerId();
    if (!ownerId) return;
    const current = india(now);
    if (current.hour < dailyHour(ownerId)) return;
    if (!newTemplateApproved(CRM_DAILY_TEMPLATE.name)) return;
    const recipients = crmRecipients().filter(
      (recipient) => !db.prepare("SELECT 1 FROM crm_alert_log WHERE dedupe_key = ?").get(`daily:${ownerId}:${current.date}:${recipient.whatsapp_mobile}`)
    );
    if (!recipients.length) return;
    const summary = dailySummary(ownerId, current.date);
    await Promise.all(
      recipients.map((recipient) =>
        queue({
          ownerId,
          key: `daily:${ownerId}:${current.date}:${recipient.whatsapp_mobile}`,
          recipient,
          kind: "daily",
          template: CRM_DAILY_TEMPLATE,
          variables: summary.variables,
        })
      )
    );
  } finally {
    dailyRunning = false;
  }
}

export async function retryCrmAlerts() {
  const rows = db.prepare("SELECT * FROM crm_alert_log WHERE status IN ('failed', 'waiting') AND attempts < ? ORDER BY id").all(MAX_ATTEMPTS);
  const work = [];
  for (const row of rows) {
    if (inFlight.has(row.id)) continue;
    if (!stillRelevant(row)) {
      db.prepare("UPDATE crm_alert_log SET status = 'skipped', error = ?, updated_at = ? WHERE id = ?").run("This alert is no longer needed", nowIso(), row.id);
      continue;
    }
    if (!newTemplateApproved(row.template_name)) continue;
    if (row.status === "failed" && Date.now() - Date.parse(row.updated_at) < retryWait()) continue;
    work.push(deliver(row.id));
  }
  await Promise.all(work);
}

export function noteCrmDeliveryFailure(waId, reason) {
  if (!waId) return;
  db.prepare("UPDATE crm_alert_log SET status = 'failed', error = ?, updated_at = ? WHERE wa_id = ? AND status != 'failed'").run(reason, nowIso(), waId);
}

export function crmAlertOverview() {
  const ownerId = workshopOwnerId();
  const status = whatsappStatus();
  return {
    dailyHour: dailyHour(ownerId),
    provider: status.provider,
    templates: NEW_TEMPLATES.map((template) => ({
      ...template,
      approved:
        status.provider === "meta"
          ? getSetting(`metaApproved:${template.name}`) === "1"
          : Boolean(
              db
                .prepare("SELECT status, body FROM botspace_templates WHERE name = ?")
                .all(template.name)
                .some((row) => String(row.status).toUpperCase() === "APPROVED" && (!row.body || line(row.body) === line(template.body)))
            ),
    })),
    log: db
      .prepare(
        `SELECT a.id, a.user_name AS userName, a.mobile, a.kind, a.template_name AS templateName, a.body, a.status, a.error,
                a.created_at AS createdAt, c.name AS customerName
         FROM crm_alert_log a LEFT JOIN customers c ON c.id = a.customer_id
         WHERE a.owner_id = ? ORDER BY a.id DESC LIMIT 20`
      )
      .all(ownerId),
  };
}
