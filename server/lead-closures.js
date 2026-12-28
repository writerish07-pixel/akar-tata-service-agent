// A lead closed by staff stays closed until the next service cycle begins.
import { addDaysIso, parseDate, toIso, todayIso } from "./csv.js";
import { db, getUserSettings, nowIso, transaction } from "./db.js";

export const CLOSE_REASONS = [
  "Serviced elsewhere",
  "Customer declined service",
  "Could not reach the customer",
  "Sold the car",
  "Wrong number",
  "Other",
];

const validDate = (value) => {
  const parsed = parseDate(value);
  return parsed ? toIso(parsed) : "";
};

export function latestClosure(customerId) {
  if (!customerId) return undefined;
  return db.prepare("SELECT * FROM lead_closures WHERE customer_id = ? ORDER BY id DESC LIMIT 1").get(customerId);
}

export function activeClosure(customerId, today = todayIso()) {
  const closure = latestClosure(customerId);
  return closure && today < closure.resume_on ? closure : undefined;
}

export const CLOSED_MESSAGE = "This lead is closed. Follow-up starts again for the next service.";

export function nextServicePlan(customer, today = todayIso()) {
  const settings = getUserSettings(customer.owner_id);
  const configured = Number(settings.serviceIntervalDays);
  const interval = Number.isFinite(configured) && configured >= 1 ? configured : 180;
  const last = validDate(customer.last_service);
  const previousDue = validDate(customer.next_service) || (last ? addDaysIso(last, interval) : "");
  // Skip the current service: count one interval from its due date, or from today when it is already overdue.
  const base = previousDue && previousDue > today ? previousDue : today;
  const nextService = addDaysIso(base, interval);
  const windowDays = Math.max(7, Number(settings.reminderWindowDays || 30));
  const leadDays = Math.min(windowDays, Math.max(0, interval - 1));
  let resumeOn = addDaysIso(nextService, -leadDays);
  if (resumeOn <= today) resumeOn = addDaysIso(today, 1);
  return { previousDue, nextService, resumeOn, interval };
}

export function publicClosure(row, today = todayIso()) {
  if (!row) return null;
  return {
    id: row.id,
    customerId: row.customer_id,
    name: row.customer_name,
    vehicle: row.vehicle,
    reason: row.reason,
    note: row.note,
    by: row.closed_by,
    role: row.closed_by_role,
    creId: row.cre_id,
    cre: row.cre_name,
    previousDue: row.previous_due,
    nextService: row.next_service,
    resumeOn: row.resume_on,
    at: row.closed_at,
    active: today < row.resume_on,
  };
}

export function closureHistory(customerId) {
  return db.prepare("SELECT * FROM lead_closures WHERE customer_id = ? ORDER BY id DESC").all(customerId).map((row) => publicClosure(row));
}

