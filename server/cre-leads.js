// Customers the admin gives to a CRE. The CRE gets a WhatsApp with a link that works without a login.
import { randomBytes } from "node:crypto";
import { addDaysIso, todayIso } from "./csv.js";
import { db, getSetting, getUserSettings, nowIso } from "./db.js";
import { activeBookingFor, alertCre, CRE_LEAD_TEMPLATE, creAlertFor, giveBookingTo, latestBookingFor, pickFairCre, sendCreLead, skipCreLeadWhatsApp, teamCre, vehicleLabel } from "./staff-alerts.js";
import { activeClosure, CLOSED_MESSAGE } from "./lead-closures.js";
import { whatsappStatus } from "./whatsapp.js";

const LINK_DAYS = 30;
const RESULTS = { contacted: "talked", not_contacted: "no_answer" };
const inFlight = new Set();

const openLead = (customerId) => db.prepare("SELECT * FROM cre_leads WHERE customer_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1").get(customerId);
const waitingBooking = (customerId) => {
  const booking = activeBookingFor(customerId);
  return booking && (booking.arrival || "waiting") === "waiting" ? booking : null;
};

export function closeLeads(customerId) {
  db.prepare("UPDATE cre_leads SET closed_at = ? WHERE customer_id = ? AND closed_at IS NULL").run(nowIso(), customerId);
}

export function assignedCre(customer) {
  return customer.assigned_cre ? db.prepare("SELECT * FROM team_numbers WHERE id = ?").get(customer.assigned_cre) : undefined;
}

// What the desk shows next to the CRE's name: did the WhatsApp go, and what came of the call.
export function creStatus(customer) {
  const cre = assignedCre(customer);
  if (!cre) return null;
  const alert = creAlertFor(customer.id, cre.id);
  const lead = openLead(customer.id);
  return {
    id: cre.id,
    name: cre.name,
    alert: alert ? { status: alert.status, error: alert.error || "", at: alert.created_at } : null,
    result: lead?.result || "",
    note: lead?.note || "",
    resultAt: lead?.result_at || "",
  };
}

export const CRE_LEAD_UNAPPROVED =
  "The WhatsApp template staff_lead_assigned is not approved yet. The customer is assigned on the desk.";

// Live WhatsApp may use staff_lead_assigned only after it is known to be approved.
export function creLeadTemplateReady() {
  const status = whatsappStatus();
  if (!status.live) return true;
  if (status.provider === "meta") return getSetting(`metaApproved:${CRE_LEAD_TEMPLATE.name}`) === "1";
  return db
    .prepare("SELECT status FROM botspace_templates WHERE name = ?")
    .all(CRE_LEAD_TEMPLATE.name)
    .some((row) => String(row.status).toUpperCase() === "APPROVED");
}

function currentCre(customer) {
  return teamCre(customer.assigned_cre);
}

function bookingCre(customerId) {
  const booking = latestBookingFor(customerId);
  return booking?.assigned_team_number_id ? teamCre(booking.assigned_team_number_id) : undefined;
}

// A WhatsApp reply assigns a CRE at once. An existing CRE is kept. No booking is required.
export async function assignAfterWhatsAppReply(customer) {
  const existing = currentCre(customer);
  if (existing) return { ok: true, kept: true, creId: existing.id };
  const booked = bookingCre(customer.id);
  if (booked) {
    db.prepare("UPDATE customers SET assigned_cre = ?, assigned_to = NULL WHERE id = ?").run(booked.id, customer.id);
    return { ok: true, kept: true, creId: booked.id };
  }
  const chosen = pickFairCre();
  if (!chosen) return { ok: false, assigned: false, error: "No CRE is saved in the team numbers" };
  const waiting = waitingBooking(customer.id);
  return giveToCre(customer, chosen.id, {
    by: "whatsapp",
    reason: "Customer replied on WhatsApp",
    deskOnly: !waiting && !creLeadTemplateReady(),
  });
}

