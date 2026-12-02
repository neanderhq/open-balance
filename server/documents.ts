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
const latinExtPath = join(assetRoot, "noto-sans-latin-ext-400-normal.woff");
const boldPath = join(assetRoot, "noto-sans-latin-700-normal.woff");
const japanesePath = join(assetRoot, "noto-sans-jp-400-normal.woff");
const arabicPath = join(assetRoot, "noto-sans-arabic-400-normal.woff");
const width = 488;
let fonts: Promise<[Buffer, Buffer, Buffer, Buffer, Buffer]> | undefined;

function customerFont(value: string, fallback: "noto" | "noto-bold" = "noto") {
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(value)) return "noto-jp";
  if (/\p{Script=Arabic}/u.test(value)) return "noto-arabic";
  if (/[\u0100-\u024f]/u.test(value)) return "noto-ext";
  return fallback;
}

export async function renderPdf(snapshot: Snapshot) {
  const [regular, bold, latinExt, japanese, arabic] = await (fonts ??= Promise.all([
    readFile(fontPath), readFile(boldPath), readFile(latinExtPath), readFile(japanesePath), readFile(arabicPath),
  ]));
  const doc = new PDFDocument({ size: "LETTER", margin: 62, bufferPages: true,
    info: { Title: reference(snapshot.number), Author: "Open Balance" } });
  const chunks: Buffer[] = [];
  const complete = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", data => chunks.push(Buffer.from(data)));
    doc.once("end", () => resolve(Buffer.concat(chunks)));
    doc.once("error", reject);
  });
  doc.registerFont("noto", regular).registerFont("noto-bold", bold).registerFont("noto-ext", latinExt)
    .registerFont("noto-jp", japanese).registerFont("noto-arabic", arabic);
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
    doc.rect(62, y - 4, width, 22).fill("#eef2f7");
    doc.font("noto-bold").fontSize(10).fillColor("#182236");
    text("Description", 70, y, { width: 220 });
    text("Qty", 304, y, { width: 32, align: "right" });
    text("Unit price", 340, y, { width: 97, align: "right" });
    text("Amount", 443, y, { width: 99, align: "right" });
    doc.y = y + 22;
  };
  tableHeading();
  for (const line of snapshot.lines) {
    doc.font(customerFont(line.description)).fontSize(10);
    const height = Math.max(24, doc.heightOfString(line.description, { width: 224 }) + 10);
    if (doc.y + height > 718) {
      doc.addPage();
      tableHeading();
      doc.font("noto").fontSize(10);
    }
    const y = doc.y;
    detail(line.description, 70, y, { width: 224 });
    text(String(line.quantity), 304, y, { width: 32, align: "right" });
    text(money(line.unitMinor, snapshot.currency), 339, y, { width: 98, align: "right" });
    text(money(line.totalMinor, snapshot.currency), 439, y, { width: 103, align: "right" });
    doc.lineWidth(0.5).strokeColor("#d8dfeb").moveTo(62, y + height - 5).lineTo(550, y + height - 5).stroke();
    doc.y = y + height;
  }
  if (doc.y > 665) doc.addPage();
  doc.moveDown();
  doc.font("noto-bold").fontSize(15).fillColor("#182236");
  text("Total  " + money(snapshot.total, snapshot.currency), 62, undefined, { align: "right" });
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
