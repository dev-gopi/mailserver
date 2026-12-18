import { Request, Response } from "express";
import { systemService } from "../services/system.service";
import { systemRepository } from "../repositories/system.repository";
import { env } from "../config/env";

const canWrite = (req: Request) => req.admin?.role !== "viewer";

export class SystemController {
  async getDashboard(req: Request, res: Response) {
    try {
      const data = await systemService.getDashboardOverview();
      return res.json(data);
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Failed to load dashboard overview" });
    }
  }

  async checkServices(req: Request, res: Response) {
    try {
      const services = await systemService.checkServices();
      return res.json(services);
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Service check failed" });
    }
  }

  async restartService(req: Request, res: Response) {
    if (req.admin?.role !== "owner") return res.status(403).json({ error: "Only an owner can restart services" });
    if (!env.services.serviceRestartEnabled) return res.status(403).json({ error: "Service restart controls are disabled by SERVICE_RESTART_ENABLED" });
    try {
      return res.json(await systemService.restartService(req, req.params.service));
    } catch (err: any) {
      return res.status(err.statusCode || 500).json({ error: err.message || "Service restart failed" });
    }
  }

  async getServiceRestartStatus(_req: Request, res: Response) {
    return res.json({ enabled: env.services.serviceRestartEnabled });
  }

  async getMailQueue(req: Request, res: Response) {
    try {
      const queue = await systemService.getMailQueueStatus();
      return res.json(queue);
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Failed to inspect mail queue" });
    }
  }

  async getCertificateHealth(req: Request, res: Response) {
    try {
      return res.json(await systemService.getCertificateHealth());
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Certificate check failed" });
    }
  }

  async flushMailQueue(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    try {
      const result = await systemService.flushMailQueue(req);
      return res.json(result);
    } catch (err: any) {
      const status = err.message?.includes("not available") ? 501 : 500;
      return res.status(status).json({ error: err.message || "Queue flush failed" });
    }
  }

  async testSmtp(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    try {
      const result = await systemService.testSmtp(req, req.body);
      return res.json(result);
    } catch (err: any) {
      const status = err.message?.includes("not configured") ? 501 : 500;
      return res.status(status).json({ error: err.message || "SMTP test failed" });
    }
  }

  async testSpam(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    try {
      const result = await systemService.testSpam(req, req.body);
      return res.json(result);
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Spam filter test failed" });
    }
  }


  async getQuarantine(req: Request, res: Response) {
    try {
      const offset = Number(req.query.offset ?? 0);
      const limit = Number(req.query.limit ?? 50);
      const page = await systemRepository.getQuarantineMessagesPage(offset, limit);
      return res.json(page);
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Failed to inspect quarantine" });
    }
  }

