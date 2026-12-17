# Northstar Invoice Desk

A Box Platform demo for accounts payable. Upload a fictional invoice, compare it with the approved purchase order, and send the exception to a reviewer in Box. When they approve, the app files a shareable decision record next to the invoice.

![Northstar Invoice Desk reviewing INV-1042, with a $750 exception against the approved purchase order](images/demo.png)

## What you’ll see

1. Upload the original invoice. Box AI reads the header and line items, and [Box Query](https://developer.box.com/guides/metadata/queries/) finds purchase order `PO-1042` with status `Approved`.
2. The invoice is **$12,750** against an approved PO of **$12,000**. The **$750** gap is a rush fee. Box AI cites section 4.2 of the master services agreement, which requires a written change order.
3. Reject the task in Box. The invoice stays in Inbox. Upload the corrected invoice; it becomes version 2 of the same file and gets a new review task, now at **$12,000**.
4. Approve version 2 in Box. The app writes a decision PDF, uploads it, and moves the invoice into Approved beside it. The PDF keeps the approval, source links, and the earlier rejection.

## Run locally

Requires Node.js 22.9+ and a [Box custom app using client credentials](https://developer.box.com/guides/authentication/client-credentials/client-credentials-setup/).

```sh
npm ci
cp .env.example .env
```

1. In the Developer Console, use **App + Enterprise Access** and enable **Generate User Access Tokens**. Authorize **Read all files and folders stored in Box**, **Write all files and folders stored in Box**, and **Manage AI**, then reauthorize if those settings change. The enterprise needs Box AI, enhanced structured extraction, and the v2026.0 Query API.
2. In `.env`, set `BOX_CLIENT_ID`, `BOX_CLIENT_SECRET`, `BOX_ENTERPRISE_ID`, and `BOX_USER_ID`. The app and the seed both act as this managed user. Use the same ID for `BOX_REVIEWER_USER_ID`, or choose another reviewer and give them access to the demo folder.
3. Set `BOX_WEB_ORIGIN` to the Box site you sign in to, such as `https://your-company.app.box.com` or `https://app.box.com`.
4. Under **Configuration → CORS Domains**, add `http://127.0.0.1:3001` with no trailing slash. The [Content Uploader](https://developer.box.com/guides/embed/ui-elements/uploader/) sends the first upload from the browser, so the origin has to match exactly. Use a different origin only if you open the app somewhere else.
5. Run `npm run seed`, paste the printed `BOX_…` lines into `.env`, then run `npm start` and open [http://127.0.0.1:3001](http://127.0.0.1:3001).

The app listens on loopback. Keep `.env` on this machine.

## Sample files

The five PDFs are in [Northstar Invoice Demo PDFs](Northstar%20Invoice%20Demo%20PDFs/).

- [Original invoice](Northstar%20Invoice%20Demo%20PDFs/Northstar%20-%20Invoice%20INV-1042.pdf) for the first upload.
- [Corrected invoice](Northstar%20Invoice%20Demo%20PDFs/Corrected%20version/Northstar%20-%20Invoice%20INV-1042.pdf) for the second upload.
- `Winter Trade Expo - Exhibit Services.pdf` is the approved PO. `Cedar and Vale - Exhibit Services Order.pdf` is the superseded one.
- The rush-fee rule is in section 4.2 of the MSA.

`npm run seed` creates **Northstar Invoice Desk Demo** in that user’s Box root: **Purchase Orders**, **Reference and Fixtures**, **Invoice Inbox**, and **Approved**. It uploads the POs and the MSA, applies PO metadata, and leaves both invoices on disk. Running it again reuses matching folders and identical files.

The seed reuses or creates an enterprise metadata template, `northstarDemoPurchaseOrder`:

- `poNumber` (text): `PO-1042` on both POs
- `status` (dropdown): `Approved` and `Superseded`
- `approvedAmount` (number): `12000` and `11500`
- `currency` (dropdown or text): `USD`

If that user cannot create enterprise templates, have an admin create this template once and rerun. If Box assigns a different key, set `BOX_PO_TEMPLATE_KEY`. Invoice tracking uses Box’s built-in `global:properties`.

To use a workspace you already have, skip the seed and set `BOX_INBOX_FOLDER_ID`, `BOX_APPROVED_FOLDER_ID`, `BOX_PURCHASE_ORDERS_FOLDER_ID`, `BOX_MSA_FILE_ID`, and `BOX_PO_TEMPLATE_SCOPE`.

`npm run seed -- --check` confirms the PDFs are present without calling Box. `npm test` runs the review flow offline.