// The customer already has a booking: that CRE takes it over and gets the usual booking WhatsApp.
// No booking yet: the CRE gets a "call this customer" WhatsApp with its own link.
export async function giveToCre(customer, creId, { by = "", reason = "", deskOnly = false } = {}) {
  const cre = db.prepare("SELECT * FROM team_numbers WHERE id = ? AND owner_id = ?").get(Number(creId), customer.owner_id);
  if (!cre) return { error: "That CRE is not in the team numbers", status: 400 };
  if (activeClosure(customer.id)) {
    // Keep the new owner for the next service without sending a call alert now.
    db.prepare("UPDATE customers SET assigned_cre = ?, assigned_to = NULL WHERE id = ?").run(cre.id, customer.id);
    return { ok: true, closed: true, sent: false, about: "lead" };
  }
  if (inFlight.has(customer.id)) return { error: "This customer is being given to a CRE. Try again in a moment.", status: 409 };
  inFlight.add(customer.id);
  try {
    let lead = openLead(customer.id);
    if (lead && lead.team_number_id !== cre.id) {
      closeLeads(customer.id);
      lead = undefined;
    }
    db.prepare("UPDATE customers SET assigned_cre = ?, assigned_to = NULL WHERE id = ?").run(cre.id, customer.id);
    const booking = waitingBooking(customer.id);
    if (booking) return { ok: true, about: "booking", ...(await alertCre(giveBookingTo(booking.id, cre), cre)) };
    if (lead && ["sent", "recorded"].includes(creAlertFor(customer.id, cre.id)?.status)) return { ok: true, about: "lead", alreadySent: true, sent: true };
    if (!lead) {
      db.prepare(
        "INSERT INTO cre_leads (customer_id, team_number_id, cre_name, cre_mobile, token, reason, assigned_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(customer.id, cre.id, cre.name, cre.mobile, randomBytes(16).toString("hex"), reason, by, nowIso());
      lead = openLead(customer.id);
    }
    if (deskOnly) {
      return { ok: true, about: "lead", templateName: CRE_LEAD_TEMPLATE.name, ...(await skipCreLeadWhatsApp(customer, lead, cre, CRE_LEAD_UNAPPROVED)) };
    }
    return { ok: true, about: "lead", templateName: CRE_LEAD_TEMPLATE.name, ...(await sendCreLead(customer, lead, cre)) };
  } finally {
    inFlight.delete(customer.id);
  }
}

function leadByToken(token) {
  const since = new Date(Date.now() - LINK_DAYS * 86400000).toISOString();
  return db.prepare("SELECT * FROM cre_leads WHERE token = ? AND created_at >= ?").get(String(token || ""), since);
}

export function leadPage(token, { dueDateFor, bookingLink }) {
  const lead = leadByToken(token);
  const customer = lead && db.prepare("SELECT * FROM customers WHERE id = ?").get(lead.customer_id);
  if (!customer) return null;
  const settings = getUserSettings(customer.owner_id);
  const closed = Boolean(lead.closed_at);
  const booking = activeBookingFor(customer.id);
  return {
    kind: "lead",
    closed,
    dealership: settings.dealership,
    // Given to someone else since: this link stops showing the number and the messages.
    customer: { name: customer.name, mobile: closed ? "" : customer.mobile || "", vehicle: vehicleLabel(customer), dueDate: closed ? "" : dueDateFor(customer, Number(settings.serviceIntervalDays || 180)) || "" },
    lead: { creName: lead.cre_name, reason: lead.reason, result: lead.result, note: lead.note, resultAt: lead.result_at || "" },
    deskNote: closed ? "" : customer.note || "",
    messages: closed
      ? []
      : db
          .prepare("SELECT body, created_at FROM messages WHERE customer_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 3")
          .all(customer.id)
          .reverse()
          .map((row) => ({ body: row.body, at: row.created_at })),
    booking: booking && !closed ? { date: booking.slot_date, time: booking.slot_time } : null,
    bookingUrl: booking || closed ? "" : bookingLink(customer),
  };
}

export function saveLeadResult(token, body) {
  const lead = leadByToken(token);
  if (!lead) return { error: "This staff link is not valid", status: 404 };
  if (activeClosure(lead.customer_id)) return { error: CLOSED_MESSAGE, status: 409 };
  if (lead.closed_at) return { error: "This customer was given to someone else", status: 409 };
  const result = String(body.mark || "");
  if (!RESULTS[result]) return { error: "Mark contacted or not_contacted", status: 400 };
  const note = String(body.note || "").trim().slice(0, 500);
  const stamp = nowIso();
  db.prepare("UPDATE cre_leads SET result = ?, note = ?, result_at = ? WHERE id = ?").run(result, note, stamp, lead.id);
  db.prepare("UPDATE customers SET snooze_until = ? WHERE id = ?").run(result === "contacted" ? null : addDaysIso(todayIso(), 1), lead.customer_id);
  // The desk sees it in the customer's history with every other call.
  db.prepare("INSERT INTO call_logs (customer_id, user_id, user_name, result, note, created_at) VALUES (?, NULL, ?, ?, ?, ?)").run(
    lead.customer_id,
    lead.cre_name,
    RESULTS[result],
    note,
    stamp
  );
  return { ok: true };
}

export function creLeadFigures(ownerId, first, last = "9999-12-31") {
  const rows = db
    .prepare(
      `SELECT l.*, EXISTS (
           SELECT 1 FROM bookings b WHERE b.customer_id = l.customer_id AND b.created_at >= l.created_at
             AND (l.closed_at IS NULL OR b.created_at <= l.closed_at)
         ) AS booked
       FROM cre_leads l JOIN customers c ON c.id = l.customer_id
       WHERE c.owner_id = ? AND date(l.created_at, '+330 minutes') BETWEEN ? AND ?`
    )
    .all(ownerId, first, last);
  const people = new Map();
  for (const row of rows) {
    const key = `${row.team_number_id}:${row.team_number_id ? "" : row.cre_mobile}`;
    if (!people.has(key)) people.set(key, { id: row.team_number_id, name: row.cre_name, given: 0, called: 0, notReached: 0, notMarked: 0, booked: 0 });
    const person = people.get(key);
    person.given += 1;
    person[row.result === "contacted" ? "called" : row.result === "not_contacted" ? "notReached" : "notMarked"] += 1;
    person.booked += row.booked;
  }
  return [...people.values()].sort((a, b) => b.given - a.given);
}
