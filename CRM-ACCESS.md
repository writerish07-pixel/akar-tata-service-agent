# Who can open what

| Role | Who | Lands on |
| --- | --- | --- |
| Admin | Admin accounts created on the server or on **Users** | Dashboard |
| CRM staff | Staff accounts created by an admin | Today |

Everyone works on the same workshop records. Each person has their own sign-in, so calls, notes and replies carry their user id.

| Screen | Address | Admin | CRM staff |
| --- | --- | --- | --- |
| Dashboard | `#dashboard` | Yes | No |
| Today | `#today` | Yes | Yes |
| Bookings | `#bookings` | Yes | Yes |
| Chats | `#chats` | Yes | Yes |
| Customers | `#customers` | Yes | Yes |
| CRE stats | `#cre` | Yes | Yes |
| Send reminders | `#campaigns` | Yes | Yes |
| Messages | `#messages` | Yes | No |
| Users | `#users` | Yes | No |
| Settings | `#settings` | Yes | No |

Old addresses (`#admin`, `#crm`, `#inbox`, `#customer`) open the matching new screen.

## CRM staff can

- Reply to customers, take or pass on a chat, and add a booking link
- Save the result of a call, a call-back day and a team note
- Book, confirm, move and cancel a service, and mark **Arrived** (with the service advisor and mechanic) or **Did not come**
- Send the confirmation WhatsApp after the team has marked the call
- See a Could not reach callback on Today, Bookings, Chats and Customers
- See CRE stats: assigned, connected, confirmed, showed up, the other CRE outcomes, and turnaround
- Send one reminder, a campaign, or a reminder to all customers
- Upload Excel or CSV, download the sample, add, edit and delete customers

## Only admins can

- Delete several customers at once
- See the dashboard and the other reports
- See ratings, each advisor's and mechanic's figures, and mark an unhappy customer as solved
- Preview reminders and check which templates are approved
- Change workshop details, booking times, reminder hours, connections, team numbers, service advisors, mechanics and office PC keys
- Create users, change roles, reset passwords, turn off or delete accounts

The server refuses the admin-only requests with **403** for staff. It is not only hidden in the menu.

## Links without a sign-in

- **Customer booking page:** the customer's own link shows their first name, car and booking, and nothing else about them.
- **Team links:** team WhatsApp numbers get a link to mark a call, then confirm the booking, then send the customer confirmation, or mark an arrival. A customer given to a CRE in Chats gets the CRE a link to call that customer. **Could not reach** shows a callback every 15 minutes until the booked time. It works for that booking only. A team number is not a user account.

## Sign-in safety

- After 8 wrong passwords, sign-in for that user id from that address pauses for 15 minutes.
- A new password or turning an account off ends that person's open sessions. A changed role applies at once.

## CRE logins

An admin adds these in **Users** with the role **CRE** and the CRE's saved team number. A CRE sees only customers given to them:

- **My day:** who to call, in order, and who arrives today
- **My customers**, **My bookings** and **My numbers**
- **Chats:** read and reply to the WhatsApp chats of their own customers. CRM staff and admins can read and reply to every chat
- Save a call, book, move, cancel or confirm, mark arrivals, write a note, send the booking link

A CRE login cannot open the full customer list, other customers' chats, reminders, dashboard, users or settings, and cannot edit or delete a customer.

## Closing a lead

Admins, CRM staff and CREs can use **Close lead** on a customer or in a chat. A CRE can close only their own customers. A reason is required, and **Other** also needs details.

Closing stops reminders, callbacks and campaigns for the current service and cancels any booking where the customer has not arrived. The next service is set one service interval (180 days by default) after the later of today and the current due date. Follow-up starts again when that date enters the reminder window (30 days by default). Uploading the same data keeps the lead closed. Each closure, with its reason and who closed it, stays in the customer history and appears in the dashboard, CRE stats, the monthly scorecard and the CRE's own **My numbers**.

## CRM WhatsApp updates

An admin adds each CRM staff member's WhatsApp number in **Users**. Use a number that is different from every CRE's number. Each CRE receives staff alerts only for their own customers. CRM staff receive a copy of every alert at the same time, showing which CRE has the customer.

CRM staff also receive a daily booking update at 7 pm India time. Change the hour in **Settings → Team**, where the latest CRM messages are listed. Until the new `crm_staff_alert` template is approved, CRM copies of booking alerts use the existing approved team templates and name the CRE in the customer field. The daily update needs `crm_daily_bookings`. Both new templates are Utility templates in English (en), with no buttons. After WhatsApp approves them, sync templates in **Messages**. With Meta, an admin confirms approval in **Settings → Team**.
