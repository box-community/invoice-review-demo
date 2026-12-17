function clean(value, max = 140) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function cents(value) {
  if (typeof value === "string" && /^\d+(?:\.\d{1,2})?$/.test(value.trim())) {
    value = Number(value);
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value * 100);
  return Number.isSafeInteger(rounded) && Math.abs(rounded / 100 - value) < 1e-8
    ? rounded : null;
}

function firstReference(value) {
  if (!value || typeof value !== "object") return null;
  if (typeof value.text === "string" && value.text.trim()) {
    return { text: clean(value.text, 320), page: Number.isInteger(value.page) && value.page >= 0 ? value.page + 1 : null };
  }
  for (const child of Object.values(value)) {
    const ref = firstReference(child);
    if (ref) return ref;
  }
  return null;
}

export function invoiceFromExtract(response) {
  const answer = response?.answer ?? {};
  const refs = {
    ...response?.rawData?.references, ...response?.references, ...response?.reference,
  };
  const number = clean(answer.po_number).toUpperCase();
  const rawRows = Array.isArray(answer.line_items) ? answer.line_items : [];
  const rows = rawRows.slice(0, 40).map((row, i) => ({
    description: clean(row?.description),
    amount: cents(row?.amount),
    rush: /\b(?:rush|expedit\w*|priority scheduling)\b/i.test(clean(row?.description)),
    reference: firstReference(refs.line_items?.[i]),
  }));
  return {
    number: clean(answer.invoice_number, 40),
    poNumber: /^[A-Z0-9][A-Z0-9-]{0,39}$/.test(number) ? number : "",
    currency: /^[a-z]{3}$/i.test(clean(answer.currency)) ? clean(answer.currency).toUpperCase() : "",
    total: cents(answer.amount_due),
    tax: cents(answer.sales_tax),
    changeOrder: clean(answer.change_order, 60),
    totalReference: firstReference(refs.amount_due),
    rows,
    rowsComplete: rawRows.length > 0 && rawRows.length <= 40 &&
      rows.every((row) => row.description && row.amount !== null),
  };
}

export function assess(invoice, lookup, policy) {
  const po = lookup.match;
  const comparable = po && invoice.total !== null && po.amount !== null &&
    invoice.currency === "USD" && po.currency === "USD";
  const delta = comparable ? invoice.total - po.amount : null;
  const rush = invoice.rows.filter((row) => row.rush && row.amount !== null && row.amount > 0);
  const rushTotal = rush.reduce((sum, row) => sum + row.amount, 0);
  const checks = [];
  const add = (title, state, detail) => checks.push({ title, state, detail });
  if (!invoice.number) add("Invoice number", "unknown", "No invoice number was extracted.");
  if (po) add("Approved purchase order", "pass", "Found one approved PO matching the extracted PO number.");
  else add("Approved purchase order", "unknown", lookup.reason);
  if (!comparable) {
    add("Invoice vs. PO", "unknown", "A unique USD PO and a readable USD invoice total are needed to compare amounts.");
  } else {
    add("Invoice vs. PO", delta > 0 ? "flag" : "pass",
      delta > 0 ? "The invoice exceeds the approved PO amount." : "The invoice does not exceed the approved PO amount.");
  }
  const lineTotal = invoice.rows.reduce((sum, row) => sum + (row.amount ?? 0), 0);
  const reconciled = invoice.rowsComplete && invoice.total !== null && invoice.tax !== null &&
    lineTotal + invoice.tax === invoice.total;
  if (!reconciled) add("Line-item reconciliation", "unknown", "Extracted line items and tax did not reconcile with the invoice total.");
  if (rush.length) {
    add("Rush or expediting fees", "flag", invoice.changeOrder
      ? "A change-order reference appears on the invoice. The reviewer must verify the authorization."
      : "A rush fee is present without a change-order number on the invoice.");
  } else {
    add("Rush or expediting fees", reconciled ? "pass" : "unknown", reconciled
      ? "No rush fee was found in the reconciled line items." : "The line items could not be fully verified.");
  }
  if (!policy.quote) add("Contract evidence", "unknown", "Box AI did not return a source excerpt. Open the agreement to verify the rule.");
  return {
    delta, rush, rushTotal, checks,
    outcome: checks.some((check) => check.state === "flag") ? "exception"
      : checks.some((check) => check.state === "unknown") ? "incomplete" : "clear",
  };
}

export function money(value, currency = "USD") {
  return value == null ? "Not available" : !/^[A-Z]{3}$/.test(currency ?? "") ? `${(value / 100).toFixed(2)} (currency unverified)` : new Intl.NumberFormat("en-US", {
    style: "currency", currency,
  }).format(value / 100);
}
