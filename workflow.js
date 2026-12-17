import { randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assess, invoiceFromExtract, money } from "./assessment.js";
import { makeReport } from "./report.js";

export const MAX_PDF_BYTES = 15 * 1024 * 1024;
export const hasPdfSignature = (bytes) => bytes.subarray(0, 5).toString("ascii") === "%PDF-";

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function newStore(dir) {
  const ready = mkdir(dir, { recursive: true, mode: 0o700 });
  const path = (id) => join(dir, `${id}.json`);
  const store = {
    async get(id) {
      if (!/^[\da-f-]{36}$/i.test(id)) throw new InputError("Case not found.", 404);
      await ready;
      try {
        return JSON.parse(await readFile(path(id), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") throw new InputError("Case not found.", 404);
        throw error;
      }
    },
    async save(state) {
      await ready;
      state.updatedAt = new Date().toISOString();
      const tmp = `${path(state.id)}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      await rename(tmp, path(state.id));
    },
    async list() {
      await ready;
      const files = (await readdir(dir)).filter((name) => /^[\da-f-]{36}\.json$/i.test(name));
      const cases = await Promise.all(files.map((name) => store.get(name.slice(0, -5))));
      return cases.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
  };
  return store;
}

const label = (state) => `Invoice review · v${state.active.version.number} · ${state.id.slice(0, 8)}`;
function newAssessment(file, fallbackNumber = 1) {
  if (!file.fileVersion?.id) throw new InputError("Box did not identify the uploaded version. Check the file in Box before retrying.", 502);
  return { version: { id: file.fileVersion.id, number: String(file.versionNumber ?? fallbackNumber) } };
}
const invoiceMoney = (invoice, total = invoice.total) => money(total, invoice.currency);
const safeName = (name) => name.replace(/[^A-Za-z0-9 ._()-]/g, "_").trim().slice(0, 120);
const stamp = (value) => typeof value === "string" ? value : value?.value ?? null;

function logFailure(stage, error) {
  // SDK error objects can include serialized auth requests. Never log the full object.
  const code = error?.responseInfo?.statusCode;
  console.warn(`[invoice-demo] ${stage} failed${Number.isInteger(code) ? ` (Box HTTP ${code})` : ""}`);
}

export function makeWorkflow({ box, store, wait = delay, boxWebOrigin = "https://app.box.com" }) {
  const fileUrl = (id) => `${boxWebOrigin}/file/${encodeURIComponent(id)}`;
  const running = new Set();
  const starting = new Map();
  const save = (state) => store.save(state);
  const collect = async (id, work) => {
    if (running.has(id)) throw new InputError("This case is already being updated. Try again in a moment.", 409);
    running.add(id);
    try { return await work(await store.get(id)); }
    finally { running.delete(id); }
  };
  const run = async (state, stage, work) => {
    const previousError = state.error;
    state.error = null;
    let unchanged = false;
    try {
      unchanged = (await work()) === false;
    } catch (error) {
      logFailure(stage, error);
      state.error = error instanceof InputError ? error.message
        : `${stage} could not finish. Check Box access and retry this step.`;
    }
    if (!unchanged || previousError) await save(state);
    return state;
  };
  async function current(state) {
    let file;
    try {
      file = await box.readFile(state.file.id);
    } catch (error) {
      if (error?.responseInfo?.code === "trashed") {
        throw new InputError("This invoice is in Box Trash. Restore it in Box or start a new case.", 404);
      }
      if (error?.responseInfo?.statusCode === 404) {
        throw new InputError("This invoice is no longer available to the configured Box user.", 404);
      }
      throw error;
    }
    if (file.fileVersion?.id !== state.active.version.id) {
      throw new InputError("The Box file changed outside this review. Start a new case to assess the latest file.", 409);
    }
    return file;
  }
  async function metadata(state) {
    const { invoice, assessment, version, assignmentId } = state.active;
    try {
      await box.setInvoiceMetadata(state.file.id, {
        invoiceNumber: invoice.number, poNumber: invoice.poNumber,
        invoiceTotal: invoice.total === null ? "" : (invoice.total / 100).toFixed(2),
        currency: invoice.currency, assessment: assessment.outcome,
        reviewStatus: state.stage, reviewedVersionId: version.id,
        reviewAssignmentId: assignmentId ?? "", decisionRecordId: state.report?.id ?? "",
      });
      delete state.metadataWarning;
    } catch (error) {
      logFailure("Invoice metadata", error);
      state.metadataWarning = "Box did not update the invoice metadata. The case and Box task are still available.";
    }
  }
  async function extractWithRetry(fileId) {
    let response, failure;
    for (const ms of [0, 1500, 3000]) {
      if (ms) await wait(ms);
      try {
        response = await box.extractInvoice(fileId);
        const values = response?.answer ?? {};
        if (values.po_number || values.invoice_number || values.amount_due != null || values.line_items?.length) return response;
      } catch (error) {
        failure = error;
        if (![409, 422, 429, 502, 503, 504].includes(error?.responseInfo?.statusCode)) throw error;
      }
    }
    // An empty result is incomplete evidence, never a pass.
    if (response) return response;
    throw failure ?? new Error("No response from Box AI.");
  }
  async function process(state) {
    return run(state, "Invoice assessment", async () => {
      const a = state.active;
      await current(state);
      if (!a.invoice) {
        a.invoice = invoiceFromExtract(await extractWithRetry(state.file.id));
        await current(state);
        await save(state);
      }
      if (!a.lookup) {
        a.lookup = await box.lookupPo(a.invoice.poNumber);
        await save(state);
      }
      if (!a.policy) {
        a.policy = await box.getPolicy();
        await save(state);
      }
      a.assessment ??= assess(a.invoice, a.lookup, a.policy);
      const message = `${label(state)}. ${a.invoice.number || "Invoice"} · ${a.invoice.poNumber || "PO not found"} · ${invoiceMoney(a.invoice)}. ${
        a.assessment.delta > 0 ? `${money(a.assessment.delta)} over the approved PO. ` : ""
      }${a.assessment.rushTotal ? `Rush fees: ${invoiceMoney(a.invoice, a.assessment.rushTotal)}. ` : ""}${
        a.assessment.outcome === "clear" ? "No discrepancy found. " : "See the assessment and source evidence. "
      }Approve or reject this invoice version.`;
      await current(state);
      if (!a.taskId) {
        const task = await box.createTask(state.file.id, message);
        a.taskId = task.id;
        await save(state);
      }
      if (!a.assignmentId) {
        const assignment = await box.assignTask(a.taskId);
        a.assignmentId = assignment.id;
        await save(state);
      }
      if (!a.commentAttempted) {
        a.commentAttempted = true;
        try {
          await box.addEvidenceComment(state.file.id, [
            message, a.lookup.match ? `Approved PO: ${fileUrl(a.lookup.match.id)}` : "",
            a.policy.fileId ? `Agreement: ${fileUrl(a.policy.fileId)}` : "",
          ].filter(Boolean).join("\n"));
        } catch (error) { logFailure("Evidence comment", error); }
      }
      state.stage = "review";
      await metadata(state);
    });
  }
  async function finalize(state) {
    state.stage = "finalizing";
    await save(state);
    return run(state, "Decision record", async () => {
      await current(state);
      const { active: a } = state;
      if (!state.report) {
        const prior = state.revisions.at(-1);
        if (a.summary === undefined) {
          const factText = [
            `The reviewer approved version ${a.version.number}; invoice amount ${invoiceMoney(a.invoice)}.`,
            a.lookup.match ? `Approved PO ${a.invoice.poNumber}: ${money(a.lookup.match.amount, a.lookup.match.currency ?? "")}.` : "No unique PO was verified.",
            prior?.invoice ? `Previous version was ${prior.decision?.status}, total ${invoiceMoney(prior.invoice)}; rush fees ${invoiceMoney(prior.invoice, prior.assessment.rushTotal)}.` : "",
          ].filter(Boolean).join(" ");
          try { a.summary = await box.summarize({ fileId: state.file.id, poId: a.lookup.match?.id, factText }); }
          catch (error) {
            logFailure("Box AI decision summary", error);
            a.summary = "";
            state.summaryWarning = "Box AI summary was unavailable. The PDF contains the recorded evidence and decision.";
          }
          await save(state);
        }
        await current(state);
        const pdf = await makeReport(state, a.summary, fileUrl);
        const name = `${safeName(a.invoice.number || "Invoice")}-v${a.version.number}-Decision-Record-${state.id.slice(0, 8)}.pdf`;
        const report = await box.uploadReport(name, pdf);
        state.report = { id: report.id, name: report.name };
        await save(state);
      }
      const verifiedFile = await current(state);
      const base = safeName(state.originalName.replace(/\.pdf$/i, "")) || "Invoice";
      const moved = await box.moveApproved(verifiedFile, `${state.id.slice(0, 8)} - ${base}.pdf`);
      if (moved?.name) state.file.name = moved.name;
      state.stage = "approved";
      await metadata(state);
    });
  }
  return {
    list: () => store.list(),
    get: (id) => store.get(id),
    async uploadSession() {
      try { return await box.issueUploadSession(); }
      catch (error) {
        logFailure("Box Uploader session", error);
        throw new InputError("Could not start Box Content Uploader. Check the managed user's access to Invoice Inbox.", 502);
      }
    },
    async startUploaded(fileId) {
      if (typeof fileId !== "string" || !/^[1-9]\d{0,29}$/.test(fileId)) {
        throw new InputError("Box did not provide a valid uploaded file ID.");
      }
      if (starting.has(fileId)) return starting.get(fileId);
      const start = (async () => {
        const existing = (await store.list()).find(({ file }) => file.id === fileId);
        if (existing) return existing;
        const file = await box.readFile(fileId);
        if (file.parent?.id !== box.uploadTarget.folderId || file.createdBy?.id !== box.uploadTarget.userId) {
          throw new InputError("The uploaded file must be in Invoice Inbox and belong to this upload session's Box user.", 403);
        }
        if (!/\.pdf$/i.test(file.name ?? "")) throw new InputError("Choose one PDF invoice.");
        if (!Number.isSafeInteger(file.size) || file.size < 5) throw new InputError("The uploaded file is not a readable PDF.");
        if (file.size > MAX_PDF_BYTES) throw new InputError("Choose a PDF under 15 MB.", 413);
        const active = newAssessment(file);
        if (active.version.number !== "1") throw new InputError("Start a case with a new Box file, not a new version of an existing one.", 409);
        if (!hasPdfSignature(await box.readPdfHeader(fileId, active.version.id))) {
          throw new InputError("The uploaded file is not a readable PDF.");
        }
        const id = randomUUID();
        const state = {
          id, stage: "processing", file: { id: file.id, name: file.name }, originalName: file.name,
          revisions: [], active,
        };
        await save(state);
        return collect(id, process);
      })();
      starting.set(fileId, start);
      try { return await start; }
      finally { starting.delete(fileId); }
    },
    retry: (id) => collect(id, async (state) => {
      if (state.stage === "processing") return process(state);
      if (state.stage === "finalizing") return finalize(state);
      throw new InputError("There is no unfinished step to retry.", 409);
    }),
    correction: (id, file) => collect(id, async (state) => {
      if (state.stage !== "rejected") throw new InputError("A reviewer must reject this version before it can be corrected.", 409);
      const previous = await current(state);
      let upload;
      try { upload = await box.uploadVersion(previous, file.buffer); }
      catch (error) {
        logFailure("Correction upload", error);
        throw new InputError("Box could not upload the corrected version. Check file access and try again.", 502);
      }
      state.revisions.push(state.active);
      state.active = newAssessment(upload, state.revisions.length + 1);
      state.stage = "processing";
      await save(state);
      return process(state);
    }),
    refresh: (id, { deferFiling = false } = {}) => collect(id, async (state) => {
      if (state.stage === "finalizing") return deferFiling ? state : finalize(state);
      if (state.stage !== "review") return state;
      await run(state, "Review decision", async () => {
        await current(state);
        const assignment = await box.readAssignment(state.active.assignmentId);
        const decision = assignment.resolutionState;
        if (decision !== "approved" && decision !== "rejected") return false;
        await current(state);
        state.active.decision = { status: decision, by: assignment.assignedTo?.name, at: stamp(assignment.completedAt) };
        state.stage = decision === "approved" ? "finalizing" : "rejected";
        if (decision === "rejected") await metadata(state);
      });
      return state.stage === "finalizing" && !deferFiling ? finalize(state) : state;
    }),
    async preview(id, target) {
      const state = await store.get(id);
      if (target === "invoice") await current(state);
      const fileId = ({
        invoice: state.file.id, po: state.active.lookup?.match?.id,
        msa: state.active.policy?.fileId, report: state.report?.id,
      })[target];
      if (!["invoice", "po", "msa", "report"].includes(target) || !fileId) throw new InputError("Document not available.", 404);
      return { fileId, ...await box.preview(fileId) };
    },
  };
}
