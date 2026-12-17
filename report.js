import PDFDocument from "pdfkit";
import { money } from "./assessment.js";

const text = (value) => String(value ?? "Not available").replace(/[\u0000-\u001f\u007f]/g, " ");

export function makeReport(state, summary, fileUrl) {
  const { active, revisions, file } = state;
  const { invoice, lookup, assessment, policy, decision, version } = active;
  const prior = revisions.at(-1);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 48, size: "letter", info: { Title: "Invoice Decision Record" } });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    const heading = (label) => doc.moveDown(0.7).font("Helvetica-Bold").fontSize(13).fillColor("#142b4f").text(label);
    const line = (value) => doc.font("Helvetica").fontSize(10).fillColor("#253858").text(text(value), { lineGap: 3 });
    const link = (label, id) => doc.font("Helvetica").fontSize(10).fillColor("#0061d5")
      .text(text(label), { link: fileUrl(id), underline: true, lineGap: 3 });

    doc.font("Helvetica-Bold").fontSize(10).fillColor("#0061d5").text("NORTHSTAR  /  ACCOUNTS PAYABLE");
    doc.moveDown(0.5).fontSize(25).fillColor("#142b4f").text("Invoice Decision Record");
    line(`${invoice.number || file.name}  |  Box version ${version.number} (ID ${version.id})`);
    heading("Human decision");
    line(`Approved in Box by ${decision.by || "the assigned reviewer"} on ${decision.at || "an unreported date"}.`);
    line(`Task ${active.taskId}  |  Assignment ${active.assignmentId}  |  Approved for handoff, not paid.`);

    heading("Assessment");
    line(`Invoice: ${money(invoice.total, invoice.currency)}   |   Approved PO: ${money(lookup.match?.amount, lookup.match?.currency ?? "")}   |   Difference: ${money(assessment.delta)}`);
    for (const check of assessment.checks) line(`${check.title} [${check.state.toUpperCase()}]: ${check.detail}`);
    if (prior?.assessment && prior.invoice) {
      heading("Previous review");
      line(`Version ${prior.version.number}: ${prior.decision?.status ?? "reviewed"}. Invoice ${money(prior.invoice.total, prior.invoice.currency)}; flagged rush fees ${money(prior.assessment.rushTotal, prior.invoice.currency)}.`);
    }

    if (summary) {
      heading("Box AI summary");
      line(summary);
    }
    heading("Source documents");
    link("Invoice in Box (see the version ID above)", file.id);
    if (lookup.match) link(`Matched purchase order: ${lookup.match.name}`, lookup.match.id);
    if (policy.fileId) link("Master services agreement", policy.fileId);
    if (policy.quote) line(policy.quote);
    doc.moveDown(0.8);
    line("Fictional demo materials. Not a payment record.");
    doc.end();
  });
}
