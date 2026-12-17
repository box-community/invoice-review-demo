const $ = (selector) => document.querySelector(selector);
const workspace = $("#workspace");
const intake = $("#intake");
const statusBar = $("#global-status");
const newCase = $("#new-case");
const uploaderPane = $("#box-uploader");
const uploaderStatus = $("#uploader-status");
const uploaderRetry = $("#uploader-retry");
let uploader;
let loadingUploader = false;
let uploadedFileId = null;
let busy = false;
let current = null;
let previewToken = 0;
let reviewCheckInFlight = false;
const money = (cents, currency = "USD") => {
  if (cents == null) return "—";
  if (!/^[A-Z]{3}$/.test(currency ?? "")) return `${(cents / 100).toFixed(2)} (currency unverified)`;
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
};
const boxUrl = (id) => `${current.boxWebOrigin}/file/${encodeURIComponent(id)}`;
const stages = {
  processing: ["Assessment incomplete", "flag"],
  review: ["Awaiting Box review", ""],
  rejected: ["Rejected · correction needed", "bad"],
  finalizing: ["Approved · filing in Box", ""],
  approved: ["Approved · filed in Box", "good"],
};

function node(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (key.startsWith("on")) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value !== false && value != null) el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) if (child != null) el.append(child);
  return el;
}
const link = (name, id, className) => node("a", {
  href: boxUrl(id), class: className, target: "_blank", rel: "noopener noreferrer",
}, name);
const badge = (text, tone = "") => node("span", { class: `status ${tone}` }, text);
const action = (label, handler, primary = false) => node("button", {
  type: "button", class: `button ${primary ? "primary" : "secondary"}`, "data-action": true, onClick: handler,
}, label);

function notice(text = "", type = "", loading = false) {
  statusBar.className = `notice ${type}`;
  statusBar.replaceChildren(...(loading ? [node("span", { class: "spinner", "aria-hidden": "true" })] : []), text);
  statusBar.hidden = !text;
}
function setBusy(next) {
  busy = next;
  for (const control of document.querySelectorAll("[data-action]")) control.disabled = next;
  newCase.disabled = next;
}
async function request(path, options) {
  const response = await fetch(path, options);
  let data;
  try { data = await response.json(); }
  catch { throw new Error("The app did not return a readable response."); }
  if (!response.ok) throw Object.assign(new Error(data.error || "Something went wrong."), { status: response.status });
  return data;
}
async function perform(message, work) {
  if (busy) return;
  notice(message, "", true);
  setBusy(true);
  try {
    const state = await work();
    show(state);
    notice(state.error ?? "", state.error ? "error" : "");
    return state;
  } catch (error) {
    notice(error.message, "error");
  } finally { setBusy(false); }
}

const reviewPost = (id, path) => request(`/api/cases/${id}/${path}`, { method: "POST" });

async function fileApproved(id) {
  const state = await perform("Approved in Box. Saving the decision record…", () => reviewPost(id, "retry"));
  if (state?.stage === "approved" && current === state) {
    notice("Approved invoice and decision record filed in Box.");
  }
}

async function syncReview({ automatic = true } = {}) {
  const pending = current;
  if (!pending || busy || reviewCheckInFlight) return;
  if (automatic && (document.hidden || pending.error)) return;
  if (pending.stage === "finalizing") return fileApproved(pending.id);
  if (pending.stage !== "review") return;
  reviewCheckInFlight = true;
  if (!automatic) notice("Checking for a decision in Box…", "", true);
  try {
    const state = await reviewPost(pending.id, "refresh?deferFiling=1");
    if (current !== pending || busy) return;
    if (state.stage !== pending.stage || state.error !== pending.error) show(state);
    if (state.error) notice(state.error, "error");
    else if (state.stage === "finalizing") await fileApproved(state.id);
    else if (state.stage === "rejected") notice("Box recorded the rejection. You can upload the corrected PDF now.");
    else notice(automatic ? "" : "Still waiting for the reviewer in Box.");
  } catch (error) {
    if (current === pending && !busy && (error.status !== 409 || !automatic)) notice(error.message, "error");
  } finally { reviewCheckInFlight = false; }
}

