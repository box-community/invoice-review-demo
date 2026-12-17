import { BoxCcgAuth, BoxClient, CcgConfig } from "box-node-sdk";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const templateFields = [
  { key: "poNumber", displayName: "PO number", type: "string" },
  { key: "status", displayName: "Status", type: "enum", options: [{ key: "Approved" }, { key: "Superseded" }] },
  { key: "approvedAmount", displayName: "Approved amount", type: "float" },
  { key: "currency", displayName: "Currency", type: "enum", options: [{ key: "USD" }] },
];
const poFixtures = [
  ["Winter Trade Expo - Exhibit Services.pdf", "Approved", 12000],
  ["Cedar and Vale - Exhibit Services Order.pdf", "Superseded", 11500],
];
const msaName = "Cedar and Vale - Northstar Master Services Agreement.pdf";
const invoiceName = "Northstar - Invoice INV-1042.pdf";
const status = (error) => error?.responseInfo?.statusCode;
class SeedError extends Error {}

export async function loadFixtures() {
  const paths = [invoiceName, `Corrected version/${invoiceName}`, msaName, ...poFixtures.map(([name]) => name)];
  return new Map(await Promise.all(paths.map(async (name) => {
    const bytes = await readFile(new URL(`../Northstar Invoice Demo PDFs/${name}`, import.meta.url)).catch(() => null);
    if (bytes?.subarray(0, 5).toString() !== "%PDF-") throw new SeedError(`Missing or invalid sample PDF: ${name}`);
    return [name, bytes];
  })));
}

async function findChild(client, parentId, type, name) {
  let marker;
  do {
    const page = await client.folders.getFolderItems(parentId, {
      queryParams: { fields: ["id", "type", "name", "sha1"], usemarker: true, marker, limit: 100 },
    });
    const match = page.entries?.find((entry) => entry.type === type && entry.name === name);
    if (match) return match;
    marker = page.nextMarker;
  } while (marker);
  return null;
}

async function folder(client, parentId, name) {
  try { return await client.folders.createFolder({ name, parent: { id: parentId } }); }
  catch (error) {
    if (status(error) !== 409) throw error;
    const existing = await findChild(client, parentId, "folder", name);
    if (existing) return existing;
    throw new SeedError(`A conflicting item named "${name}" exists in Box folder ${parentId}.`);
  }
}

async function fixture(client, parentId, name, bytes) {
  try {
    const { entries } = await client.uploads.uploadFile({ attributes: { parent: { id: parentId }, name }, file: Readable.from(bytes) });
    if (!entries?.[0]?.id) throw new SeedError(`Box did not return a file ID for ${name}.`);
    return entries[0];
  } catch (error) {
    if (status(error) !== 409) throw error;
    const existing = await findChild(client, parentId, "file", name);
    const sha1 = createHash("sha1").update(bytes).digest("hex");
    if (existing?.sha1 === sha1) return existing;
    throw new SeedError(`"${name}" already exists in Box folder ${parentId} but differs from the bundled PDF. The script won't replace it.`);
  }
}

async function ensureTemplate(client, scope, templateKey) {
  const lookup = () => client.metadataTemplates.getMetadataTemplate(scope, templateKey);
  let template;
  try { template = await lookup(); }
  catch (error) {
    if (status(error) !== 404) throw error;
    try {
      template = await client.metadataTemplates.createMetadataTemplate({
        scope: "enterprise", templateKey, displayName: "Northstar Demo Purchase Order", fields: templateFields,
      });
    } catch (createError) {
      if (status(createError) === 409) template = await lookup();
      else if ([401, 403].includes(status(createError))) {
        throw new SeedError(`Box did not allow template creation. Ask a Box admin to create "${templateKey}" using the README schema, then rerun the seed.`);
      } else throw createError;
    }
  }
  if (template.scope !== scope || templateFields.some((expected) => {
    const actual = template.fields?.find(({ key }) => key === expected.key);
    if (expected.key === "currency" && actual?.type === "string") return false;
    return actual?.type !== expected.type || expected.options?.some(({ key }) => !actual.options?.some((option) => option.key === key));
  })) throw new SeedError(`Box template "${templateKey}" has an unexpected scope or schema. See the README for the required fields.`);
}

