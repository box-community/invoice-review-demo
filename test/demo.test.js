import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BoxClient } from "box-node-sdk";
import { NetworkSession } from "box-node-sdk/networking";
import { assess, cents, invoiceFromExtract } from "../assessment.js";
import { configFromEnv, createBoxGateway } from "../box.js";
import { createApp } from "../server.js";
import { makeWorkflow, newStore } from "../workflow.js";

const po = { id: "1042", name: "Approved PO.pdf", amount: 1200000, currency: "USD" };
const policy = { fileId: "74", quote: "Section 4.2 requires written approval for rush fees." };
const baseRows = [{ description: "Installation", amount: 12000 }];
const extract = (corrected = false) => ({ answer: {
  invoice_number: "INV-1042", po_number: "PO-1042", currency: "USD",
  amount_due: corrected ? 12000 : 12750, sales_tax: 0,
  line_items: corrected ? baseRows : [...baseRows, { description: "Rush fee", amount: 750 }],
} });

test("runtime requires a managed Box user and accepts only a Box web origin", () => {
  const env = {
    BOX_CLIENT_ID: "demo", BOX_CLIENT_SECRET: "demo", BOX_ENTERPRISE_ID: "123",
    BOX_USER_ID: "32", BOX_REVIEWER_USER_ID: "32", BOX_INBOX_FOLDER_ID: "1",
    BOX_APPROVED_FOLDER_ID: "2", BOX_PURCHASE_ORDERS_FOLDER_ID: "3", BOX_MSA_FILE_ID: "74",
    BOX_PO_TEMPLATE_SCOPE: "enterprise_123", BOX_PO_TEMPLATE_KEY: "purchaseOrder",
    BOX_WEB_ORIGIN: "https://demo.app.box.com/",
  };
  assert.equal(configFromEnv(env).boxWebOrigin, "https://demo.app.box.com");
  assert.throws(() => configFromEnv({ ...env, BOX_USER_ID: "" }), /BOX_USER_ID/);
  assert.throws(() => configFromEnv({ ...env, BOX_WEB_ORIGIN: "https://unrelated.example" }), /BOX_WEB_ORIGIN/);
  assert.throws(() => createBoxGateway({}), /managed BOX_USER_ID/);
});

test("assessment flags the $750 rush fee and keeps empty or incomplete evidence out of the clear state", () => {
  const flag = assess(invoiceFromExtract(extract()), { match: po }, policy);
  assert.equal(flag.outcome, "exception");
  assert.equal(flag.rushTotal, 75000);
  assert.equal(flag.delta, 75000);
  assert.equal(assess(invoiceFromExtract(extract(true)), { match: po }, policy).outcome, "clear");
  assert.equal(assess(invoiceFromExtract({ answer: {} }), { match: null, reason: "Missing PO" }, policy).outcome, "incomplete");
  assert.equal(assess(invoiceFromExtract({ answer: { ...extract(true).answer, sales_tax: undefined } }), { match: po }, policy).outcome, "incomplete");
  assert.equal(cents("12.34"), 1234);
  assert.equal(cents(1.001), null);
});

test("Box SDK sends the v2026.0 query and preserves nested enterprise fields", async () => {
  const sent = [];
  const queryRows = [{
    id: po.id, type: "file", box: { item: { name: po.name } },
    enterprise_123: { purchaseOrder: { poNumber: "PO-1042", status: "Approved", approvedAmount: 12000, currency: "USD" } },
  }];
  const networkSession = new NetworkSession({
    networkClient: { async fetch(options) {
      sent.push(options);
      if (options.url.endsWith("/2.0/query")) {
        return { status: 200, data: { entries: queryRows, limit: 10, next_marker: null } };
      }
      if (options.url.endsWith("/2.0/ai/extract_structured")) {
        return { status: 200, data: {
          ...extract(), created_at: "2026-12-01T00:00:00Z", references: {
            amount_due: [{ page: 0, text: "$12,750.00" }],
            line_items: [null, { description: [{ page: 0, text: "Rush fee" }] }],
          },
        } };
      }
      throw new Error("Unexpected SDK request");
    } },
  });
  const box = createBoxGateway({
    poFolderId: "41", templateScope: "enterprise_123", templateKey: "purchaseOrder",
  }, new BoxClient({ networkSession }));
  const { match, trace } = await box.lookupPo("PO-1042");
  assert.deepEqual(match, po);
  assert.equal(trace.count, 1);
  assert.equal(sent[0].method, "POST");
  assert.equal(Object.entries(sent[0].headers).find(([key]) => key.toLowerCase() === "box-version")?.[1], "2026.0");
  assert.deepEqual(sent[0].data.query.ancestors, [{ id: "41", type: "folder" }]);
  assert.deepEqual(sent[0].data.query.params, { poNumber: "PO-1042", status: "Approved" });
  const invoice = invoiceFromExtract(await box.extractInvoice("77"));
  assert.equal(invoice.rows.length, 2);
  assert.deepEqual(invoice.totalReference, { text: "$12,750.00", page: 1 });
  assert.deepEqual(invoice.rows[1].reference, { text: "Rush fee", page: 1 });
  assert.equal(sent[1].data.include_reference, true);
  assert.equal(sent[1].data.ai_agent.id, "enhanced_extract_agent");
  assert.equal(sent[1].data.fields.at(-1).type, "table");
  assert.equal(sent[1].data.fields.at(-1).fields.length, 2);
});

