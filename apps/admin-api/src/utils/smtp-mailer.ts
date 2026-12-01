import net from "net";
import { env } from "../config/env";
import { domainRepository } from "../repositories/domain.repository";
import { mailDnsSettingsRepository } from "../repositories/mail-dns-settings.repository";
import { taskQueue } from "../queue/task-queue";

export interface SmtpDeliveryJobPayload {
  sender: string;
  recipient: string;
  message: string;
  mailHostname: string;
}

export const SMTP_DELIVER_JOB_NAME = "smtp.deliver";
let smtpHandlerRegistered = false;

export function sanitizeEmailHeader(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function isDeliverableEmail(address: string): boolean {
  const trimmed = address.trim();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(trimmed) && !/[\r\n]/.test(trimmed);
}

export function formatSmtpEmail(
  sender: string,
  recipient: string,
  subject: string,
  body: string,
  messageId: string
): string {
  return [
    `From: ${sanitizeEmailHeader(sender)}`,
    `To: ${sanitizeEmailHeader(recipient)}`,
    `Subject: ${sanitizeEmailHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${sanitizeEmailHeader(messageId)}`,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    body.replace(/\r?\n/g, "\r\n").replace(/^\./gm, ".."),
    ""
  ].join("\r\n");
}

export async function resolveSmtpNotificationContext(senderLocalPart = "security") {
  if (!env.services.postfixHost || !env.services.postfixPort) {
    const error = new Error("SMTP delivery is not configured") as Error & { statusCode?: number };
    error.statusCode = 503;
    throw error;
  }
  const settings = await mailDnsSettingsRepository.get();
  const verifiedDomains = await domainRepository.findAllVirtual();
  const domain = verifiedDomains[0]?.name || settings.mail_domain;
  return {
    sender: `${senderLocalPart}@${domain}`,
    domain,
    mailHostname: settings.mail_hostname
  };
}

export function sendSmtpEmail(
  sender: string,
  recipient: string,
  message: string,
  mailHostname: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({
      host: env.services.postfixHost,
      port: env.services.postfixPort
    });
    let buffer = "";
    let step = 0;
    let dataSent = false;
    let lastResponse = "";
    const commands = [
      `EHLO ${mailHostname}`,
      `MAIL FROM:<${sender}>`,
      `RCPT TO:<${recipient}>`,
      "DATA"
    ];

    socket.setTimeout(10000);
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    const sendNext = () => {
      if (step < commands.length) {
        socket.write(`${commands[step++]}\r\n`);
      } else if (!dataSent) {
        dataSent = true;
        socket.write(`${message}\r\n.\r\n`);
      } else {
        socket.write("QUIT\r\n");
        resolve(lastResponse);
        socket.end();
      }
    };

    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes("\r\n")) {
        const lineEnd = buffer.indexOf("\r\n");
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        lastResponse = line;
        if (!line.trim()) continue;
        const codeMatch = line.match(/^(\d{3})([ -]?)/);
        if (!codeMatch) {
          fail(new Error(`Postfix invalid SMTP response: ${line}`));
          return;
        }
        const code = Number(codeMatch[1]);
        const isContinuation = codeMatch[2] === "-";
        if (code >= 400) {
          fail(new Error(`Postfix rejected email: ${line}`));
          return;
        }
        if (code >= 200 && code < 400 && (!isContinuation || code === 220)) {
          sendNext();
        }
      }
    });
    socket.on("connect", () => undefined);
    socket.on("timeout", () => fail(new Error("Postfix SMTP delivery timed out")));
    socket.on("error", (error) => reject(new Error(`Postfix SMTP delivery unavailable: ${error.message}`)));
    socket.on("close", () => undefined);
  });
}

export function isTransientSmtpError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || "");
  if (/Postfix rejected email:\s*4\d{2}\b/i.test(message)) return true;
  if (/Postfix SMTP delivery (timed out|unavailable)/i.test(message)) return true;
  if (/(ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|ECONNRESET|EPIPE)/i.test(message)) return true;
  return false;
}

export function registerSmtpDeliveryQueueHandler(): void {
  if (smtpHandlerRegistered) return;
  smtpHandlerRegistered = true;
  taskQueue.registerHandler<SmtpDeliveryJobPayload>(SMTP_DELIVER_JOB_NAME, async (job) => {
    const { sender, recipient, message, mailHostname } = job.data;
    return sendSmtpEmail(sender, recipient, message, mailHostname);
  });
}

export async function sendSmtpEmailWithRetryFallback(
  sender: string,
  recipient: string,
  message: string,
  mailHostname: string
): Promise<{ status: "sent" | "queued_for_retry"; queueResponse?: string; jobId?: string }> {
  try {
    const queueResponse = await sendSmtpEmail(sender, recipient, message, mailHostname);
    return { status: "sent", queueResponse };
  } catch (error) {
    if (!isTransientSmtpError(error)) {
      throw error;
    }
    registerSmtpDeliveryQueueHandler();
    const job = await taskQueue.enqueue<SmtpDeliveryJobPayload>(
      SMTP_DELIVER_JOB_NAME,
      { sender, recipient, message, mailHostname },
      { maxAttempts: 10 }
    );
    return { status: "queued_for_retry", jobId: job.id };
  }
}
