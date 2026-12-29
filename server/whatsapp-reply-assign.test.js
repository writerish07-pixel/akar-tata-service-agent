// A WhatsApp reply assigns the customer to a CRE even before they book.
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

async function desk(t, { live = false, env = {} } = {}) {
  const provider = { sent: [], refuse: new Set() };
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
  const dbPath = join(mkdtempSync(join(tmpdir(), "reply-assign-")), "test.sqlite");
  const child = spawn(process.execPath, ["--experimental-sqlite", "server/index.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: String(port), DATABASE_PATH: dbPath, ADMIN_USER_ID: "boss", ADMIN_PASSWORD: "local-test-pass", JWT_SECRET: "x",
      NODE_ENV: "production", ALLOW_TEST_CLOCK: "1", RAILWAY_VOLUME_MOUNT_PATH: "", BOTSPACE_API_KEY: "", BOTSPACE_CHANNEL_ID: "", WHATSAPP_TOKEN: "",
      WHATSAPP_PHONE_NUMBER_ID: "", FOLLOWUP_TICK_MS: "600000", STAFF_ALERT_INTERVAL_MS: "600000", WEBHOOK_SECRET: "", ...env,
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
  const book = async (id, date) => sql(
    "INSERT INTO bookings (customer_id, slot_date, slot_time, status, arrival, created_at) VALUES (?, ?, '10:00', 'confirmed', 'waiting', ?) RETURNING id", id, date, noon
  )[0].id;
  const assigned = (id) => sql("SELECT assigned_cre AS cre FROM customers WHERE id = ?", id)[0].cre;
  return { base, call, sql, customers, cre, book, assigned, provider };
}

test("a WhatsApp reply assigns an unbooked customer to a CRE and keeps that CRE later", async (t) => {
  const app = await desk(t);
  const [one, two] = await app.customers("One", "Two");
  const asha = await app.cre("Asha", "9000000101");
  const ravi = await app.cre("Ravi", "9000000102");
  const booking = await app.book(two, addDaysIso(today, 2));
  app.sql("UPDATE bookings SET assigned_team_number_id = ?, assigned_name = 'Asha', assigned_mobile = '919000000101' WHERE id = ?", asha, booking);

  assert.equal(app.assigned(one), null);
  assert.equal((await app.call("POST", "/api/dev/inbound", { customerId: one, text: "Please call me" })).status, 200);
  assert.equal(app.assigned(one), ravi, "the CRE with fewer bookings is chosen");
  assert.equal(app.sql("SELECT assigned_by AS by, reason FROM cre_leads WHERE customer_id = ?", one)[0].by, "whatsapp");
  assert.equal(app.sql("SELECT template_name AS name, status FROM staff_alert_log WHERE customer_id = ?", one)[0].name, "staff_lead_assigned");
  assert.equal(app.sql("SELECT status FROM staff_alert_log WHERE customer_id = ?", one)[0].status, "recorded");

  await app.call("POST", "/api/dev/inbound", { customerId: one, text: "Any update?" });
  assert.equal(app.assigned(one), ravi, "a later reply keeps the same CRE");
  assert.equal(app.sql("SELECT COUNT(*) AS n FROM cre_leads WHERE customer_id = ?", one)[0].n, 1);
});

test("a reply keeps the CRE already on the customer or on their booking", async (t) => {
  const app = await desk(t);
  const [one, two] = await app.customers("One", "Two");
  const asha = await app.cre("Asha", "9000000101");
  const ravi = await app.cre("Ravi", "9000000102");
  await app.call("POST", `/api/threads/${one}/assign`, { creId: asha });
  const booking = await app.book(two, addDaysIso(today, 3));
  app.sql("UPDATE bookings SET assigned_team_number_id = ?, assigned_name = 'Ravi', assigned_mobile = '919000000102' WHERE id = ?", ravi, booking);

  await app.call("POST", "/api/dev/inbound", { customerId: one, text: "Hello" });
  assert.equal(app.assigned(one), asha);
  await app.call("POST", "/api/dev/inbound", { customerId: two, text: "I will come" });
  assert.equal(app.assigned(two), ravi);
  assert.equal(app.sql("SELECT assigned_team_number_id AS cre FROM bookings WHERE id = ?", booking)[0].cre, ravi);
});

test("an unknown WhatsApp number that matches a stored customer is assigned", async (t) => {
  const app = await desk(t);
  const [one] = await app.customers("One");
  await app.cre("Asha", "9000000101");
  const inbound = await app.call("POST", "/webhooks/whatsapp", {
    event: "message-event",
    id: "in-unknown-1",
    phone: "+91 98290 00001",
    payload: { text: "Is the car ready?" },
  });
  assert.equal(inbound.status, 200);
  assert.equal(app.sql("SELECT body FROM messages WHERE customer_id = ? AND direction = 'in'", one)[0].body, "Is the car ready?");
  assert.ok(app.assigned(one));
  await app.call("POST", "/webhooks/whatsapp", {
    event: "message-event",
    id: "in-unknown-1",
    phone: "+91 98290 00001",
    payload: { text: "Is the car ready?" },
  });
  assert.equal(app.sql("SELECT COUNT(*) AS n FROM messages WHERE customer_id = ? AND direction = 'in'", one)[0].n, 1);
  assert.equal(app.sql("SELECT COUNT(*) AS n FROM cre_leads WHERE customer_id = ?", one)[0].n, 1);
});

test("a live reply does not send staff_lead_assigned until that template is approved", async (t) => {
  const app = await desk(t, { live: true });
  const [one, two] = await app.customers("One", "Two");
  await app.cre("Asha", "9000000101");
  const say = (id, phone, text) => app.call("POST", "/webhooks/whatsapp", { event: "message-event", id, phone, payload: { text } });

  assert.equal((await say("live-1", "919829000001", "Call me")).status, 200);
  assert.ok(app.assigned(one));
  assert.equal(app.provider.sent.filter((row) => row.templateId === "staff_lead_assigned").length, 0);
  assert.equal(app.sql("SELECT status, error FROM staff_alert_log WHERE customer_id = ?", one)[0].status, "skipped");
  assert.match(app.sql("SELECT error FROM staff_alert_log WHERE customer_id = ?", one)[0].error, /not approved/);
  const chats = (await app.call("GET", `/api/threads/${one}`)).data;
  assert.equal(chats.cre.alert.status, "skipped");

  app.sql("INSERT INTO botspace_templates (name, language, status, synced_at) VALUES ('staff_lead_assigned', 'en', 'APPROVED', ?)", noon);
  assert.equal((await say("live-2", "919829000002", "Please call")).status, 200);
  assert.ok(app.assigned(two));
  assert.deepEqual(app.provider.sent.map((row) => [row.phone, row.templateId]), [["+919000000101", "staff_lead_assigned"]]);
});
