import { BoxCcgAuth, BoxClient, CcgConfig } from "box-node-sdk";
import { Readable } from "node:stream";
import { cents } from "./assessment.js";

const item = (id) => ({ id, type: "file" });
const status = (err) => Number(err?.responseInfo?.statusCode);
const scalar = (key, displayName, type, prompt) => ({ key, displayName, type, prompt });
const fields = [
  scalar("invoice_number", "Invoice number", "string", "The printed invoice identifier, not the purchase order."),
  scalar("po_number", "Purchase order number", "string", "The printed purchase order number, not the invoice identifier."),
  scalar("currency", "Currency", "string", "The three-letter ISO currency printed on the invoice."),
  scalar("amount_due", "Amount due", "float", "The printed total amount due, including tax, as a number."),
  scalar("sales_tax", "Sales tax", "float", "The printed total sales tax as a number. Return 0 if explicitly shown as zero."),
  scalar("change_order", "Change order", "string", "The printed signed change-order reference number, only if actually present. Omit otherwise."),
  {
    key: "line_items", displayName: "Invoice line items", type: "table",
    prompt: "Each billable row exactly once, including any rush fee. Exclude tax, subtotals and totals.",
    fields: [
      { key: "description", type: "string", prompt: "The printed line item description." },
      { key: "amount", type: "float", prompt: "The extended total for this line, as a number." },
    ],
  },
];

export function configFromEnv(env) {
  const keys = {
    clientId: "BOX_CLIENT_ID", clientSecret: "BOX_CLIENT_SECRET", enterpriseId: "BOX_ENTERPRISE_ID",
    userId: "BOX_USER_ID", reviewerId: "BOX_REVIEWER_USER_ID", inboxId: "BOX_INBOX_FOLDER_ID", approvedId: "BOX_APPROVED_FOLDER_ID",
    poFolderId: "BOX_PURCHASE_ORDERS_FOLDER_ID", msaId: "BOX_MSA_FILE_ID",
    templateScope: "BOX_PO_TEMPLATE_SCOPE", templateKey: "BOX_PO_TEMPLATE_KEY",
  };
  const missing = Object.values(keys).filter((key) => !env[key]?.trim());
  if (missing.length) throw new Error(`Fill in the app's .env: ${missing.join(", ")}`);
  const result = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, env[key].trim()]));
  result.port = Number(env.PORT || 3001);
  result.boxWebOrigin = (env.BOX_WEB_ORIGIN?.trim() || "https://app.box.com").replace(/\/$/, "");
  if (!/^https:\/\/(?:[a-z0-9-]+\.)?app\.box\.com$/i.test(result.boxWebOrigin)) {
    throw new Error("BOX_WEB_ORIGIN must be https://app.box.com or your enterprise's https://<subdomain>.app.box.com origin.");
  }
  if (![result.enterpriseId, result.userId, result.reviewerId, result.inboxId, result.approvedId, result.poFolderId, result.msaId]
    .every((id) => /^\d+$/.test(id))) {
    throw new Error("Box file, folder, enterprise, and user IDs must contain only digits.");
  }
  if (!/^enterprise_\d+$/.test(result.templateScope) || !/^[A-Za-z0-9_-]+$/.test(result.templateKey)) {
    throw new Error("Use an explicit enterprise_… scope and the Box metadata template key.");
  }
  if (!Number.isInteger(result.port) || result.port < 1 || result.port > 65535) throw new Error("Invalid PORT.");
  if (new Set([result.inboxId, result.approvedId, result.poFolderId]).size !== 3 ||
    [result.inboxId, result.approvedId, result.poFolderId].includes("0")) {
    throw new Error("Configure distinct Inbox, Approved, and Purchase Orders folders below the Box root.");
  }
  return result;
}