window.addEventListener("focus", () => syncReview());
document.addEventListener("visibilitychange", () => syncReview());
window.setInterval(() => syncReview(), 5000);

function sendFile(url, file) {
  const data = new FormData();
  data.append("invoice", file);
  return request(url, { method: "POST", body: data });
}

function closeUploader() {
  if (uploader) {
    uploader.removeAllListeners();
    uploader.hide();
    uploader = null;
  }
  uploaderPane.hidden = true;
}

function uploaderMessage(text = "", retryLabel = "") {
  uploaderStatus.textContent = text;
  uploaderStatus.hidden = !text;
  uploaderRetry.textContent = retryLabel;
  uploaderRetry.hidden = !retryLabel;
}

function validateUpload(config) {
  if (String(config.method).toLowerCase() !== "options" || !config.data?.parent) return config;
  const { name, size } = config.data;
  if (/\.pdf$/i.test(name ?? "") && size >= 5 && size <= 15 * 1024 * 1024) return config;
  const message = "Choose one PDF invoice, 15 MB or smaller.";
  throw Object.assign(new Error(message), { response: { data: { status: 400, code: "invalid_invoice", message } } });
}

async function assessUpload(fileId) {
  let startError;
  uploaderMessage();
  const state = await perform("Uploaded to Box. Running the assessment…", async () => {
    try {
      return await request("/api/cases", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fileId }),
      });
    } catch (error) {
      startError = error;
      throw error;
    }
  });
  if (!state && !current) {
    if ([400, 403, 409, 413].includes(startError?.status)) uploadedFileId = null;
    uploaderMessage("The file was uploaded to Box, but the assessment did not start.",
      uploadedFileId ? "Retry assessment" : "Choose another PDF");
  }
}

async function mountUploader() {
  if (current || uploader || loadingUploader) return;
  loadingUploader = true;
  uploaderMessage("Loading Box Content Uploader…");
  try {
    const ContentUploader = window.Box?.ContentUploader;
    if (!ContentUploader) throw new Error("Could not load Box Content Uploader from the Box CDN. Reload to try again.");
    const { folderId, accessToken } = await request("/api/uploader/session", { method: "POST" });
    if (current) return;
    uploader = new ContentUploader();
    uploader.addListener("upload", (file) => {
      if (!file?.id || current || busy) return;
      uploadedFileId = file.id;
      // Allow the Box widget to finish dispatching its upload event before unmounting it.
      window.setTimeout(() => {
        if (uploadedFileId !== file.id || current || busy) return;
        closeUploader();
        assessUpload(file.id);
      }, 0);
    });
    uploader.addListener("error", ({ error } = {}) => {
      if (error?.code === "invalid_invoice") notice(error.message, "error");
      else if (error?.code === "cors_origin_not_whitelisted") {
        notice(`Box blocked this origin. Add ${location.origin} to CORS Domains in the Box Developer Console, then reload.`, "error");
      } else if (error?.code === "ERR_NETWORK") {
        notice("The browser couldn't reach Box. Reload and retry. If it persists, check the failed request in DevTools → Network.", "error");
      } else if (error?.status === 401) {
        notice("The Box upload session expired. Reload the page to try again.", "error");
      } else notice("Box did not upload the PDF. Try again in the Box uploader.", "error");
    });
    uploaderPane.hidden = false;
    uploader.show(folderId, accessToken, {
      container: "#box-uploader", fileLimit: 1, overwrite: false, onClose: null,
      requestInterceptor: validateUpload,
    });
    uploaderMessage();
  } catch (error) {
    closeUploader();
    uploaderMessage(error.message, "Retry uploader");
  } finally { loadingUploader = false; }
}

uploaderRetry.addEventListener("click", () => {
  if (busy) return;
  notice();
  if (uploadedFileId) assessUpload(uploadedFileId);
  else mountUploader();
});

