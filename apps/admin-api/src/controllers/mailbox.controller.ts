import { Request, Response } from "express";
import { mailboxService } from "../services/mailbox.service";
import { autoReplyService } from "../services/auto-reply.service";

const canWrite = (req: Request) => req.admin?.role !== "viewer";

export class MailboxController {
  async list(req: Request, res: Response) {
    try {
      const { limit, offset } = req.query as { limit?: number; offset?: number };
      if (limit !== undefined || offset !== undefined) {
        const pageLimit = limit ?? 25;
        const pageOffset = offset ?? 0;
        const page = await mailboxService.getMailboxesPage(pageLimit, pageOffset);
        return res.json({
          items: page.items,
          pagination: { limit: pageLimit, offset: pageOffset, total: page.total, hasMore: pageOffset + page.items.length < page.total }
        });
      }
      const mailboxes = await mailboxService.getAllMailboxes();
      return res.json(mailboxes);
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Failed to list mailboxes" });
    }
  }

  async get(req: Request, res: Response) {
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid mailbox ID" });

    try {
      const mb = await mailboxService.getMailboxById(id);
      return res.json(mb);
    } catch (err: any) {
      return res.status(404).json({ error: err.message });
    }
  }

  async create(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    try {
      const mb = await mailboxService.createMailbox(req, req.body);
      return res.status(201).json(mb);
    } catch (err: any) {
      const status = err.message.includes("already exists") ? 409 : 400;
      return res.status(status).json({ error: err.message });
    }
  }

  async update(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid mailbox ID" });

    try {
      const updated = await mailboxService.updateMailbox(req, id, req.body);
      return res.json(updated);
    } catch (err: any) {
      const status = err.message.includes("not found") ? 404 : 400;
      return res.status(status).json({ error: err.message });
    }
  }

  async delete(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid mailbox ID" });

    try {
      await mailboxService.deleteMailbox(req, id);
      return res.status(204).end();
    } catch (err: any) {
      return res.status(404).json({ error: err.message });
    }
  }

  async testAuth(req: Request, res: Response) {
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid mailbox ID" });

    const { password } = req.body;
    if (typeof password !== "string" || !password) {
      return res.status(400).json({ error: "password string is required to test IMAP/SMTP login" });
    }

    try {
      const result = await mailboxService.testUserAuth(req, id, password);
      return res.json(result);
    } catch (err: any) {
      return res.status(404).json({ error: err.message });
    }
  }

  async getClientConfig(req: Request, res: Response) {
    const target = (req.query.email || req.query.domain || "") as string;
    const config = await mailboxService.getClientConfig(target);

    if (req.query.format === "xml") {
      res.setHeader("Content-Type", "application/xml");
      return res.send(config.thunderbirdXml);
    }

    return res.json(config);
  }

  async notifyDefaultPassword(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid mailbox ID" });

    try {
      const result = await mailboxService.notifyDefaultPasswordUser(req, id, req.body);
      return res.json(result);
    } catch (err: any) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 500;
      return res.status(status).json({ error: err?.message || "Failed to send password reminder email" });
    }
  }

  async notifyDefaultPasswordBulk(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    try {
      const result = await mailboxService.notifyDefaultPasswordUsersBulk(req, req.body);
      return res.json(result);
    } catch (err: any) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 500;
      return res.status(status).json({ error: err?.message || "Failed to send bulk password reminder emails" });
    }
  }

  async getAutoReply(req: Request, res: Response) {
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid mailbox ID" });

    try {
      const result = await autoReplyService.getForMailbox(id);
      return res.json(result);
    } catch (err: any) {
      const status = err?.message?.includes("not found") ? 404 : 400;
      return res.status(status).json({ error: err?.message || "Failed to load auto-reply settings" });
    }
  }

  async updateAutoReply(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid mailbox ID" });

    try {
      const result = await autoReplyService.upsertForMailbox(req, id, req.body);
      return res.json(result);
    } catch (err: any) {
      const status = err?.message?.includes("not found") ? 404 : 400;
      return res.status(status).json({ error: err?.message || "Failed to save auto-reply settings" });
    }
  }

  async deleteAutoReply(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    const id = Number(req.params.id);
    if (!id || isNaN(id)) return res.status(400).json({ error: "Invalid mailbox ID" });

    try {
      const result = await autoReplyService.deleteForMailbox(req, id);
      return res.json(result);
    } catch (err: any) {
      const status = err?.message?.includes("not found") ? 404 : 400;
      return res.status(status).json({ error: err?.message || "Failed to disable auto-reply" });
    }
  }
}

export const mailboxController = new MailboxController();
