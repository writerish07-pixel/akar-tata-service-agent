// Closing a lead with a reason, and the figures that come from it.
import { date, dialog, html, post, stampDate, time, toast } from "../ui.js";

const REASONS = ["Serviced elsewhere", "Customer declined service", "Could not reach the customer", "Sold the car", "Wrong number", "Other"];

export function closeLeadDialog(customer, plan, onDone) {
  const booking = customer.booking && customer.booking.arrival !== "arrived" ? customer.booking : null;
  dialog(
    `Close lead for ${customer.name}`,
    html`<p>Reminders, callbacks and campaigns stop for this service.${plan ? html` The next service is <strong>${date(plan.nextService)}</strong>, and follow-up starts again on <strong>${date(plan.resumeOn)}</strong>.` : ""}</p>
      ${booking ? html`<p class="memo">The booking for ${date(booking.date)} at ${time(booking.time)} will be cancelled and its place freed. Tell the customer yourself.</p>` : ""}
      <label class="field">Reason <select name="reason" required><option value="">Choose a reason</option>${REASONS.map((reason) => html`<option value="${reason}">${reason}</option>`)}</select></label>
      <label class="field">Details <textarea name="note" rows="3" maxlength="500"></textarea><small>Needed when you choose Other</small></label>`,
    {
      submit: "Close lead",
      danger: true,
      onSubmit: async (values) => {
        if (!values.reason) throw new Error("Choose a reason for closing this lead");
        if (values.reason === "Other" && !String(values.note || "").trim()) throw new Error("Write the reason for closing this lead");
        const result = await post(`/api/customers/${customer.id}/close-lead`, { reason: values.reason, note: String(values.note || "").trim() });
        toast(`Lead closed. Follow-up starts again on ${date(result.closure.resumeOn)}.`);
        await onDone?.();
      },
    }
  );
}

export function closureBox(customer, closures = [], { wide = false } = {}) {
  const closed = customer.closedLead;
  const earlier = closures.filter((row) => !closed || row.id !== closed.id);
  return html`
    ${closed
      ? html`<div class="slot-box" style="margin-top:12px"><strong>Lead closed</strong><br>${closed.reason}${closed.note ? html`: ${closed.note}` : ""}
          <br><span class="small soft">By ${closed.by}, ${stampDate(closed.at, { short: true })}</span>
          <br>Next service ${date(closed.nextService)}. Follow-up starts again on ${date(closed.resumeOn)}.</div>`
      : html`<div class="row" style="margin-top:12px"><button type="button" class="sec warn ${wide ? "wide" : ""}" data-do="close-lead">Close lead</button></div>`}
    ${earlier.length
      ? html`<details style="margin-top:10px"><summary class="small">Earlier closed leads (${earlier.length})</summary><ul class="history">${earlier.map(
          (row) => html`<li><span>${stampDate(row.at, { short: true })}</span><span>${row.reason}${row.note ? html`: ${row.note}` : ""} <span class="soft">${row.by}</span></span></li>`
        )}</ul></details>`
      : ""}`;
}

export function closedLeadsView(stats, { cre = false } = {}) {
  if (!stats) return "";
  return html`<section class="section" id="closed-leads"><h2>Closed leads: ${stats.total}</h2>
    ${stats.total
      ? html`<div class="scroll"><table><thead><tr><th>Reason</th><th class="num">Closed leads</th></tr></thead><tbody>
          ${stats.reasons.map((row) => html`<tr><th scope="row">${row.reason}</th><td class="num">${row.n}</td></tr>`)}</tbody></table></div>
        ${!cre
          ? html`<h3 style="margin-top:18px">Closed leads by CRE</h3><div class="scroll"><table><thead><tr><th>CRE</th><th class="num">Closed leads</th><th>Reasons</th></tr></thead><tbody>
            ${stats.people.map((row) => html`<tr><th scope="row">${row.name}</th><td class="num">${row.closed}</td><td>${Object.entries(row.reasons).map(([reason, n]) => `${reason}: ${n}`).join(", ")}</td></tr>`)}</tbody></table></div>`
          : ""}
        <h3 style="margin-top:18px">Each closed lead</h3>
        <div class="scroll"><table><thead><tr><th>Customer</th><th>Reason</th><th>CRE</th><th>Closed by</th><th>Next service</th></tr></thead><tbody>
          ${stats.rows.map(
            (row) => html`<tr><th scope="row">${row.customerId && !cre ? html`<a href="#customers/${row.customerId}">${row.name}</a>` : row.name}<br><span class="small soft" style="font-weight:400">${row.vehicle}</span></th>
              <td>${row.reason}${row.note ? html`<br><span class="small soft">${row.note}</span>` : ""}</td>
              <td>${row.cre || "No CRE"}</td>
              <td>${row.by}<br><span class="small soft">${stampDate(row.at, { short: true })}</span></td>
              <td>${date(row.nextService, { short: true })}</td></tr>`
          )}</tbody></table></div>
        ${stats.total > stats.rows.length ? html`<p class="help">Showing the latest ${stats.rows.length} closed leads.</p>` : ""}`
      : html`<p class="soft">No leads were closed in this period.</p>`}
  </section>`;
}