export function closeLead(customerId, user, body = {}) {
  if (!user || !["admin", "user", "cre"].includes(user.role)) return { status: 403, error: "CRM access is required" };
  if (body.reason != null && typeof body.reason !== "string") return { status: 400, error: "Choose or write a reason for closing this lead" };
  if (body.note != null && typeof body.note !== "string") return { status: 400, error: "The note is not valid" };
  const reason = String(body.reason || "").trim();
  const note = String(body.note || "").trim();
  if (!reason) return { status: 400, error: "Choose or write a reason for closing this lead" };
  if (reason === "Other" && !note) return { status: 400, error: "Write the reason for closing this lead" };
  if (reason.length > 200 || note.length > 500) return { status: 400, error: "The reason or note is too long" };

  return transaction(() => {
    const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(Number(customerId));
    if (!customer) return { status: 404, error: "Customer not found" };
    const today = todayIso();
    if (activeClosure(customer.id, today)) return { status: 409, error: CLOSED_MESSAGE };
    const plan = nextServicePlan(customer, today);
    const stamp = nowIso();
    const lastBooking = db.prepare("SELECT * FROM bookings WHERE customer_id = ? ORDER BY id DESC LIMIT 1").get(customer.id);
    const active = db
      .prepare("SELECT * FROM bookings WHERE customer_id = ? AND status IN ('booked', 'confirmed') AND (closed_at IS NULL OR closed_at = '') ORDER BY id DESC LIMIT 1")
      .get(customer.id);
    const creId =
      (user.role === "cre" ? user.team_number_id : null) ||
      active?.assigned_team_number_id ||
      customer.assigned_cre ||
      (customer.assigned_to ? null : lastBooking?.assigned_team_number_id) ||
      null;
    const cre = creId ? db.prepare("SELECT * FROM team_numbers WHERE id = ?").get(creId) : null;
    const snapshotCre = cre ? { id: cre.id, name: cre.name, mobile: cre.mobile } : null;

    // Free the booked place. A car that already arrived keeps its visit.
    db.prepare(
      `UPDATE bookings SET status = 'cancelled', closed_at = ?, callback_open = 0, callback_next_at = NULL, follow_up_reminder_at = NULL
       WHERE customer_id = ? AND status IN ('booked', 'confirmed') AND (closed_at IS NULL OR closed_at = '')
         AND COALESCE(arrival, 'waiting') != 'arrived'`
    ).run(stamp, customer.id);
    db.prepare("UPDATE bookings SET callback_open = 0, callback_next_at = NULL, follow_up_reminder_at = NULL WHERE customer_id = ?").run(customer.id);
    db.prepare("UPDATE cre_leads SET closed_at = ? WHERE customer_id = ? AND closed_at IS NULL").run(stamp, customer.id);

    const maxId = (table) => Number(db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table} WHERE customer_id = ?`).get(customer.id).id);
    const lastMessage = maxId("messages");
    db.prepare(
      `UPDATE customers SET next_service = ?, snooze_until = NULL, chat_done_id = ?, failed_done_id = ?, updated_at = ? WHERE id = ?`
    ).run(plan.nextService, lastMessage, lastMessage, stamp, customer.id);
    // Cancelling the booking must not take the customer away from the CRE who had it.
    if (!customer.assigned_cre && customer.assigned_to && active?.assigned_team_number_id) {
      db.prepare("UPDATE customers SET assigned_cre = ?, assigned_to = NULL WHERE id = ?").run(active.assigned_team_number_id, customer.id);
    }

    const result = db.prepare(
      `INSERT INTO lead_closures (
         owner_id, customer_id, chassis, customer_name, vehicle, reason, note, closed_by_id, closed_by, closed_by_role,
         cre_id, cre_name, cre_mobile, previous_due, previous_last_service, next_service, resume_on, closed_on, closed_at,
         last_booking_id, last_message_id, last_feedback_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      customer.owner_id,
      customer.id,
      customer.chassis,
      customer.name,
      [customer.model, customer.registration || customer.chassis].filter(Boolean).join(" · "),
      reason,
      note,
      user.id,
      user.user_id,
      user.role,
      snapshotCre?.id || null,
      snapshotCre?.name || "",
      snapshotCre?.mobile || "",
      plan.previousDue,
      customer.last_service || "",
      plan.nextService,
      plan.resumeOn,
      today,
      stamp,
      maxId("bookings"),
      lastMessage,
      maxId("feedback")
    );
    return { closure: publicClosure(db.prepare("SELECT * FROM lead_closures WHERE id = ?").get(Number(result.lastInsertRowid))) };
  });
}

