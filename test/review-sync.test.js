import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";

test("the Box Content Uploader starts assessment with a file ID, not a second upload", async () => {
  const elements = new Map();
  const handlers = {};
  const requests = [];
  const states = [];
  const notices = [];
  let shown;
  let hidden = false;
  class ContentUploader {
    addListener(event, callback) { handlers[event] = callback; }
    removeAllListeners() {}
    hide() { hidden = true; }
    show(folderId, accessToken, options) { shown = { folderId, accessToken, options }; }
  }
  const context = createContext({
    states, notices, location: { hash: "", origin: "http://localhost:3001" },
    document: {
      addEventListener() {},
      querySelector(selector) {
        if (!elements.has(selector)) elements.set(selector, { addEventListener() {}, replaceChildren() {} });
        return elements.get(selector);
      },
      querySelectorAll: () => [],
    },
    window: { addEventListener() {}, setInterval() {}, setTimeout: (callback) => queueMicrotask(callback), Box: { ContentUploader } },
    fetch: async (path, options) => {
      requests.push({ path, options });
      if (!options) return { ok: true, json: async () => ({ cases: [] }) };
      if (path === "/api/uploader/session") return { ok: true, json: async () => ({ folderId: "1", accessToken: "scoped-token" }) };
      return { ok: true, json: async () => ({ id: "case-1", stage: "review" }) };
    },
  });
  const script = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  runInContext(script, context);
  runInContext(`show = (state) => { states.push(state.stage); current = state; }; notice = (text) => notices.push(text);`, context);
  await setImmediate();
  assert.equal(shown.folderId, "1");
  assert.equal(shown.accessToken, "scoped-token");
  assert.equal(shown.options.fileLimit, 1);
  assert.equal(shown.options.overwrite, false);
  const valid = { method: "options", data: { parent: { id: "1" }, name: "invoice.pdf", size: 10 } };
  assert.equal(shown.options.requestInterceptor(valid), valid);
  assert.throws(() => shown.options.requestInterceptor({ ...valid, data: { ...valid.data, name: "invoice.txt" } }), /Choose one PDF/);
  handlers.error({ error: { code: "cors_origin_not_whitelisted" } });
  assert.match(notices.at(-1), /Add http:\/\/localhost:3001 to CORS Domains/);
  handlers.error({ error: { code: "ERR_NETWORK" } });
  assert.match(notices.at(-1), /DevTools → Network/);
  assert.doesNotMatch(notices.at(-1), /CORS/);

  handlers.upload({ id: "77" });
  await setImmediate();
  assert.equal(hidden, true);
  const posts = requests.filter(({ options }) => options?.method === "POST");
  assert.deepEqual(posts.map(({ path }) => path), ["/api/uploader/session", "/api/cases"]);
  assert.deepEqual(JSON.parse(posts[1].options.body), { fileId: "77" });
  assert.deepEqual(states, ["review"]);
});

test("returning from Box checks once, keeps pending evidence in place, and files an approval automatically", async () => {
  const views = [];
  const notices = [];
  const posts = [];
  const events = {};
  const listeners = (event, callback) => { events[event] = callback; };
  const element = { addEventListener() {}, replaceChildren() {} };
  const document = {
    hidden: true, addEventListener: listeners,
    querySelector: () => element, querySelectorAll: () => [],
  };
  const window = {
    addEventListener: listeners,
    setInterval(callback, ms) { events.poll = callback; assert.equal(ms, 5000); },
  };
  const pending = { id: "case-1", stage: "review", error: null };
  let boxDecision = pending;
  const context = createContext({
    window, document, location: { hash: "" }, pending, views, notices,
    fetch: async (path, options) => {
      if (!options) return { ok: true, json: async () => ({ cases: [] }) };
      posts.push(path);
      if (path.endsWith("refresh?deferFiling=1")) {
        return { ok: true, json: async () => boxDecision };
      }
      assert.equal(path, "/api/cases/case-1/retry");
      assert.equal(boxDecision.stage, "finalizing");
      return { ok: true, json: async () => ({ ...pending, stage: "approved" }) };
    },
  });
  const script = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  runInContext(script, context);
  runInContext(`
    current = pending;
    show = (state) => { views.push(state.stage); current = state; };
    notice = (text) => { notices.push(text); };
  `, context);
  await events.poll();
  assert.equal(posts.length, 0);

  document.hidden = false;
  await Promise.all([events.visibilitychange(), events.focus()]);
  assert.deepEqual(posts, ["/api/cases/case-1/refresh?deferFiling=1"]);
  assert.deepEqual(views, []);

  boxDecision = { ...pending, stage: "finalizing" };
  await events.focus();
  await setImmediate();
  assert.deepEqual(posts.slice(1), ["/api/cases/case-1/refresh?deferFiling=1", "/api/cases/case-1/retry"]);
  assert.deepEqual(views, ["finalizing", "approved"]);
  assert.ok(notices.includes("Approved in Box. Saving the decision record…"));
  await events.poll();
  assert.equal(posts.length, 3);
});

test("the invoice preview opens in the visible workspace and retries when Box is still preparing it", async () => {
  const elements = new Map();
  const requested = [];
  function element(tag) {
    return {
      tag, attrs: {}, dataset: {}, children: [], hidden: true,
      setAttribute(key, value) {
        this.attrs[key] = value;
        if (key === "data-target") this.dataset.target = value;
      },
      addEventListener() {}, focus() {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
    };
  }
  const context = createContext({
    location: { hash: "" }, history: { replaceState() {} },
    window: { addEventListener() {}, setInterval() {}, setTimeout: queueMicrotask },
    document: {
      addEventListener() {}, createElement: element,
      querySelector(selector) {
        if (!elements.has(selector)) elements.set(selector, element(selector));
        return elements.get(selector);
      },
    },
    fetch: async (path) => {
      if (path === "/api/cases") return { ok: true, json: async () => ({ cases: [] }) };
      assert.equal(elements.get("#workspace").hidden, false);
      requested.push(path);
      return { ok: true, json: async () => requested.length === 1
        ? { preparing: true }
        : { embedUrl: "https://demo.app.box.com/preview/expiring_embed/demo" } };
    },
  });
  const script = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  runInContext(script, context);
  runInContext(`show({
    id: "case-1", stage: "processing", file: { id: "77" }, originalName: "Invoice.pdf",
    active: { version: { number: "1" } }, revisions: [], boxWebOrigin: "https://demo.app.box.com",
  })`, context);
  await setImmediate();
  assert.deepEqual(requested, ["/api/cases/case-1/preview/invoice", "/api/cases/case-1/preview/invoice"]);
  const descendants = (el) => [el, ...(el.children ?? []).flatMap(descendants)];
  const frame = descendants(elements.get("#workspace")).find(({ tag }) => tag === "iframe");
  assert.equal(frame.attrs.src, "https://demo.app.box.com/preview/expiring_embed/demo");
});