async function historyView() {
  try {
    const { cases } = await request("/api/cases");
    $("#history").hidden = !cases.length;
    $("#case-list").replaceChildren(...cases.map((item) => node("li", null, node("button", {
      type: "button", class: "case-button",
      onClick: () => perform("Opening invoice…", () => request(`/api/cases/${item.id}`)),
    }, node("strong", null, item.number || item.originalName), badge(...stages[item.stage])))));
  } catch (error) { notice(error.message, "error"); }
}
newCase.addEventListener("click", () => {
  current = null;
  previewToken++;
  history.replaceState(null, "", "/");
  workspace.hidden = true;
  intake.hidden = false;
  newCase.hidden = true;
  notice();
  $("#intake-title").focus();
  historyView();
  mountUploader();
});

function makePreview(state) {
  const docs = [["invoice", "Invoice", state.file.id], ["po", "Approved PO", state.active.lookup?.match?.id],
    ["msa", "Agreement", state.active.policy?.fileId], ["report", "Decision record", state.report?.id]]
    .filter(([, , id]) => id);
  const tabs = node("div", { class: "pane-tabs", role: "group", "aria-label": "Preview document" });
  const preview = node("div", { class: "preview" });
  const source = link("Open source in Box ↗", state.file.id);
  const placeholder = (message) => node("div", { class: "preview-empty", role: "status" }, node("p", null, message));
  async function select(doc) {
    const [target, name, fileId] = doc;
    const token = ++previewToken;
    source.href = boxUrl(fileId);
    for (const button of tabs.children) button.setAttribute("aria-pressed", String(button.dataset.target === target));
    preview.replaceChildren(placeholder(`Opening ${name.toLowerCase()} from Box…`));
    let message = "Embedded preview is unavailable.";
    for (const delay of [0, 750, 1500, 2500, 4000]) {
      if (delay) await new Promise((resolve) => window.setTimeout(resolve, delay));
      if (token !== previewToken) return;
      try {
        const { embedUrl, preparing } = await request(`/api/cases/${state.id}/preview/${target}`);
        if (token !== previewToken) return;
        if (embedUrl) {
          preview.replaceChildren(node("iframe", {
            src: embedUrl, title: `${name} preview in Box`, referrerpolicy: "no-referrer", allowfullscreen: true,
          }));
          return;
        }
        if (target !== "invoice" && target !== "report" && !preparing) break;
        message = `Box is still preparing the ${name.toLowerCase()} preview.`;
        preview.replaceChildren(placeholder(message));
      } catch (error) {
        message = error.message;
        if (![502, 503, 504].includes(error.status)) break;
      }
    }
    if (token === previewToken) preview.replaceChildren(node("div", { class: "preview-empty" },
      message, node("div", { class: "action-row" }, action("Retry preview", () => select(doc)),
        link(`Open ${name.toLowerCase()} in Box`, fileId, "button secondary"))));
  }
  tabs.append(...docs.map((doc) => node("button", {
    type: "button", "data-target": doc[0], "aria-pressed": "false", onClick: () => select(doc),
  }, doc[1])));
  return {
    panel: node("section", { class: "panel", "aria-label": "Box preview" },
      node("div", { class: "panel-head preview-head" }, node("h2", null, "Box preview"), source, tabs), preview),
    openDefault: () => select(docs.find(([target]) => target === "report") ?? docs[0]),
  };
}

function metric(label, value) {
  return node("div", { class: "metric" }, node("span", null, label), node("strong", null, value));
}
function evidence(label, value, fileId, linkText) {
  return node("div", { class: "evidence" }, node("h3", { class: "section-title" }, label),
    value ? node("p", null, value) : null, fileId ? link(linkText, fileId) : null);
}

