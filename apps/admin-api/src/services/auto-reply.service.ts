import bcrypt from "bcryptjs";
import { Request } from "express";
import { mailboxRepository } from "../repositories/mailbox.repository";
import { autoReplyRepository } from "../repositories/auto-reply.repository";
import { MailboxAutoReplyEntity, MailboxEntity } from "../models/entities";
import { syncMailboxAutoReplySieve } from "../utils/sieve-auto-reply";
import { auditService } from "./audit";

export interface AutoReplyInput {
  enabled: boolean;
  subject: string;
  body: string;
  startAt?: string | null;
  endAt?: string | null;
  replyIntervalDays?: number;
}

export interface AutoReplyPayload {
  enabled: boolean;
  subject: string;
  body: string;
  startAt: string | null;
  endAt: string | null;
  replyIntervalDays: number;
  updatedAt: string | null;
}

function toPayload(row: MailboxAutoReplyEntity | null): AutoReplyPayload {
  if (!row) {
    return {
      enabled: false,
      subject: "Out of Office",
      body: "",
      startAt: null,
      endAt: null,
      replyIntervalDays: 1,
      updatedAt: null
    };
  }
  return {
    enabled: Boolean(row.enabled),
    subject: row.subject || "Out of Office",
    body: row.body || "",
    startAt: row.start_at ? new Date(row.start_at).toISOString() : null,
    endAt: row.end_at ? new Date(row.end_at).toISOString() : null,
    replyIntervalDays: Number(row.reply_interval_days) || 1,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

function parseSchedule(startAt?: string | null, endAt?: string | null): { start: Date | null; end: Date | null } {
  const start = startAt ? new Date(startAt) : null;
  const end = endAt ? new Date(endAt) : null;
  if (start && Number.isNaN(start.getTime())) {
    throw new Error("Invalid start date");
  }
  if (end && Number.isNaN(end.getTime())) {
    throw new Error("Invalid end date");
  }
  if (start && end && end <= start) {
    throw new Error("End date must be after start date");
  }
  return { start, end };
}

export class AutoReplyService {
  private async authenticateMailboxUser(
    req: Request,
    email: string,
    password: string
  ): Promise<MailboxEntity> {
    const address = email.toLowerCase().trim();
    const mailbox = await mailboxRepository.findByAddress(address);
    if (!mailbox) {
      throw new Error("Invalid email address or password");
    }
    if (!mailbox.active) {
      throw new Error("Account is suspended. Please contact your system administrator.");
    }
    const storedHash = await mailboxRepository.getPasswordHash(mailbox.id);
    if (!storedHash) {
      throw new Error("Invalid email address or password");
    }
    const cleanHash = storedHash.replace(/^\{BLF-CRYPT\}/i, "");
    const matches = await bcrypt.compare(password, cleanHash);
    if (!matches) {
      await auditService.log(req, "mailbox.self_auto_reply.auth_failed", "mailbox", mailbox.id, {
        address: mailbox.address
      });
      throw new Error("Invalid email address or password");
    }
    return mailbox;
  }

  private async saveAndSync(
    mailbox: MailboxEntity,
    input: AutoReplyInput
  ): Promise<AutoReplyPayload> {
    const subject = (input.subject || "Out of Office").trim() || "Out of Office";
    const body = (input.body || "").trim();
    const replyIntervalDays = input.replyIntervalDays ?? 1;
    const { start, end } = parseSchedule(input.startAt, input.endAt);

    if (input.enabled && !body) {
      throw new Error("Auto-reply message body is required when auto-reply is enabled");
    }

    const saved = await autoReplyRepository.upsert(mailbox.id, {
      enabled: Boolean(input.enabled),
      subject,
      body,
      startAt: start,
      endAt: end,
      replyIntervalDays
    });

    await syncMailboxAutoReplySieve(mailbox.maildir, {
      enabled: saved.enabled,
      address: mailbox.address,
      subject: saved.subject,
      body: saved.body,
      startAt: saved.start_at,
      endAt: saved.end_at,
      replyIntervalDays: saved.reply_interval_days
    });

    return toPayload(saved);
  }

  async getForMailbox(mailboxId: number) {
    const mailbox = await mailboxRepository.findById(mailboxId);
    if (!mailbox) {
      throw new Error("Mailbox not found");
    }
    const row = await autoReplyRepository.findByMailboxId(mailbox.id);
    return {
      mailboxId: mailbox.id,
      address: mailbox.address,
      ...toPayload(row)
    };
  }

  async upsertForMailbox(req: Request, mailboxId: number, input: AutoReplyInput) {
    const mailbox = await mailboxRepository.findById(mailboxId);
    if (!mailbox) {
      throw new Error("Mailbox not found");
    }
    const payload = await this.saveAndSync(mailbox, input);
    await auditService.log(req, "mailbox.auto_reply.update", "mailbox", mailbox.id, {
      address: mailbox.address,
      enabled: payload.enabled,
      start_at: payload.startAt,
      end_at: payload.endAt,
      reply_interval_days: payload.replyIntervalDays
    });
    return {
      mailboxId: mailbox.id,
      address: mailbox.address,
      ...payload
    };
  }

  async deleteForMailbox(req: Request, mailboxId: number) {
    const mailbox = await mailboxRepository.findById(mailboxId);
    if (!mailbox) {
      throw new Error("Mailbox not found");
    }
    await autoReplyRepository.deleteByMailboxId(mailbox.id);
    await syncMailboxAutoReplySieve(mailbox.maildir, {
      enabled: false,
      address: mailbox.address,
      subject: "",
      body: "",
      replyIntervalDays: 1
    });
    await auditService.log(req, "mailbox.auto_reply.delete", "mailbox", mailbox.id, {
      address: mailbox.address
    });
    return { success: true };
  }

  async lookupByMailboxUser(req: Request, input: { email: string; password: string }) {
    const mailbox = await this.authenticateMailboxUser(req, input.email, input.password);
    const row = await autoReplyRepository.findByMailboxId(mailbox.id);
    return {
      address: mailbox.address,
      displayName: mailbox.display_name,
      autoReply: toPayload(row)
    };
  }

  async upsertByMailboxUser(
    req: Request,
    input: { email: string; password: string } & AutoReplyInput
  ) {
    const mailbox = await this.authenticateMailboxUser(req, input.email, input.password);
    const autoReply = await this.saveAndSync(mailbox, input);
    await auditService.log(req, "mailbox.self_auto_reply.update", "mailbox", mailbox.id, {
      address: mailbox.address,
      enabled: autoReply.enabled,
      start_at: autoReply.startAt,
      end_at: autoReply.endAt,
      reply_interval_days: autoReply.replyIntervalDays
    });
    return {
      success: true,
      address: mailbox.address,
      displayName: mailbox.display_name,
      autoReply
    };
  }
}

export const autoReplyService = new AutoReplyService();