test("ambiguous POs on separate query pages never supply an authoritative amount", async () => {
  const rows = [{ type: "file", id: "1" }, { type: "file", id: "2" }];
  const gateway = createBoxGateway({
    poFolderId: "41", templateScope: "enterprise_123", templateKey: "purchaseOrder",
  }, { query: { async createQueryV2026R0(request) {
    return request.marker ? { entries: [rows[1]] } : { entries: [rows[0]], nextMarker: "next" };
  } } });
  assert.equal((await gateway.lookupPo("PO-1042")).match, null);
});

test("Box Embed waits for a new PDF's preview assets instead of rendering a pending link", async () => {
  let state = "pending";
  const embedUrl = "https://demo.app.box.com/preview/expiring_embed/demo";
  const gateway = createBoxGateway({}, {
    files: { async getFileById(id, options) {
      assert.equal(id, "77");
      assert.ok(options.queryParams.fields.includes("expiring_embed_link"));
      return { expiringEmbedLink: { url: embedUrl }, representations: { entries: [{ representation: "jpg", status: { state } }] } };
    } },
  });
  assert.deepEqual(await gateway.preview("77"), { embedUrl: null, preparing: true });
  state = "success";
  assert.deepEqual(await gateway.preview("77"), { embedUrl, preparing: false });
});