async function tagPo(client, fileId, scope, key, values) {
  try { await client.fileMetadata.createFileMetadataById(fileId, scope, key, values); }
  catch (error) {
    if (status(error) !== 409) throw error;
    const metadata = await client.fileMetadata.getFileMetadataById(fileId, scope, key);
    const patch = Object.entries(values).filter(([field, value]) => metadata.extraData?.[field] !== value)
      .map(([field, value]) => ({ op: "add", path: `/${field}`, value }));
    if (patch.length) await client.fileMetadata.updateFileMetadataById(fileId, scope, key, patch);
  }
}

export async function seedWorkspace(client, config, fixtures) {
  const { scope, templateKey } = config;
  await ensureTemplate(client, scope, templateKey);
  const root = await folder(client, "0", "Northstar Invoice Desk Demo");
  const inbox = await folder(client, root.id, "Invoice Inbox");
  const approved = await folder(client, root.id, "Approved");
  const orders = await folder(client, root.id, "Purchase Orders");
  const reference = await folder(client, root.id, "Reference and Fixtures");
  for (const [name, poStatus, approvedAmount] of poFixtures) {
    const po = await fixture(client, orders.id, name, fixtures.get(name));
    await tagPo(client, po.id, scope, templateKey, { poNumber: "PO-1042", status: poStatus, approvedAmount, currency: "USD" });
  }
  const msa = await fixture(client, reference.id, msaName, fixtures.get(msaName));
  return { rootId: root.id, settings: {
    BOX_INBOX_FOLDER_ID: inbox.id, BOX_APPROVED_FOLDER_ID: approved.id, BOX_PURCHASE_ORDERS_FOLDER_ID: orders.id,
    BOX_MSA_FILE_ID: msa.id, BOX_PO_TEMPLATE_SCOPE: scope, BOX_PO_TEMPLATE_KEY: templateKey,
  } };
}

async function main(args, env) {
  if (args.some((arg) => arg !== "--check")) throw new SeedError("Usage: npm run seed [-- --check]");
  const fixtures = await loadFixtures();
  if (args.includes("--check")) {
    console.log(`Verified ${fixtures.size} bundled PDFs. No Box calls made.`);
    return;
  }
  const [clientId, clientSecret, enterpriseId, userId] =
    ["BOX_CLIENT_ID", "BOX_CLIENT_SECRET", "BOX_ENTERPRISE_ID", "BOX_USER_ID"].map((key) => env[key]?.trim());
  if (!clientId || !clientSecret || !/^[1-9]\d*$/.test(enterpriseId ?? "") || !/^[1-9]\d*$/.test(userId ?? "")) {
    throw new SeedError("Set BOX_CLIENT_ID, BOX_CLIENT_SECRET, BOX_ENTERPRISE_ID, and BOX_USER_ID in .env before seeding.");
  }
  const templateKey = env.BOX_PO_TEMPLATE_KEY?.trim() || "northstarDemoPurchaseOrder";
  if (!/^[A-Za-z0-9_-]+$/.test(templateKey)) throw new SeedError("Set BOX_PO_TEMPLATE_KEY to a valid Box template key.");
  const auth = new BoxCcgAuth({ config: new CcgConfig({ clientId, clientSecret, enterpriseId }) }).withUserSubject(userId);
  const client = new BoxClient({ auth });
  const { rootId, settings } = await seedWorkspace(client, { scope: `enterprise_${enterpriseId}`, templateKey }, fixtures);
  console.log(`Seeded Northstar Invoice Desk Demo (Box folder ${rootId}). Set or replace these lines in .env:\n`);
  for (const [key, value] of Object.entries(settings)) console.log(`${key}=${value}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2), process.env); }
  catch (error) {
    // Box SDK error objects may include credentials or bearer tokens.
    const code = status(error);
    console.error(error instanceof SeedError ? error.message
      : `Box workspace setup failed${Number.isInteger(code) ? ` (HTTP ${code})` : ""}. Check the CCG user and permissions, then rerun.`);
    process.exitCode = 1;
  }
}
