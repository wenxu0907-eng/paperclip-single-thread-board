import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  createAiFailoverMemberSchema,
  reorderAiFailoverMembersSchema,
  setAgentSubscriptionFailoverSchema,
  updateAiFailoverMemberSchema,
  type AiFailoverListResponse,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";
import { canManageAiConnections } from "./ai-connections.js";
import { forbidden } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { aiConnectionFailoverService, toAiFailoverMemberApi } from "../services/ai-connection-failover.js";

export function aiConnectionFailoverRoutes(db: Db, opts: { fetchImpl?: typeof fetch } = {}) {
  const router = Router();
  const svc = aiConnectionFailoverService(db, { fetchImpl: opts.fetchImpl });

  function boardCompany(req: Request) {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    return companyId;
  }

  async function managedCompany(req: Request) {
    const companyId = boardCompany(req);
    if (!(await canManageAiConnections(db, req, companyId))) throw forbidden("Manage connections permission is required");
    return companyId;
  }

  function actor(req: Request) {
    const info = getActorInfo(req);
    return { actorType: info.actorType, actorId: info.actorId };
  }

  async function loadOwned(companyId: string, memberId: string) {
    const row = await svc.getById(memberId);
    return row && row.companyId === companyId ? row : null;
  }

  router.get("/companies/:companyId/ai-connection-failover", async (req, res) => {
    const companyId = boardCompany(req);
    const now = new Date();
    const [rows, agentOptIns] = await Promise.all([svc.list(companyId), svc.listAgentOptIns(companyId)]);
    const body: AiFailoverListResponse = {
      members: rows.map((row) => toAiFailoverMemberApi(row, now)),
      agents: agentOptIns,
    };
    res.json(body);
  });

  router.post("/companies/:companyId/ai-connection-failover", validate(createAiFailoverMemberSchema), async (req, res) => {
    const companyId = await managedCompany(req);
    const created = await svc.create(companyId, req.body, { userId: getActorInfo(req).actorId });
    await logActivity(db, {
      companyId, ...actor(req),
      action: "ai_connection_failover.member_added",
      entityType: "ai_connection_failover_member",
      entityId: created.id,
      details: { label: created.label, connectionId: created.connectionId, model: created.model },
    });
    res.status(201).json(toAiFailoverMemberApi(created));
  });

  router.post("/companies/:companyId/ai-connection-failover/reorder", validate(reorderAiFailoverMembersSchema), async (req, res) => {
    const companyId = await managedCompany(req);
    const rows = await svc.reorder(companyId, req.body.memberIds);
    await logActivity(db, {
      companyId, ...actor(req),
      action: "ai_connection_failover.reordered",
      entityType: "company",
      entityId: companyId,
      details: { memberIds: req.body.memberIds },
    });
    const now = new Date();
    res.json(rows.map((row) => toAiFailoverMemberApi(row, now)));
  });

  router.put("/companies/:companyId/ai-connection-failover/agents/:agentId", validate(setAgentSubscriptionFailoverSchema), async (req, res) => {
    const companyId = await managedCompany(req);
    const agentId = req.params.agentId as string;
    const failover = await svc.setAgentFailover(companyId, agentId, req.body);
    await logActivity(db, {
      companyId, ...actor(req),
      action: "agent.subscription_failover_updated",
      entityType: "agent",
      entityId: agentId,
      details: { failover },
    });
    res.json({ agentId, failover });
  });

  router.patch("/companies/:companyId/ai-connection-failover/:memberId", validate(updateAiFailoverMemberSchema), async (req, res) => {
    const companyId = await managedCompany(req);
    const existing = await loadOwned(companyId, req.params.memberId as string);
    if (!existing) {
      res.status(404).json({ error: "Failover account not found" });
      return;
    }
    const updated = await svc.update(existing, req.body);
    await logActivity(db, {
      companyId, ...actor(req),
      action: "ai_connection_failover.member_updated",
      entityType: "ai_connection_failover_member",
      entityId: updated.id,
      details: { changed: Object.keys(req.body) },
    });
    res.json(toAiFailoverMemberApi(updated));
  });

  router.delete("/companies/:companyId/ai-connection-failover/:memberId", async (req, res) => {
    const companyId = await managedCompany(req);
    const existing = await loadOwned(companyId, req.params.memberId as string);
    if (!existing) {
      res.status(404).json({ error: "Failover account not found" });
      return;
    }
    await svc.remove(existing);
    await logActivity(db, {
      companyId, ...actor(req),
      action: "ai_connection_failover.member_removed",
      entityType: "ai_connection_failover_member",
      entityId: existing.id,
      details: { label: existing.label },
    });
    res.status(204).end();
  });

  router.post("/companies/:companyId/ai-connection-failover/:memberId/test", async (req, res) => {
    const companyId = await managedCompany(req);
    const existing = await loadOwned(companyId, req.params.memberId as string);
    if (!existing) {
      res.status(404).json({ error: "Failover account not found" });
      return;
    }
    res.json(await svc.test(existing, { userId: getActorInfo(req).actorId }));
  });

  return router;
}
