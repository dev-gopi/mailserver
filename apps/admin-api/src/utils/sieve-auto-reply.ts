import { promises as fs } from "fs";
import path from "path";
import { env } from "../config/env";

const VMAIL_UID = 5000;
const VMAIL_GID = 5000;

export interface VacationSieveOptions {
  address: string;
  subject: string;
  body: string;
  startAt?: Date | string | null;
  endAt?: Date | string | null;
  replyIntervalDays: number;
}

function escapeSieveString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function sanitizeHeaderLine(value: string): string {
  return value.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
}

function toUtcIsoSeconds(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid auto-reply schedule date");
  }
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function buildVacationSieveScript(options: VacationSieveOptions): string {
  const address = sanitizeHeaderLine(options.address).toLowerCase();
  const subject = sanitizeHeaderLine(options.subject || "Out of Office") || "Out of Office";
  const body = (options.body || "").replace(/\r\n/g, "\n").replace(/\u0000/g, "");
  const days = Math.max(1, Math.min(365, Math.trunc(options.replyIntervalDays || 1)));

  const conditions: string[] = [];
  if (options.startAt) {
    const startIso = toUtcIsoSeconds(options.startAt);
    conditions.push(`currentdate :zone "+0000" "iso8601" :value "ge" "${startIso}"`);
  }
  if (options.endAt) {
    const endIso = toUtcIsoSeconds(options.endAt);
    conditions.push(`currentdate :zone "+0000" "iso8601" :value "le" "${endIso}"`);
  }

  const vacationLines = [
    `vacation`,
    `  :days ${days}`,
    `  :addresses ["${escapeSieveString(address)}"]`,
    `  :subject "${escapeSieveString(subject)}"`,
    `  "${escapeSieveString(body)}";`
  ];

  if (conditions.length === 0) {
    return [
      `# Managed by MailCore Auto-Reply`,
      `require ["vacation"];`,
      ``,
      ...vacationLines,
      ``
    ].join("\n");
  }

  const indentedVacation = vacationLines.map((line) => `  ${line}`);
  const conditionBlock = conditions.length === 1
    ? `if ${conditions[0]} {`
    : `if allof (\n  ${conditions.join(",\n  ")}\n) {`;

  return [
    `# Managed by MailCore Auto-Reply`,
    `require ["vacation", "date", "relational"];`,
    ``,
    conditionBlock,
    ...indentedVacation,
    `}`,
    ``
  ].join("\n");
}

export function resolveMailboxHomePath(maildir: string, storageRoot = env.mailStoragePath): string {
  const root = path.resolve(storageRoot);
  const mailboxPath = path.resolve(root, maildir);
  if (mailboxPath === root || !mailboxPath.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Invalid mailbox storage path for ${maildir}`);
  }
  return mailboxPath;
}

async function tryChownVmail(targetPath: string): Promise<void> {
  try {
    await fs.chown(targetPath, VMAIL_UID, VMAIL_GID);
  } catch (err: any) {
    if (err?.code !== "EPERM" && err?.code !== "EINVAL" && err?.code !== "ENOENT") {
      throw err;
    }
  }
}

export async function syncMailboxAutoReplySieve(
  maildir: string,
  options: VacationSieveOptions & { enabled: boolean },
  storageRoot = env.mailStoragePath
): Promise<void> {
  const mailboxPath = resolveMailboxHomePath(maildir, storageRoot);
  const sievePath = path.join(mailboxPath, ".dovecot.sieve");
  const compiledPath = path.join(mailboxPath, ".dovecot.svbin");

  if (!options.enabled) {
    await fs.rm(sievePath, { force: true });
    await fs.rm(compiledPath, { force: true });
    return;
  }

  await fs.mkdir(mailboxPath, { recursive: true });
  await tryChownVmail(mailboxPath);

  const script = buildVacationSieveScript(options);
  await fs.writeFile(sievePath, script, { encoding: "utf8", mode: 0o644 });
  await tryChownVmail(sievePath);
  // Remove any previously compiled binary so Dovecot recompiles the updated script on next delivery.
  await fs.rm(compiledPath, { force: true });
}