test("HTTP intake verifies the Box file, keeps its ID for v2, and resumes filing without a duplicate report", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "invoice-desk-test-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const boxWebOrigin = "https://demo.app.box.com";
  let version = "1";
  let taskCount = 0;
  let reportUploads = 0;
  let moved = false;
  let failedMove = false;
  let failedAssignment = false;
  const decisions = new Map();
  const writes = [];
  const comments = [];
  const file = (name = "invoice.pdf") => ({
    id: "77", name, versionNumber: version, fileVersion: { id: `version-${version}` },
    parent: { id: moved ? "2" : "1" }, createdBy: { id: "32" }, size: 1024,
  });
  const box = {
    uploadTarget: { folderId: "1", userId: "32" },
    async issueUploadSession() { return { accessToken: "scoped-demo-token", expiresIn: 3600, folderId: "1" }; },
    async readFile(id) {
      if (id === "78") return { ...file(), id, parent: { id: "10" } };
      if (id === "79") return { ...file(), id, createdBy: { id: "33" } };
      if (id === "80") return { ...file("not-a-pdf.txt"), id };
      if (id === "81") return { ...file(), id, size: 20 * 1024 * 1024 };
      return { ...file(), id };
    },
    async readPdfHeader(id, uploadedVersion) {
      assert.equal(uploadedVersion, "version-1");
      return Buffer.from(id === "82" ? "wrong" : "%PDF-");
    },
    async uploadVersion(previous) {
      assert.equal(previous.id, "77");
      version = "2";
      return file();
    },
    async extractInvoice() { return extract(version === "2"); },
    async lookupPo() { return { match: po, trace: { count: 1 } }; },
    async getPolicy() { return policy; },
    async setInvoiceMetadata(id, patch) { writes.push(patch); },
    async addEvidenceComment(id, message) { comments.push(message); },
    async createTask(id, message) {
      assert.match(message, new RegExp(`v${version}`));
      return { id: `task-${++taskCount}` };
    },
    async assignTask(taskId) {
      if (!failedAssignment) { failedAssignment = true; throw new Error("temporary assignment failure"); }
      return { id: `assignee-${taskId}` };
    },
    async readAssignment(id) {
      return { resolutionState: decisions.get(id) ?? "incomplete", assignedTo: { name: "Demo reviewer" }, completedAt: { value: "2026-12-03T12:00:00Z" } };
    },
    async summarize({ factText }) {
      assert.match(factText, /Previous version was rejected/);
      return "Original rush fee was removed before the final approval.";
    },
    async uploadReport(name, bytes) {
      reportUploads++;
      assert.match(bytes.toString("ascii", 0, 5), /%PDF-/);
      assert.ok(bytes.length > 1000);
      assert.ok(bytes.includes(`${boxWebOrigin}/file/77`));
      return { id: "87", name };
    },
    async moveApproved(snapshot, name) {
      assert.equal(snapshot.id, "77");
      assert.match(name, /^[\da-f]{8} - invoice\.pdf$/);
      if (!failedMove) { failedMove = true; throw new Error("temporary move failure"); }
      moved = true;
    },
    async preview(id) { return { embedUrl: `https://app.box.com/preview/expiring_embed/${id}`, preparing: false }; },
  };
  const app = createApp(makeWorkflow({ box, store: newStore(dir), boxWebOrigin, wait: async () => {} }), { boxWebOrigin });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const host = `http://127.0.0.1:${server.address().port}`;
  const form = (filename = "invoice.pdf") => {
    const body = new FormData();
    body.append("invoice", new Blob(["%PDF-1.7\nsynthetic transport fixture"], { type: "application/pdf" }), filename);
    return body;
  };
  const home = await fetch(host);
  const homepage = await home.text();
  assert.match(homepage, /<h1 id="intake-title"[^>]*>Upload an invoice<\/h1>/);
  assert.match(homepage, /cdn01\.boxcdn\.net\/platform\/elements\/28\.1\.0\/en-US\/uploader\.js/);
  assert.match(homepage, /<details id="history" class="history" hidden>\s*<summary>Recent invoices<\/summary>/);
  const sessionUrl = `${host}/api/uploader/session`;
  assert.equal((await fetch(sessionUrl, { method: "POST", headers: { Origin: "https://example.test" } })).status, 403);
  const nonLocalHostStatus = await new Promise((resolve, reject) => {
    httpRequest(sessionUrl, { method: "POST", headers: { Host: "example.test" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject).end();
  });
  assert.equal(nonLocalHostStatus, 403);
  const session = await fetch(sessionUrl, { method: "POST", headers: { Origin: host } });
  assert.equal(session.headers.get("cache-control"), "no-store");
  assert.deepEqual(await session.json(), { accessToken: "scoped-demo-token", expiresIn: 3600, folderId: "1" });
  const intake = (fileId) => fetch(`${host}/api/cases`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fileId }),
  });
  for (const [fileId, status] of [["invalid", 400], ["78", 403], ["79", 403], ["80", 400], ["81", 413], ["82", 400]]) {
    assert.equal((await intake(fileId)).status, status, fileId);
  }
  const [response, repeated] = await Promise.all([intake("77"), intake("77")]);
  assert.equal(response.status, 201);
  let state = await response.json();
  assert.equal((await repeated.json()).id, state.id);
  const base = `${host}/api/cases/${state.id}`;
  const post = async (path, body) => {
    const response = await fetch(`${base}/${path}`, { method: "POST", body });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal(state.stage, "processing");
  assert.match(state.error, /could not finish/);
  state = await post("retry");
  assert.equal(state.stage, "review");
  assert.equal(taskCount, 1);
  assert.equal(state.boxWebOrigin, boxWebOrigin);
  assert.ok(comments[0].includes(`${boxWebOrigin}/file/${po.id}`));
  assert.equal(state.active.assessment.rushTotal, 75000);
  const pending = await post("refresh?deferFiling=1");
  assert.equal(pending.stage, "review");
  assert.equal(pending.updatedAt, state.updatedAt);
  assert.equal((await fetch(`${base}/preview/12345`)).status, 404);
  assert.equal((await fetch(`${base}/preview/report`)).status, 404);
  decisions.set(state.active.assignmentId, "rejected");
  state = await post("refresh");
  assert.equal(state.stage, "rejected");

  state = await post("versions", form());
  assert.equal(state.file.id, "77");
  assert.equal(state.active.version.number, "2");
  assert.equal(state.active.assessment.outcome, "clear");
  assert.equal(state.stage, "review");
  assert.notEqual(state.active.assignmentId, state.revisions[0].assignmentId);
  assert.equal(reportUploads, 0);

  decisions.set(state.active.assignmentId, "approved");
  state = await post("refresh?deferFiling=1");
  assert.equal(state.stage, "finalizing");
  assert.equal(state.active.decision.status, "approved");
  assert.equal(reportUploads, 0);
  state = await post("retry");
  assert.equal(state.stage, "finalizing");
  assert.equal(state.report.id, "87");
  assert.equal(moved, false);
  state = await post("retry");
  assert.equal(state.stage, "approved");
  assert.equal(moved, true);
  assert.equal(reportUploads, 1);
  assert.equal(writes.at(-1).reviewStatus, "approved");
  assert.equal((await (await fetch(`${base}/preview/report`)).json()).fileId, "87");
  assert.equal((await (await fetch(`${base}`)).json()).active.decision.by, "Demo reviewer");
});

test("an external Box version change cannot file an approval or preview the replacement as the reviewed invoice", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "invoice-desk-version-test-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const store = newStore(dir);
  const id = "13ed3047-c519-4597-baba-778af68d00d2";
  await store.save({
    id, stage: "review", file: { id: "77" }, revisions: [],
    active: { assignmentId: "41", version: { id: "original", number: "1" } },
  });
  let trashed = false;
  const workflow = makeWorkflow({ store, box: {
    async readFile() {
      if (trashed) throw Object.assign(new Error("Not found"), { responseInfo: { statusCode: 404, code: "trashed" } });
      return { id: "77", fileVersion: { id: "replacement" } };
    },
    async readAssignment() { assert.fail("Cannot act on an approval for a different version"); },
  } });
  const state = await workflow.refresh(id);
  assert.equal(state.stage, "review");
  assert.match(state.error, /changed outside this review/);
  await assert.rejects(() => workflow.preview(id, "invoice"), { status: 409 });
  trashed = true;
  await assert.rejects(() => workflow.preview(id, "invoice"), { status: 404, message: /Box Trash/ });
});