function assessment(state) {
  const { active: a } = state;
  const heading = node("div", { class: "panel-head" }, node("h2", null, "First-pass assessment"), badge("Box AI + Query"));
  if (!a.assessment) {
    return node("section", { class: "panel" }, heading, node("div", { class: "panel-body" },
      node("p", null, "No completed assessment for this version yet. Retry processing to continue.")));
  }
  const score = a.assessment;
  const po = a.lookup?.match;
  const headingText = score.delta > 0 ? `${money(score.delta)} over the approved PO`
    : score.outcome === "exception" ? "An invoice exception needs review"
      : score.outcome === "incomplete" ? "Some evidence needs verification" : "No discrepancy found";
  const prefix = score.outcome === "clear" ? "Ready for review" : score.outcome === "exception" ? "Exception found" : "Incomplete evidence";
  const rushEvidence = score.rush.map((row) =>
    `${row.description} · ${money(row.amount, a.invoice.currency)}${row.reference?.page ? ` · p. ${row.reference.page}` : ""}${row.reference?.text ? ` — “${row.reference.text}”` : ""}`).join("; ");
  const poEvidence = po ? `${a.invoice.poNumber} · Approved · ${money(po.amount, po.currency ?? "")}` : a.lookup?.reason;
  const totalRef = a.invoice.totalReference;
  const query = a.lookup?.trace;
  return node("section", { class: "panel" }, heading, node("div", { class: "panel-body" },
    node("div", { class: `summary ${score.outcome !== "clear" ? "flag" : ""}` },
      node("p", { class: "eyebrow" }, prefix), node("h3", null, headingText),
      node("p", null, "An automated assessment, not an approval or a payment.")),
    node("div", { class: "metrics" },
      metric("Invoice total (USD)", a.invoice.currency === "USD" ? money(a.invoice.total) : "—"),
      metric("PO amount (USD)", po?.currency === "USD" ? money(po.amount) : "—"),
      metric("Difference (USD)", money(score.delta))),
    node("ul", { class: "check-list", "aria-label": "Assessment checks" },
      score.checks.map((check) => node("li", null,
        node("div", null, node("strong", null, check.title), node("p", null, check.detail)),
        badge(check.state === "pass" ? "Matched" : check.state === "flag" ? "Flagged" : "Check",
          check.state === "pass" ? "good" : "flag")))),
    evidence("Matched purchase order", poEvidence, po?.id, "Open PO in Box"),
    rushEvidence ? evidence("Extracted invoice row", rushEvidence, state.file.id, "Open invoice in Box") : null,
    totalRef ? evidence("Invoice total source", `“${totalRef.text}”${totalRef.page ? ` · p. ${totalRef.page}` : ""}`, null) : null,
    a.policy?.answer ? evidence("Box AI contract finding", a.policy.answer, null) : null,
    evidence("Contract evidence", a.policy?.quote || "No source excerpt returned. Open the agreement to review.", a.policy?.fileId, "Open agreement in Box"),
    query ? node("details", null, node("summary", null, "How Box Query matched this PO"),
      node("pre", null, `${query.endpoint} · ${query.version}\n${query.predicate}\n${JSON.stringify(query.params)}\nFolder ${query.folderId} · ${query.count}${query.more ? "+" : ""} matches`)) : null,
    a.invoice.rows.length ? node("details", null, node("summary", null, "Extracted line items"),
      node("ul", { class: "check-list" }, a.invoice.rows.map((row) => node("li", null,
        node("span", null, row.description || "Unreadable row"), node("strong", null, money(row.amount, a.invoice.currency)))))) : null,
  ));
}