export function createBoxGateway(config, providedClient) {
  const client = providedClient ?? (() => {
    if (!/^\d+$/.test(config.userId ?? "")) throw new Error("A managed BOX_USER_ID is required.");
    const auth = new BoxCcgAuth({
      config: new CcgConfig({
        clientId: config.clientId, clientSecret: config.clientSecret, enterpriseId: config.enterpriseId,
      })
    });
    return new BoxClient({ auth: auth.withUserSubject(config.userId) });
  })();
  const scope = config.templateScope;
  const template = config.templateKey;
  const root = `${scope}:${template}`;
  const predicate = `${root}:poNumber = :poNumber AND ${root}:status = :status`;

  function readFile(fileId) {
    return client.files.getFileById(fileId, {
      queryParams: { fields: ["id", "name", "file_version", "version_number", "parent", "etag", "created_by", "size"] },
    });
  }
  async function fileOfUpload(result) {
    const entry = result.entries?.[0];
    if (!entry?.id) throw new Error("Box did not return an uploaded file ID.");
    return entry.fileVersion?.id ? entry : readFile(entry.id);
  }
  async function findNamedFile(folderId, name) {
    let marker;
    do {
      const batch = await client.folders.getFolderItems(folderId, {
        queryParams: { fields: ["id", "type", "name"], usemarker: true, marker, limit: 100 },
      });
      const match = batch.entries?.find((entry) => entry.type === "file" && entry.name === name);
      if (match) return match;
      marker = batch.nextMarker;
    } while (marker);
    return null;
  }
  async function upload(folderId, name, bytes, recover = false) {
    try {
      return await fileOfUpload(await client.uploads.uploadFile({
        attributes: { parent: { id: folderId }, name }, file: Readable.from(bytes),
      }));
    } catch (err) {
      if (!recover || status(err) !== 409) throw err;
      const existing = await findNamedFile(folderId, name);
      if (!existing) throw err;
      return existing;
    }
  }

  return {
    readFile,
    uploadTarget: { folderId: config.inboxId, userId: config.userId },
    async issueUploadSession() {
      const { accessToken, expiresIn } = await client.auth.downscopeToken(
        ["base_upload"], `https://api.box.com/2.0/folders/${config.inboxId}`,
      );
      if (!accessToken) throw new Error("Box did not return an upload token.");
      return { folderId: config.inboxId, accessToken, expiresIn };
    },
    async readPdfHeader(fileId, version) {
      const stream = await client.downloads.downloadFile(fileId, {
        headers: { range: "bytes=0-4" }, queryParams: { version },
      });
      let header = Buffer.alloc(0);
      if (!stream) throw new Error("Box did not return the uploaded file contents.");
      for await (const chunk of stream) {
        header = Buffer.concat([header, Buffer.from(chunk).subarray(0, 5 - header.length)]);
        if (header.length === 5) break;
      }
      return header;
    },
    uploadReport: (name, bytes) => upload(config.approvedId, name, bytes, true),
    async uploadVersion(file, bytes) {
      return fileOfUpload(await client.uploads.uploadFileVersion(file.id, {
        attributes: { name: file.name }, file: Readable.from(bytes),
      }, file.etag ? { headers: { ifMatch: file.etag } } : {}));
    },
    extractInvoice: (fileId) => client.ai.createAiExtractStructured({
      items: [item(fileId)], fields, includeReference: true,
      aiAgent: { type: "ai_agent_id", id: "enhanced_extract_agent" },
    }),
    async lookupPo(poNumber) {
      const params = { poNumber, status: "Approved" };
      const trace = { endpoint: "POST /2.0/query", version: "2026.0", predicate, params, folderId: config.poFolderId, count: null };
      if (!poNumber) return { trace: null, match: null, reason: "No usable PO number was extracted." };
      const entries = [];
      let marker;
      do {
        const page = await client.query.createQueryV2026R0({
          query: { predicate, params, ancestors: [{ id: config.poFolderId, type: "folder" }] },
          fields: ["box:item:name", root], limit: 10, ...(marker ? { marker } : {}),
        });
        entries.push(...(page.entries ?? []).filter((entry) => entry.type === "file"));
        marker = page.nextMarker;
      } while (marker && entries.length < 2);
      trace.count = entries.length;
      trace.more = Boolean(marker);
      if (entries.length !== 1) {
        return { trace, match: null, reason: entries.length ? "Multiple approved POs matched. Verify the source in Box." : "No approved PO matched." };
      }
      const entry = entries[0];
      const data = entry.extraData ?? entry.rawData ?? entry;
      const values = data[scope]?.[template];
      if (!values || values.poNumber !== poNumber || values.status !== "Approved") {
        return { trace, match: null, reason: "Box did not return the expected approved PO metadata." };
      }
      return {
        trace, match: {
          id: entry.id, name: data.box?.item?.name ?? poNumber,
          amount: cents(values.approvedAmount), currency: values.currency,
        }
      };
    },
    async getPolicy() {
      const result = await client.ai.createAiAsk({
        mode: "single_item_qa", items: [item(config.msaId)], includeCitations: true,
        prompt: "Find the clause governing rush or expediting fees. State the section number and what written authorization and invoice reference are required. Cite the passage; do not infer missing terms.",
      });
      const citation = result?.citations?.find((value) => value.id === config.msaId && value.content);
      return { fileId: config.msaId, answer: result?.answer?.slice(0, 1000) || "", quote: citation?.content.slice(0, 650) || "" };
    },
    async addEvidenceComment(fileId, message) {
      await client.comments.createComment({ item: item(fileId), message });
    },
    createTask: (fileId, message) => client.tasks.createTask({
      item: item(fileId), action: "review", completionRule: "all_assignees", message,
    }),
    assignTask: (taskId) => client.taskAssignments.createTaskAssignment({
      task: { id: taskId, type: "task" }, assignTo: { id: config.reviewerId },
    }),
    readAssignment: (assignmentId) => client.taskAssignments.getTaskAssignmentById(assignmentId),
    async setInvoiceMetadata(fileId, data) {
      try {
        await client.fileMetadata.createFileMetadataById(fileId, "global", "properties", data);
      } catch (err) {
        if (status(err) !== 409) throw err;
        await client.fileMetadata.updateFileMetadataById(fileId, "global", "properties",
          Object.entries(data).map(([key, value]) => ({ op: "add", path: `/${key}`, value })));
      }
    },
    async summarize({ fileId, poId, factText }) {
      const items = [item(fileId), item(config.msaId)];
      if (poId) items.push(item(poId));
      const result = await client.ai.createAiAsk({
        mode: "multiple_item_qa", items, includeCitations: true,
        prompt: `Write a two-sentence accounts-payable handoff using only these recorded facts and the supplied documents. The historical finding comes from the earlier review; the attached invoice is the approved revision. Do not claim a payment occurred or invent approval details.\n${factText}`,
      });
      return result?.answer?.trim().slice(0, 1200) ?? "";
    },
    async moveApproved(file, name) {
      if (file.parent?.id === config.approvedId) return file;
      return client.files.updateFileById(file.id, {
        requestBody: { name, parent: { id: config.approvedId } },
        headers: file.etag ? { ifMatch: file.etag } : undefined,
      });
    },
    async preview(id) {
      const file = await client.files.getFileById(id, {
        queryParams: { fields: ["expiring_embed_link", "representations"] },
        headers: { xRepHints: "[jpg?dimensions=1024x1024]" },
      });
      const state = file.representations?.entries?.find((entry) => entry.representation === "jpg")?.status?.state;
      if (state === "pending" || state === "none") return { embedUrl: null, preparing: true };
      const href = file.expiringEmbedLink?.url;
      if (!href) return { embedUrl: null, preparing: false };
      const url = new URL(href);
      const valid = url.protocol === "https:" && (url.hostname === "box.com" || url.hostname.endsWith(".box.com"));
      return { embedUrl: valid ? url.href : null, preparing: false };
    },
  };
}
