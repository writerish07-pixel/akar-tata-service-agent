// Giving customers to a CRE, who attended the car, and ratings after the visit.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { addDaysIso, todayIso } from "./csv.js";
import { freePort } from "./free-port.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const today = todayIso();
const noon = `${today}T06:30:00Z`;
// The real timer, always at midday, because the test clock is refused while WhatsApp is live.
const quickTimer = { FOLLOWUP_TICK_MS: "100", FOLLOWUP_NOW_ISO: noon };
const severalRounds = () => new Promise((done) => setTimeout(done, 700));

async function desk(t, { live = false, env = {} } = {}) {
  const provider = { sent: [], refuse: new Set(), templates: [] };
  if (live) {
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += part;
      const body = raw ? JSON.parse(raw) : {};
      const answer = (status, data) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
      if (req.method === "POST") {
        if (provider.refuse.has(body.templateId)) return answer(400, { message: "Template is not approved" });
        provider.sent.push(body);
        return answer(200, { data: { id: `wa-${provider.sent.length}`, status: "sent" } });
      }
      return answer(200, { data: { status: "SENT" } });
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => server.close());
    env = { BOTSPACE_BASE_URL: `http://127.0.0.1:${server.address().port}`, BOTSPACE_API_KEY: "k", BOTSPACE_CHANNEL_ID: "c", BOTSPACE_DELIVERY_WAIT_MS: "0", ...env };
  }
  const port = await freePort();
  const dbPath = join(mkdtempSync(join(tmpdir(), "service-")), "test.sqlite");
  const child = spawn(process.execPath, ["--experimental-sqlite", "server/index.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: String(port), DATABASE_PATH: dbPath, ADMIN_USER_ID: "boss", ADMIN_PASSWORD: "local-test-pass", JWT_SECRET: "x",
      NODE_ENV: "production", ALLOW_TEST_CLOCK: "1", RAILWAY_VOLUME_MOUNT_PATH: "", BOTSPACE_API_KEY: "", BOTSPACE_CHANNEL_ID: "", WHATSAPP_TOKEN: "",
      WHATSAPP_PHONE_NUMBER_ID: "", FOLLOWUP_TICK_MS: "600000", STAFF_ALERT_INTERVAL_MS: "600000", ...env,
    },
    stdio: "ignore",
  });
  t.after(() => child.kill("SIGTERM"));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i += 1) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false)) break;
    await new Promise((done) => setTimeout(done, 75));
  }
  let token = "";
  const call = async (method, path, body, auth = token) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), "Content-Type": typeof body === "string" ? "text/csv" : "application/json" },
      body: body == null ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  token = (await call("POST", "/api/login", { userId: "boss", password: "local-test-pass" })).data.token;
  await call("DELETE", "/api/import/sample");
  const sql = (query, ...args) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 3000");
      return db.prepare(query).all(...args);
    } finally {
      db.close();
    }
  };
  const customers = async (...names) => {
    await call("POST", "/api/import/csv", ["Chassis No,Customer Name,Mobile No,Model,Next Service Date", ...names.map((name, i) => `SRV${name},${name} Test,${9829000001 + i},Nexon,${addDaysIso(today, 40)}`)].join("\n"));
    return names.map((name) => sql("SELECT id FROM customers WHERE chassis = ?", `SRV${name}`)[0].id);
  };
  const cre = async (name, mobile) => (await call("POST", "/api/team-numbers", { name, mobile })).data.number.id;
  const person = async (role, name) => (await call("POST", "/api/workshop-staff", { role, name })).data.person.id;
  // A finished visit from some days ago, as the app leaves it after closing.
  const visit = (customerId, days, { advisor = null, mechanic = null } = {}) =>
    sql(
      `INSERT INTO bookings (customer_id, slot_date, slot_time, status, arrival, arrived_at, closed_at, created_at, advisor_id, mechanic_id)
       VALUES (?, ?, '10:00', 'completed', 'arrived', ?, ?, ?, ?, ?) RETURNING id`,
      customerId, addDaysIso(today, -days), `${addDaysIso(today, -days)}T05:00:00.000Z`, noon, `${addDaysIso(today, -days - 1)}T05:00:00.000Z`, advisor, mechanic
    )[0].id;
  const book = async (id, date) => sql(
    "INSERT INTO bookings (customer_id, slot_date, slot_time, status, arrival, created_at) VALUES (?, ?, '10:00', 'confirmed', 'waiting', ?) RETURNING id", id, date, noon
  )[0].id;
  return { base, call, sql, customers, cre, person, visit, book, provider };
}

async function login(app, userId) {
  return (await app.call("POST", "/api/login", { userId, password: "local-test-pass" }, "")).data.token;
}

