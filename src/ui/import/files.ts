import type { DraftStamp, ImportProgress, MonarchFile, MonarchInput } from "../../contracts/monarch";

const maxBytes = 16 * 1024 * 1024;
const metadataHeadroomBytes = 128 * 1024;
const tooLarge = "These exports exceed 16 MB after encoding. Import smaller date ranges or one account at a time.";

export async function readFile(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Unable to read this file."));
    reader.readAsText(file);
  });
}

// Used only to route the account modal to the guided import. The vault
// independently validates the actual header and every value.
export function looksLikeMonarch(content: string) {
  const headers = content.split(/\r?\n/, 1)[0].split(",").map((h) => h.trim().replace(/^"|"$/g, "").trim().toLowerCase());
  if (!headers.includes("date")) return false;
  if (headers.includes("original statement") || headers.includes("original description")) return true;
  const hasAccount = headers.includes("account") || headers.includes("account name");
  if (headers.includes("merchant") || headers.includes("merchant name")) return hasAccount && headers.includes("amount");
  const balanceColumns = [
    "date", "account", "account name", "account id", "currency", "amount", "balance", "account balance",
    "institution", "institution name", "financial institution", "account type", "account subtype", "account sub-type",
    "account sub type", "account mask", "last four", "last 4", "account status", "account state", "is closed", "closed",
    "account closed", "is account closed", "closed on", "closed date", "date closed", "closure date", "account closed date",
  ];
  return headers.every((h) => balanceColumns.includes(h)) && headers.some((h) => ["amount", "balance", "account balance"].includes(h));
}

// Reserve space for the final request too (including draft stamp & progress
// metadata). Embedded quotes, newlines and non-ASCII names make the wire size
// different from the size on disk.
export function validateBatch(input: MonarchInput, progress?: ImportProgress, draft?: DraftStamp) {
  const commitBody = JSON.stringify({ input, revision: "0".repeat(64), draft });
  const draftBody = progress ? JSON.stringify({ input, progress, draft }) : "";
  const bodySize = new TextEncoder().encode(commitBody.length >= draftBody.length ? commitBody : draftBody).length;
  const reserve = progress ? 32 * 1024 : metadataHeadroomBytes;
  if (bodySize + reserve > maxBytes) throw new Error(tooLarge);
}

export async function readMonarchFiles(files: File[]): Promise<MonarchFile[]> {
  if (files.reduce((sum, file) => sum + file.size, 0) > maxBytes) throw new Error(tooLarge);
  return Promise.all(files.map(async (file) => {
    if (!/\.csv$/i.test(file.name)) {
      throw new Error("Choose CSV files from Monarch. Unzip archives first, or use the bank statement tabs for OFX, QFX and QIF.");
    }
    const content = await readFile(file);
    if (!content.trim()) throw new Error(file.name + " is empty. Choose a CSV with history.");
    if (content.includes("\u0000") || content.includes("\ufffd")) throw new Error("Save " + file.name + " as a UTF-8 CSV and try again.");
    return { name: file.name, content };
  }));
}