// Old reports still carry the service that was closed. Only a later service can change the saved dates.
export function datesAfterClosure(customer, vehicle, dates) {
  const closure = latestClosure(customer.id);
  if (!closure) return dates;
  const incomingLast = validDate(vehicle.lastService);
  const incomingNext = validDate(vehicle.nextService);
  const newService = Boolean(incomingLast && incomingLast > closure.closed_on && incomingLast > (closure.previous_last_service || ""));
  const lastService =
    incomingLast && incomingLast <= closure.closed_on
      ? customer.last_service || ""
      : dates.lastService;

  if (incomingNext) {
    if (incomingNext >= closure.next_service) {
      // A later completed visit may already have moved the car further on.
      const current = validDate(customer.next_service);
      if (current && current > incomingNext && customer.last_service && customer.last_service > closure.closed_on) {
        return { lastService, nextService: customer.next_service };
      }
      return { lastService, nextService: dates.nextService };
    }
    return { lastService, nextService: customer.next_service || closure.next_service };
  }
  if (newService) return { lastService, nextService: dates.nextService };
  return { lastService, nextService: customer.next_service || closure.next_service };
}

export function detachClosures(customerId) {
  db.prepare("UPDATE lead_closures SET customer_id = NULL WHERE customer_id = ?").run(customerId);
}

// Deleting a car and uploading it again does not reopen its closed service.
export function restoreClosures(customerId) {
  const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(customerId);
  if (!customer) return;
  const rows = db
    .prepare("SELECT * FROM lead_closures WHERE owner_id = ? AND chassis = ? AND customer_id IS NULL ORDER BY id")
    .all(customer.owner_id, customer.chassis);
  if (!rows.length) return;
  const latest = rows[rows.length - 1];
  for (const row of rows) {
    // Message and booking ids of the deleted record do not apply to the new one.
    db.prepare("UPDATE lead_closures SET customer_id = ?, last_booking_id = 0, last_message_id = 0, last_feedback_id = 0 WHERE id = ?").run(customer.id, row.id);
  }
  const incoming = validDate(customer.next_service);
  const newService = Boolean(customer.last_service && customer.last_service > latest.closed_on);
  if (!incoming || incoming < latest.next_service) {
    if (!(newService && !incoming)) {
      db.prepare("UPDATE customers SET next_service = ? WHERE id = ?").run(latest.next_service, customer.id);
    }
  }
  if (!customer.assigned_cre && latest.cre_id) {
    const cre = db.prepare("SELECT id FROM team_numbers WHERE id = ? AND owner_id = ? AND mobile = ?").get(latest.cre_id, customer.owner_id, latest.cre_mobile);
    if (cre) db.prepare("UPDATE customers SET assigned_cre = ? WHERE id = ?").run(cre.id, customer.id);
  }
}

export function oldClosedBooking(booking) {
  if (!booking) return false;
  const closure = latestClosure(booking.customer_id);
  return Boolean(closure && booking.id <= closure.last_booking_id);
}

export function closureStats(ownerId, first, last = "9999-12-31", cre = null) {
  let rows = db
    .prepare(
      `SELECT * FROM lead_closures WHERE owner_id = ? AND date(closed_at, '+330 minutes') BETWEEN ? AND ?
       ORDER BY closed_at DESC, id DESC`
    )
    .all(ownerId, first, last);
  if (cre) rows = rows.filter((row) => row.cre_id === cre.id && row.cre_mobile === cre.mobile);
  const reasons = new Map();
  const people = new Map();
  for (const row of rows) {
    const reason = row.reason;
    reasons.set(reason, (reasons.get(reason) || 0) + 1);
    const key = row.cre_id ? `${row.cre_id}:${row.cre_mobile}` : "none";
    if (!people.has(key)) people.set(key, { id: row.cre_id || 0, name: row.cre_name || "No CRE", mobile: row.cre_mobile, closed: 0, reasons: {} });
    const person = people.get(key);
    person.closed += 1;
    person.reasons[reason] = (person.reasons[reason] || 0) + 1;
  }
  return {
    total: rows.length,
    reasons: [...reasons].map(([reason, n]) => ({ reason, n })).sort((a, b) => b.n - a.n || a.reason.localeCompare(b.reason)),
    people: [...people.values()].sort((a, b) => b.closed - a.closed || a.name.localeCompare(b.name)),
    rows: rows.slice(0, 100).map((row) => publicClosure(row)),
  };
}