async function team(app) {
  const asha = await app.cre("Asha", "9000000101");
  const ravi = await app.cre("Ravi", "9000000102");
  assert.equal((await app.call("POST", "/api/users", { userId: "asha", password: "local-test-pass", role: "cre", teamNumberId: asha })).status, 200);
  assert.equal((await app.call("POST", "/api/users", { userId: "ravi", password: "local-test-pass", role: "cre", teamNumberId: ravi })).status, 200);
  const crm = await app.call("POST", "/api/users", { userId: "crm", password: "local-test-pass", role: "user", whatsappMobile: "9000000199" });
  assert.equal(crm.status, 200, JSON.stringify(crm.data));
  return { asha, ravi, crmId: crm.data.user.id, asAsha: await login(app, "asha"), asRavi: await login(app, "ravi"), asCrm: await login(app, "crm") };
}

const csv = (name, index, due) => `Chassis No,Customer Name,Mobile No,Model,Next Service Date\nSRV${name},${name} Test,${9829000001 + index},Nexon,${due}`;

test("CRE and CRM close leads with a reason, and follow-up waits for the next service", async (t) => {
  const app = await desk(t);
  const [one, two, three] = await app.customers("One", "Two", "Three");
  const { asha, ravi, asAsha, asRavi, asCrm } = await team(app);
  await app.call("POST", `/api/threads/${one}/assign`, { creId: asha });
  await app.call("POST", `/api/threads/${two}/assign`, { creId: ravi });
  await app.call("POST", `/api/threads/${three}/assign`, { creId: asha });
  app.sql("UPDATE customers SET next_service = ? WHERE id IN (?, ?, ?)", today, one, two, three);

  assert.equal((await app.call("POST", `/api/customers/${one}/call`, { result: "callback", callbackOn: addDaysIso(today, 1) }, asAsha)).status, 200);
  assert.equal((await app.call("POST", `/api/customers/${one}/close-lead`, { reason: "  " }, asAsha)).status, 400);
  assert.equal((await app.call("POST", `/api/customers/${one}/close-lead`, { reason: "Other", note: "" }, asAsha)).status, 400);
  assert.equal((await app.call("POST", `/api/customers/${one}/close-lead`, { reason: "Sold the car" }, asRavi)).status, 404);

  const leadToken = app.sql("SELECT token FROM cre_leads WHERE customer_id = ?", one)[0].token;
  const closed = await app.call("POST", `/api/customers/${one}/close-lead`, { reason: "Serviced elsewhere", note: "Done in Ajmer" }, asAsha);
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  assert.equal(closed.data.closure.nextService, addDaysIso(today, 180));
  assert.equal(closed.data.closure.resumeOn, addDaysIso(today, 150));
  assert.equal(closed.data.customer.status, "closed");
  assert.equal(app.sql("SELECT snooze_until FROM customers WHERE id = ?", one)[0].snooze_until, null);
  assert.equal((await app.call("POST", `/api/customers/${one}/close-lead`, { reason: "Sold the car" }, asCrm)).status, 409);
  assert.equal((await app.call("GET", `/api/staff/lead/${leadToken}`, null, "")).data.closed, true);

  // CRM closes a booked lead: the booking is cancelled and its callbacks stop.
  const booking = await app.book(two, addDaysIso(today, 2));
  app.sql("UPDATE bookings SET assigned_team_number_id = ?, assigned_name = 'Ravi', assigned_mobile = '919000000102', callback_open = 1, contact_status = 'not_contacted', follow_up_reminder_at = ? WHERE id = ?", ravi, noon, booking);
  const second = await app.call("POST", `/api/customers/${two}/close-lead`, { reason: "Other", note: "Customer is travelling" }, asCrm);
  assert.equal(second.status, 200, JSON.stringify(second.data));
  const savedBooking = app.sql("SELECT * FROM bookings WHERE id = ?", booking)[0];
  assert.equal(savedBooking.status, "cancelled");
  assert.equal(savedBooking.callback_open, 0);
  assert.equal(savedBooking.follow_up_reminder_at, null);

  // Re-uploading the same data, with or without the old date, keeps the closed cycle.
  for (const due of [today, "", addDaysIso(today, 40)]) {
    assert.equal((await app.call("POST", "/api/import/csv", csv("One", 0, due), asCrm)).status, 200);
    assert.equal(app.sql("SELECT next_service FROM customers WHERE id = ?", one)[0].next_service, addDaysIso(today, 180));
  }

  for (const id of [one, two]) {
    const reminder = await app.call("POST", `/api/customers/${id}/remind`, {}, asCrm);
    assert.equal(reminder.data.result.reason, "closed");
    assert.equal((await app.call("POST", `/api/customers/${id}/call`, { result: "callback", callbackOn: addDaysIso(today, 1) }, asCrm)).status, 409);
  }
  await app.call("PATCH", "/api/settings", { dueSoonTemplate: "service_due_7_day" });
  const campaign = (await app.call("POST", "/api/campaigns", { name: "All", audience: "all" }, asCrm)).data.id;
  await app.call("POST", `/api/campaigns/${campaign}/send`, {}, asCrm);
  await app.call("POST", "/api/reminders/all", {}, asCrm);
  await app.call("POST", "/api/dev/run-followups", { now: noon });
  await app.call("POST", "/api/dev/staff-alerts", {});
  assert.equal(app.sql("SELECT COUNT(*) AS n FROM messages WHERE customer_id IN (?, ?) AND direction = 'out'", one, two)[0].n, 0);
  assert.ok(app.sql("SELECT COUNT(*) AS n FROM messages WHERE customer_id = ? AND direction = 'out'", three)[0].n > 0);

  const day = (await app.call("GET", "/api/my/day", null, asAsha)).data;
  assert.deepEqual(day.calls.map((row) => row.id), [three]);
  const todayList = (await app.call("GET", "/api/today", null, asCrm)).data;
  assert.ok(!todayList.rows.some((row) => [one, two].includes(row.id)));
  assert.equal((await app.call("GET", "/api/customers?status=closed", null, asCrm)).data.total, 2);

  for (const path of ["/api/reports?days=7", "/api/cre-stats?days=7"]) {
    const stats = (await app.call("GET", path, null, path.includes("reports") ? undefined : asCrm)).data.closedLeads;
    assert.equal(stats.total, 2);
    assert.deepEqual(stats.reasons.map((row) => row.reason).sort(), ["Other", "Serviced elsewhere"]);
  }
  const card = (await app.call("GET", "/api/scorecard")).data.now;
  assert.equal(card.closedLeads.total, 2);
  assert.equal(card.cres.find((row) => row.id === asha).closed, 1);
  const mine = (await app.call("GET", "/api/my/numbers", null, asAsha)).data.closedLeads;
  assert.equal(mine.total, 1);
  assert.equal(mine.rows[0].note, "Done in Ajmer");

  // Move time forward by shifting the saved cycle: seven days before the next service.
  app.sql("UPDATE lead_closures SET next_service = ?, resume_on = ?, closed_on = ? WHERE customer_id = ?", addDaysIso(today, 7), addDaysIso(today, -23), addDaysIso(today, -173), one);
  app.sql("UPDATE customers SET next_service = ? WHERE id = ?", addDaysIso(today, 7), one);
  await app.call("POST", "/api/import/csv", csv("One", 0, addDaysIso(today, -173)), asCrm);
  assert.equal(app.sql("SELECT next_service FROM customers WHERE id = ?", one)[0].next_service, addDaysIso(today, 7));
  await app.call("POST", "/api/dev/run-followups", { now: noon });
  const resumed = app.sql("SELECT template_name FROM messages WHERE customer_id = ? AND direction = 'out'", one);
  assert.deepEqual(resumed.map((row) => row.template_name), ["service_due_7_day"]);
  const record = (await app.call("GET", `/api/customers/${one}`, null, asCrm)).data;
  assert.equal(record.customer.closedLead, null);
  assert.equal(record.closures.length, 1);

  // The next cycle can be closed again, keeping both records.
  assert.equal((await app.call("POST", `/api/customers/${one}/close-lead`, { reason: "Customer declined service" }, asAsha)).status, 200);
  assert.equal((await app.call("GET", `/api/customers/${one}`, null, asCrm)).data.closures.length, 2);

  // Deleting and importing the same car again keeps the closure.
  assert.equal((await app.call("DELETE", `/api/customers/${two}`, null, asCrm)).status, 200);
  await app.call("POST", "/api/import/csv", csv("Two", 1, today), asCrm);
  const again = app.sql("SELECT id, next_service FROM customers WHERE chassis = 'SRVTwo'")[0];
  assert.equal(again.next_service, addDaysIso(today, 180));
  assert.equal((await app.call("GET", `/api/customers/${again.id}`, null, asCrm)).data.customer.status, "closed");
});

