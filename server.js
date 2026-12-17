import express from "express";
import multer from "multer";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configFromEnv, createBoxGateway } from "./box.js";
import { makeWorkflow, newStore, InputError, MAX_PDF_BYTES, hasPdfSignature } from "./workflow.js";

const publicDir = join(import.meta.dirname, "public");
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES, files: 1, parts: 2, fields: 0 },
}).single("invoice");

function requirePdf(req) {
  const file = req.file;
  if (!file || !/\.pdf$/i.test(file.originalname)) throw new InputError("Choose one PDF invoice.");
  if (!hasPdfSignature(file.buffer)) {
    throw new InputError("The uploaded file is not a readable PDF.");
  }
  return file;
}

export function createApp(workflow, { boxWebOrigin = "https://app.box.com" } = {}) {
  const app = express();
  const caseResponse = (state) => ({ ...state, boxWebOrigin });
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": [
        "default-src 'self'",
        "script-src 'self' https://cdn01.boxcdn.net",
        "style-src 'self' https://cdn01.boxcdn.net",
        "connect-src 'self' https://*.box.com",
        "img-src 'self' https://cdn01.boxcdn.net data:",
        "font-src 'self' https://cdn01.boxcdn.net data:",
        "frame-src https://*.box.com",
        "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
      ].join("; "),
    });
    next();
  });
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.get("origin");
    if (!["127.0.0.1", "localhost"].includes(req.hostname) ||
        (req.method !== "GET" && origin && origin !== `http://${req.get("host")}`)) {
      return next(new InputError("Open the app directly in your browser.", 403));
    }
    next();
  });
  app.get("/api/cases", async (req, res) => {
    const cases = (await workflow.list()).map(({ id, originalName, stage, active, updatedAt }) => ({
      id, originalName, stage, number: active.invoice?.number, version: active.version.number, updatedAt,
    }));
    res.json({ cases });
  });
  app.get("/api/cases/:id", async (req, res) => res.json(caseResponse(await workflow.get(req.params.id))));
  app.get("/api/cases/:id/preview/:target", async (req, res) =>
    res.json(await workflow.preview(req.params.id, req.params.target)));
  app.post("/api/uploader/session", async (req, res) => res.json(await workflow.uploadSession()));
  app.post("/api/cases", express.json({ limit: "4kb" }), async (req, res) =>
    res.status(201).json(caseResponse(await workflow.startUploaded(req.body?.fileId))));
  app.post("/api/cases/:id/versions", upload, async (req, res) =>
    res.json(caseResponse(await workflow.correction(req.params.id, requirePdf(req)))));
  app.post("/api/cases/:id/retry", async (req, res) => res.json(caseResponse(await workflow.retry(req.params.id))));
  app.post("/api/cases/:id/refresh", async (req, res) => {
    const state = await workflow.refresh(req.params.id, { deferFiling: req.query.deferFiling === "1" });
    res.json(caseResponse(state));
  });
  app.use("/api", (req, res) => res.status(404).json({ error: "API route not found." }));
  app.use(express.static(publicDir));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof multer.MulterError) {
      return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400)
        .json({ error: err.code === "LIMIT_FILE_SIZE" ? "Choose a PDF under 15 MB." : "Send exactly one PDF invoice." });
    }
    if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
    if (err.type === "entity.parse.failed" || err.type === "entity.too.large") {
      return res.status(err.status).json({ error: "Send just the Box file ID." });
    }
    const code = err?.responseInfo?.statusCode;
    console.warn(`[invoice-demo] Request failed${Number.isInteger(code) ? ` (Box HTTP ${code})` : ""}`);
    return res.status(502).json({ error: "The request could not finish. Check app and Box access, then try again." });
  });
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = configFromEnv(process.env);
    const box = createBoxGateway(config);
    const store = newStore(join(import.meta.dirname, "data"));
    const { boxWebOrigin } = config;
    createApp(makeWorkflow({ box, store, boxWebOrigin }), { boxWebOrigin }).listen(config.port, "127.0.0.1", () => {
      console.log(`Northstar Invoice Desk: http://127.0.0.1:${config.port}`);
    }).on("error", (error) => {
      console.error(`Could not start the local demo (${error.code ?? "listen failed"}).`);
      process.exitCode = 1;
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
