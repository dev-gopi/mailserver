import { db } from "../db/pool";
import { MailboxAutoReplyEntity } from "../models/entities";

export class AutoReplyRepository {
  async findByMailboxId(mailboxId: number): Promise<MailboxAutoReplyEntity | null> {
    const res = await db.query<MailboxAutoReplyEntity>(
      `SELECT id, mailbox_id, enabled, subject, body, start_at, end_at,
              reply_interval_days, created_at, updated_at
       FROM mailbox_auto_replies
       WHERE mailbox_id = $1`,
      [mailboxId]
    );
    return res.rows[0] || null;
  }

  async upsert(
    mailboxId: number,
    data: {
      enabled: boolean;
      subject: string;
      body: string;
      startAt: Date | null;
      endAt: Date | null;
      replyIntervalDays: number;
    }
  ): Promise<MailboxAutoReplyEntity> {
    const res = await db.query<MailboxAutoReplyEntity>(
      `INSERT INTO mailbox_auto_replies (
         mailbox_id, enabled, subject, body, start_at, end_at, reply_interval_days
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (mailbox_id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         subject = EXCLUDED.subject,
         body = EXCLUDED.body,
         start_at = EXCLUDED.start_at,
         end_at = EXCLUDED.end_at,
         reply_interval_days = EXCLUDED.reply_interval_days
       RETURNING id, mailbox_id, enabled, subject, body, start_at, end_at,
                 reply_interval_days, created_at, updated_at`,
      [
        mailboxId,
        data.enabled,
        data.subject,
        data.body,
        data.startAt,
        data.endAt,
        data.replyIntervalDays
      ]
    );
    return res.rows[0];
  }

  async deleteByMailboxId(mailboxId: number): Promise<boolean> {
    const res = await db.query(
      "DELETE FROM mailbox_auto_replies WHERE mailbox_id = $1",
      [mailboxId]
    );
    return (res.rowCount ?? 0) > 0;
  }
}

export const autoReplyRepository = new AutoReplyRepository();