  async previewQuarantine(req: Request, res: Response) {
    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
      res.setHeader("Pragma", "no-cache");
      return res.json(await systemService.previewQuarantinedMessage(req.params.queueId));
    } catch (err: any) {
      const status = err.statusCode || 503;
      return res.status(status).json({ error: err.message || "Failed to preview quarantined message" });
    }
  }

  async rescanReleaseQuarantine(req: Request, res: Response) {
    if (!canWrite(req)) return res.status(403).json({ error: "Read-only administrator" });
    try {
      return res.json(await systemService.rescanAndReleaseQuarantinedMessage(req, req.params.queueId));
    } catch (err: any) {
      const status = err.statusCode || (err.message?.includes("Invalid Postfix queue ID") ? 400 : 500);
      return res.status(status).json({ error: err.message || "Failed to rescan and release quarantined message" });
    }
  }

  async deleteQuarantine(req: Request, res: Response) {
    if (!canWrite(req)) return res.status(403).json({ error: "Read-only administrator" });
    try {
      return res.json(await systemService.deleteQuarantinedMessage(req, req.params.queueId));
    } catch (err: any) {
      const status = err.message?.includes("Invalid Postfix queue ID") ? 400 : 500;
      return res.status(status).json({ error: err.message || "Failed to delete quarantined message" });
    }
  }

  async warnQuarantineSender(req: Request, res: Response) {
    if (!canWrite(req)) return res.status(403).json({ error: "Read-only administrator" });
    try {
      const customMessage = typeof req.body?.customMessage === "string" ? req.body.customMessage : undefined;
      return res.json(await systemService.sendQuarantineWarningToSender(req, req.params.queueId, customMessage));
    } catch (err: any) {
      const status = err.statusCode || (err.message?.includes("Invalid Postfix queue ID") ? 400 : 500);
      return res.status(status).json({ error: err.message || "Failed to send warning email to sender" });
    }
  }

  async awarenessQuarantineRecipient(req: Request, res: Response) {
    if (!canWrite(req)) return res.status(403).json({ error: "Read-only administrator" });
    try {
      const customMessage = typeof req.body?.customMessage === "string" ? req.body.customMessage : undefined;
      return res.json(await systemService.sendQuarantineAwarenessToRecipients(req, req.params.queueId, customMessage));
    } catch (err: any) {
      const status = err.statusCode || (err.message?.includes("Invalid Postfix queue ID") ? 400 : 500);
      return res.status(status).json({ error: err.message || "Failed to send awareness email to recipient" });
    }
  }

  async bulkRescanReleaseQuarantine(req: Request, res: Response) {
    if (!canWrite(req)) return res.status(403).json({ error: "Read-only administrator" });
    try {
      return res.json(await systemService.bulkQuarantineAction(req, "rescan-release", req.body.queueIds));
    } catch (err: any) {
      return res.status(err.statusCode || 500).json({ error: err.message || "Bulk rescan & release failed" });
    }
  }

  async bulkDeleteQuarantine(req: Request, res: Response) {
    if (!canWrite(req)) return res.status(403).json({ error: "Read-only administrator" });
    try {
      return res.json(await systemService.bulkQuarantineAction(req, "delete", req.body.queueIds));
    } catch (err: any) {
      return res.status(err.statusCode || 500).json({ error: err.message || "Bulk delete failed" });
    }
  }

  async bulkWarnQuarantineSender(req: Request, res: Response) {
    if (!canWrite(req)) return res.status(403).json({ error: "Read-only administrator" });
    try {
      const customMessage = typeof req.body?.customMessage === "string" ? req.body.customMessage : undefined;
      return res.json(await systemService.bulkQuarantineAction(req, "warn-sender", req.body.queueIds, customMessage));
    } catch (err: any) {
      return res.status(err.statusCode || 500).json({ error: err.message || "Bulk sender warning failed" });
    }
  }

  async bulkAwarenessQuarantineRecipient(req: Request, res: Response) {
    if (!canWrite(req)) return res.status(403).json({ error: "Read-only administrator" });
    try {
      const customMessage = typeof req.body?.customMessage === "string" ? req.body.customMessage : undefined;
      return res.json(await systemService.bulkQuarantineAction(req, "awareness-recipient", req.body.queueIds, customMessage));
    } catch (err: any) {
      return res.status(err.statusCode || 500).json({ error: err.message || "Bulk recipient awareness failed" });
    }
  }

  async getTaskQueueStats(req: Request, res: Response) {
    const stats = await systemService.getTaskQueueStats();
    return res.json(stats);
  }

  async checkDeliverability(req: Request, res: Response) {
    try {
      const domain = typeof req.query.domain === "string" ? req.query.domain : undefined;
      return res.json(await systemService.checkDeliverability(domain));
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Deliverability check failed" });
    }
  }

  async getDnsSettings(req: Request, res: Response) {
    try {
      return res.json(await systemService.getDnsSettings());
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Failed to load DNS settings" });
    }
  }

  async updateDnsSettings(req: Request, res: Response) {
    if (!canWrite(req)) {
      return res.status(403).json({ error: "Read-only administrator" });
    }
    try {
      const result = await systemService.updateDnsSettings(req, req.body);
      return res.json(result);
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Failed to update DNS settings" });
    }
  }
}

export const systemController = new SystemController();
