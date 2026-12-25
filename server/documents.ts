import { Storage } from "@google-cloud/storage";
import PDFDocument from "pdfkit";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { dateLabel, money, reference, type Currency } from "@/lib/format";
import type { Line } from "./validation";

export type Snapshot = {
  seller: string; replyTo: string; customer: string; recipient: string; address: string;
  issueDate: string; dueDate: string; currency: Currency; total: string; lines: Line[];
  notes: string; number: number;
};
const assetRoot = join(process.cwd(), "assets", "fonts");
const fontPath = join(assetRoot, "noto-sans-latin-400-normal.woff");
const boldPath = join(assetRoot, "noto-sans-latin-700-normal.woff");
const unicodePath = join(assetRoot, "open-balance-invoice-text.woff");
const width = 488;
const tableHeadingHeight = 22;
const tableColumns = [
  { label: "Description", x: 70, width: 182, align: "left" },
  { label: "Qty", x: 258, width: 32, align: "right" },
  { label: "Unit price", x: 296, width: 114, align: "right" },
  { label: "Amount", x: 416, width: 126, align: "right" },
] as const;
let fonts: Promise<[Buffer, Buffer, Buffer]> | undefined;

function customerFont(value: string, fallback: "noto" | "noto-bold" = "noto") {
  return /[\u0100-\u024f\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Arabic}]/u.test(value)
    ? "invoice-unicode" : fallback;
}

export async function renderPdf(snapshot: Snapshot) {
  const [regular, bold, unicode] = await (fonts ??= Promise.all([readFile(fontPath), readFile(boldPath), readFile(unicodePath)]));
  const doc = new PDFDocument({ size: "LETTER", margin: 62, bufferPages: true,
    info: { Title: reference(snapshot.number), Author: "Neander Invoicing & Collections" } });
  const chunks: Buffer[] = [];
  const complete = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", data => chunks.push(Buffer.from(data)));
    doc.once("end", () => resolve(Buffer.concat(chunks)));
    doc.once("error", reject);
  });
  doc.registerFont("noto", regular).registerFont("noto-bold", bold).registerFont("invoice-unicode", unicode);
  const text = (value: string, x = 62, y?: number, options: PDFKit.Mixins.TextOptions = {}) => {
    if (y === undefined) doc.text(value, x, doc.y, { width, ...options });
    else doc.text(value, x, y, { width, ...options });
  };
  const detail = (value: string, x = 62, y?: number, options: PDFKit.Mixins.TextOptions = {}, bold = false) => {
    doc.font(customerFont(value, bold ? "noto-bold" : "noto"));
    text(value, x, y, options);
    doc.font("noto");
  };
  doc.font("noto-bold").fontSize(28).fillColor("#182236");
  text("Invoice");
  doc.font("noto").fontSize(13);
  text(reference(snapshot.number));
  doc.moveDown(1.3);
  doc.font("noto").fontSize(10).fillColor("#33455e");
  text("ISSUED BY");
  doc.font("noto-bold").fontSize(14).fillColor("#182236");
  detail(snapshot.seller, 62, undefined, {}, true);
  doc.font("noto").fontSize(10);
  text(snapshot.replyTo);
  doc.moveDown();
  doc.fillColor("#33455e");
  text("BILL TO");
  doc.font("noto-bold").fontSize(14).fillColor("#182236");
  detail(snapshot.customer, 62, undefined, {}, true);
  doc.font("noto").fontSize(10);
  text(snapshot.recipient);
  if (snapshot.address) detail(snapshot.address);
  doc.moveDown();
  text("Issued " + dateLabel(snapshot.issueDate) + "     Due " + dateLabel(snapshot.dueDate));
  doc.moveDown(1.4);

  const tableHeading = () => {
    const y = doc.y;
    doc.rect(62, y - 4, width, tableHeadingHeight).fill("#eef2f7");
    doc.font("noto-bold").fontSize(10).fillColor("#182236");
    for (const { label, x, width: columnWidth, align } of tableColumns) {
      text(label, x, y, { width: columnWidth, align });
    }
    doc.y = y + tableHeadingHeight;
  };

  const pageBottom = () => doc.page.height - doc.page.margins.bottom;
  let needsHeading = true;
  for (const line of snapshot.lines) {
    const values = [line.description, String(line.quantity), money(line.unitMinor, snapshot.currency), money(line.totalMinor, snapshot.currency)];
    const cells = tableColumns.map(({ x, width: columnWidth, align }, index) => ({
      value: values[index], font: index === 0 ? customerFont(line.description) : "noto",
      x, options: { width: columnWidth, align },
    }));
    const contentHeight = Math.max(...cells.map(({ value, font, options }) =>
      doc.font(font).fontSize(10).heightOfString(value, options)));
    const rowHeight = Math.max(24, contentHeight + 10);
    if (doc.y + (needsHeading ? tableHeadingHeight : 0) + rowHeight > pageBottom()) {
      doc.addPage();
      needsHeading = true;
    }
    if (needsHeading) {
      tableHeading();
      needsHeading = false;
    }
    const y = doc.y;
    for (const { value, font, x, options } of cells) {
      doc.font(font).fontSize(10);
      text(value, x, y, options);
    }
    const separator = y + rowHeight - 5;
    doc.lineWidth(0.5).strokeColor("#d8dfeb").moveTo(62, separator).lineTo(550, separator).stroke();
    doc.y = y + rowHeight;
  }

  const total = "Total  " + money(snapshot.total, snapshot.currency);
  doc.font("noto-bold").fontSize(15);
  const totalHeight = doc.currentLineHeight(true) + doc.heightOfString(total, { width, align: "right" });
  doc.font("noto").fontSize(10);
  const notesStartHeight = snapshot.notes ? 3 * doc.currentLineHeight(true) : 0;
  if (doc.y + totalHeight + notesStartHeight > pageBottom()) doc.addPage();
  doc.font("noto-bold").fontSize(15).fillColor("#182236");
  doc.moveDown();
  text(total, 62, undefined, { align: "right" });
  if (snapshot.notes) {
    doc.moveDown();
    doc.font("noto").fontSize(10);
    text("Notes");
    detail(snapshot.notes);
  }
  doc.end();
  return complete;
}

let storage: Storage | undefined;
function file(workspaceId: string, invoiceId: string) {
  const bucketName = process.env.NEANDER_STORAGE_BUCKET;
  if (!bucketName) throw new Error("Managed storage is unavailable");
  storage ??= new Storage({ projectId: process.env.GOOGLE_CLOUD_PROJECT, retryOptions: { autoRetry: false } });
  return storage.bucket(bucketName).file("private/invoices/" + workspaceId + "/" + invoiceId + ".pdf");
}

function isStatus(error: unknown, code: number) {
  return (error as { code?: number | string }).code === code;
}

export async function storedPdf(workspaceId: string, invoiceId: string) {
  const [bytes] = await file(workspaceId, invoiceId).download();
  return bytes;
}

export async function ensurePdf(workspaceId: string, invoiceId: string, snapshot: Snapshot) {
  try {
    return await storedPdf(workspaceId, invoiceId);
  } catch (error) {
    if (!isStatus(error, 404)) throw error;
  }
  const bytes = await renderPdf(snapshot);
  try {
    await file(workspaceId, invoiceId).save(bytes, {
      resumable: false,
      contentType: "application/pdf",
      metadata: { cacheControl: "private, no-store" },
      preconditionOpts: { ifGenerationMatch: 0 },
    });
    return bytes;
  } catch (error) {
    if (!isStatus(error, 412)) throw error;
    return await storedPdf(workspaceId, invoiceId);
  }
}