function review(state) {
  const route = `/api/cases/${state.id}`;
  const post = (part) => request(`${route}/${part}`, { method: "POST" });
  const boxButton = link("Open review in Box ↗", state.file.id, "button primary");
  let content;
  if (state.stage === "processing") {
    content = [node("p", { class: "small" }, "The uploaded version is saved in Box. Retry only the unfinished assessment steps."),
      action("Retry assessment", () => perform("Running the remaining assessment steps…", () => post("retry")), true)];
  } else if (state.stage === "review") {
    content = [node("p", { class: "small" }, "Approve or reject this version in Box, then return here. This page checks for the decision automatically."),
      node("div", { class: "action-row" }, boxButton, action("Check now", () => syncReview({ automatic: false })))];
  } else if (state.stage === "rejected") {
    const corrected = node("input", { type: "file", name: "invoice", id: "correction", accept: ".pdf,application/pdf", required: true, "data-action": true });
    content = [node("p", { class: "small" }, "Box recorded a rejection. A correction updates this same Box file and gets a new review task."),
      node("form", { class: "revision-form", onSubmit: (event) => {
        event.preventDefault();
        if (corrected.files[0]) perform("Uploading a new Box version and assessing the correction…", () => sendFile(`${route}/versions`, corrected.files[0]));
      } }, node("label", { for: "correction", class: "small" }, "Corrected invoice PDF"), corrected,
      node("button", { class: "button primary", type: "submit", "data-action": true }, "Upload corrected PDF"))];
  } else if (state.stage === "finalizing") {
    content = [node("p", { class: "small" }, state.error
      ? "Approval is recorded. Retry to finish filing the invoice and decision record."
      : "Approval is recorded. The app is filing the invoice and decision record in Box."),
      action("Finish filing in Box", () => fileApproved(state.id), true)];
  } else {
    content = [node("p", { class: "small" }, "The invoice is approved for handoff. The uploaded PDF records the evidence and human decision."),
      node("div", { class: "action-row" },
        state.report && link("Open decision record ↗", state.report.id, "button primary"),
        link("Open approved invoice ↗", state.file.id, "button secondary"))];
  }
  const versions = [...state.revisions, state.active].reverse();
  return node("section", { class: "panel workflow-panel", "aria-labelledby": "review-title" },
    node("div", { class: "panel-head" }, node("h2", { id: "review-title", tabindex: "-1" }, "Human review"), badge(...stages[state.stage])),
    node("div", { class: "panel-body" }, content,
      state.active.decision ? node("p", { class: "small" },
        `Box decision: ${state.active.decision.status}${state.active.decision.by ? ` by ${state.active.decision.by}` : ""}.`) : null,
      node("ul", { class: "versions", "aria-label": "Reviews by invoice version" },
        versions.map((revision) => node("li", null,
          node("strong", null, `Box version ${revision.version.number}`),
          node("p", null, `${revision.decision?.status ?? (revision.taskId ? "Pending review" : "Assessing")} · ${money(revision.invoice?.total, revision.invoice?.currency ?? "")}`)))),
      state.metadataWarning ? node("p", { class: "notice warn" }, state.metadataWarning) : null,
      state.summaryWarning ? node("p", { class: "notice warn" }, state.summaryWarning) : null,
    ));
}

function show(state) {
  const firstView = current?.id !== state.id;
  current = state;
  uploadedFileId = null;
  closeUploader();
  history.replaceState(null, "", `/#${state.id}`);
  const title = node("h1", { tabindex: "-1" }, state.active.invoice?.number || state.originalName);
  const preview = makePreview(state);
  workspace.replaceChildren(node("header", { class: "workspace-head" },
    node("div", null, node("p", { class: "eyebrow" }, "INVOICE WORKSPACE"), title,
      node("p", { class: "small" }, `Box version ${state.active.version.number} · ${state.originalName}`)),
    node("div", { class: "action-row" }, link("Open invoice in Box ↗", state.file.id, "button secondary"),
      action("Go to human review", () => $("#review-title").focus()))),
  node("div", { class: "workspace-grid" }, preview.panel,
    node("div", null, assessment(state), review(state))));
  intake.hidden = true;
  workspace.hidden = false;
  newCase.hidden = false;
  if (firstView) title.focus();
  preview.openDefault();
}

const initialId = location.hash.slice(1);
if (/^[\da-f-]{36}$/i.test(initialId)) {
  perform("Opening invoice…", () => request(`/api/cases/${initialId}`));
} else {
  historyView();
  mountUploader();
}