test("CRM staff receive every staff alert with its CRE, and each CRE receives only their own", async (t) => {
  const app = await desk(t, { live: true, env: { STAFF_ALERT_RETRY_MS: "0" } });
  const [one, two, three] = await app.customers("One", "Two", "Three");
  const { asha, ravi, crmId } = await team(app);
  const to = (phone) => app.provider.sent.filter((row) => row.phone === `+91${phone}`);

  assert.equal((await app.call("POST", "/api/users", { userId: "clash", password: "local-test-pass", role: "user", whatsappMobile: "9000000101" })).status, 409);
  assert.equal((await app.call("POST", "/api/team-numbers", { name: "Clash", mobile: "9000000199" })).status, 409);

  await app.call("POST", `/api/threads/${three}/assign`, { creId: asha });
  assert.equal(to("9000000199").length, 0, "the new CRM template is not sent before approval");
  assert.equal(app.sql("SELECT status FROM crm_alert_log WHERE kind = 'lead'")[0].status, "waiting");

  const slots = (await app.call("GET", "/api/slots")).data.days.filter((day) => day > today);
  for (const [id, cre] of [[one, asha], [two, ravi]]) {
    await app.call("POST", `/api/threads/${id}/assign`, { creId: cre });
  }
  app.provider.sent.length = 0;
  for (const id of [one, two]) {
    const result = await app.call("POST", `/api/customers/${id}/book`, { date: slots[0], time: "11:00" });
    assert.equal(result.status, 200, JSON.stringify(result.data));
  }
  assert.deepEqual(to("9000000101").map((row) => [row.templateId, row.variables[0]]), [["service_booking_confirmed", "One Test"]]);
  assert.deepEqual(to("9000000102").map((row) => [row.templateId, row.variables[0]]), [["service_booking_confirmed", "Two Test"]]);
  assert.deepEqual(to("9000000199").map((row) => [row.templateId, row.variables[0]]), [
    ["service_booking_confirmed", "One Test (CRE: Asha)"],
    ["service_booking_confirmed", "Two Test (CRE: Ravi)"],
  ]);
  assert.ok(to("9829000001").some((row) => row.templateId === "booking_confirmed_jaipur"));

  // Morning and missed-arrival alerts go to the same people.
  await app.call("POST", "/api/dev/clock", { now: `${slots[0]}T08:00:00+05:30` });
  await app.call("POST", "/api/dev/staff-alerts", {});
  await app.call("POST", "/api/dev/clock", { now: `${slots[0]}T15:30:00+05:30` });
  await app.call("POST", "/api/dev/staff-alerts", {});
  for (const template of ["staff_booking_today", "staff_booking_showup"]) {
    assert.deepEqual(to("9000000101").filter((row) => row.templateId === template).map((row) => row.variables[0]), ["One Test"]);
    assert.deepEqual(to("9000000102").filter((row) => row.templateId === template).map((row) => row.variables[0]), ["Two Test"]);
    assert.deepEqual(to("9000000199").filter((row) => row.templateId === template).map((row) => row.variables[0]), ["One Test (CRE: Asha)", "Two Test (CRE: Ravi)"]);
  }

  // Daily update waits for approval, then goes once a day at the configured India time.
  await app.call("POST", "/api/dev/clock", { now: `${slots[0]}T19:00:00+05:30` });
  await app.call("POST", "/api/dev/staff-alerts", {});
  assert.equal(app.provider.sent.filter((row) => row.templateId === "crm_daily_bookings").length, 0);

  for (const name of ["crm_daily_bookings", "crm_staff_alert"]) {
    app.sql("INSERT INTO botspace_templates (name, language, status, synced_at) VALUES (?, 'en', 'APPROVED', ?)", name, noon);
  }
  await app.call("POST", "/api/dev/clock", { now: `${slots[0]}T18:59:00+05:30` });
  await app.call("POST", "/api/dev/staff-alerts", {});
  assert.equal(app.provider.sent.filter((row) => row.templateId === "crm_daily_bookings").length, 0);
  await app.call("POST", "/api/dev/clock", { now: `${slots[0]}T19:00:00+05:30` });
  await app.call("POST", "/api/dev/staff-alerts", {});
  await app.call("POST", "/api/dev/staff-alerts", {});
  const daily = app.provider.sent.filter((row) => row.templateId === "crm_daily_bookings");
  assert.equal(daily.length, 1);
  assert.equal(daily[0].phone, "+919000000199");
  assert.equal(daily[0].variables[0], slots[0]);
  assert.equal(daily[0].variables[1], "2");
  assert.match(daily[0].variables[6], /Asha 1/);
  assert.match(daily[0].variables[6], /Ravi 1/);

  // Approved dedicated template is used for lead alerts and transfers.
  assert.ok(to("9000000199").some((row) => row.templateId === "crm_staff_alert" && row.variables[1] === "Three Test" && row.variables[5] === "Asha"));
  app.provider.sent.length = 0;
  await app.call("POST", `/api/threads/${one}/assign`, { creId: ravi });
  assert.deepEqual(app.provider.sent.map((row) => `${row.phone} ${row.templateId}`).sort(), [
    "+919000000102 service_booking_confirmed",
    "+919000000199 crm_staff_alert",
  ]);
  assert.equal(to("9000000199")[0].variables[5], "Ravi");

  // A disabled CRM account receives nothing more.
  await app.call("PATCH", `/api/users/${crmId}`, { active: false });
  app.provider.sent.length = 0;
  await app.call("POST", `/api/threads/${three}/assign`, { creId: ravi });
  assert.equal(to("9000000199").length, 0);
});
