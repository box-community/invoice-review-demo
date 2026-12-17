import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadFixtures, seedWorkspace } from "../scripts/seed.js";

test("the seed reuses a workspace, tags both PO revisions, and leaves invoices local", async () => {
  const fixtures = await loadFixtures();
  assert.equal(fixtures.size, 5);
  const scope = "enterprise_123";
  const templateKey = "northstarDemoPurchaseOrder";
  const items = [];
  const metadata = new Map();
  let template;
  const error = (statusCode) => Object.assign(new Error("Box request failed"), { responseInfo: { statusCode } });
  const create = (type, parent, name, sha1) => {
    if (items.some((item) => item.parent === parent && item.name === name)) throw error(409);
    const item = { id: String(items.length + 1), type, parent, name, sha1 };
    items.push(item);
    return item;
  };
  const client = {
    folders: {
      async createFolder({ name, parent }) { return create("folder", parent.id, name); },
      async getFolderItems(id) { return { entries: items.filter((item) => item.parent === id) }; },
    },
    uploads: { async uploadFile({ attributes, file }) {
      const hash = createHash("sha1");
      for await (const chunk of file) hash.update(chunk);
      return { entries: [create("file", attributes.parent.id, attributes.name, hash.digest("hex"))] };
    } },
    metadataTemplates: {
      async getMetadataTemplate(foundScope, key) {
        assert.equal(foundScope, scope);
        assert.equal(key, templateKey);
        if (!template) throw error(404);
        return template;
      },
      async createMetadataTemplate(input) {
        assert.equal(input.scope, "enterprise");
        assert.equal(input.templateKey, templateKey);
        assert.deepEqual(input.fields.find(({ key }) => key === "currency")?.options, [{ key: "USD" }]);
        template = { ...input, scope };
        return template;
      },
    },
    fileMetadata: {
      async createFileMetadataById(id, foundScope, key, values) {
        assert.equal(foundScope, scope);
        assert.equal(key, templateKey);
        if (metadata.has(id)) throw error(409);
        metadata.set(id, values);
      },
      async getFileMetadataById(id) { return { extraData: metadata.get(id) }; },
      async updateFileMetadataById() { assert.fail("Identical metadata should not be rewritten."); },
    },
  };
  const first = await seedWorkspace(client, { scope, templateKey }, fixtures);
  const second = await seedWorkspace(client, { scope, templateKey }, fixtures);
  assert.deepEqual(second, first);
  assert.equal(items.length, 8);
  assert.deepEqual(items.filter(({ type }) => type === "file").map(({ name, parent }) => [
    name, items.find(({ id }) => id === parent)?.name,
  ]), [
    ["Winter Trade Expo - Exhibit Services.pdf", "Purchase Orders"],
    ["Cedar and Vale - Exhibit Services Order.pdf", "Purchase Orders"],
    ["Cedar and Vale - Northstar Master Services Agreement.pdf", "Reference and Fixtures"],
  ]);
  assert.deepEqual([...metadata.values()], [
    { poNumber: "PO-1042", status: "Approved", approvedAmount: 12000, currency: "USD" },
    { poNumber: "PO-1042", status: "Superseded", approvedAmount: 11500, currency: "USD" },
  ]);
  const changed = new Map(fixtures);
  changed.set("Winter Trade Expo - Exhibit Services.pdf", Buffer.from("%PDF-different"));
  await assert.rejects(seedWorkspace(client, { scope, templateKey }, changed), /won't replace it/);
});
