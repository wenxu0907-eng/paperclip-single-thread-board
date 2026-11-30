import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  createModelSubscriptionSchema,
  reorderModelSubscriptionsSchema,
  setAgentSubscriptionFailoverSchema,
  updateModelSubscriptionSchema,
  type ModelSubscriptionListResponse,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";
import { logActivity } from "../services/index.js";
import { modelSubscriptionService, toModelSubscriptionApi } from "../services/model-subscriptions.js";

export function modelSubscriptionRoutes(db: Db, opts: { fetchImpl?: typeof fetch } = {}) {
  const router = Router();
  const svc = modelSubscriptionService(db, { fetchImpl: opts.fetchImpl });

  async function loadOwned(companyId: string, subscriptionId: string) {
    const row = await svc.getById(subscriptionId);
    return row && row.companyId === companyId ? row : null;
  }

  router.get("/companies/:companyId/model-subscriptions", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const now = new Date();
    const [rows, agentOptIns] = await Promise.all([svc.list(companyId), svc.listAgentOptIns(companyId)]);
    const body: ModelSubscriptionListResponse = {
      subscriptions: rows.map((row) => toModelSubscriptionApi(row, now)),
      agents: agentOptIns,
    };
    res.json(body);
  });

  router.post(
    "/companies/:companyId/model-subscriptions",
    validate(createModelSubscriptionSchema),
    async (req, res) => {
      assertBoard(req);
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const actorId = req.actor.userId ?? "board";
      const created = await svc.create(companyId, req.body, { userId: req.actor.userId ?? null });
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId,
        action: "model_subscription.created",
        entityType: "model_subscription",
        entityId: created.id,
        details: { name: created.name, provider: created.provider, model: created.model },
      });
      res.status(201).json(toModelSubscriptionApi(created));
    },
  );

  router.post(
    "/companies/:companyId/model-subscriptions/reorder",
    validate(reorderModelSubscriptionsSchema),
    async (req, res) => {
      assertBoard(req);
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const rows = await svc.reorder(companyId, req.body.subscriptionIds);
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "model_subscription.reordered",
        entityType: "company",
        entityId: companyId,
        details: { subscriptionIds: req.body.subscriptionIds },
      });
      const now = new Date();
      res.json(rows.map((row) => toModelSubscriptionApi(row, now)));
    },
  );

  router.put(
    "/companies/:companyId/model-subscriptions/agents/:agentId",
    validate(setAgentSubscriptionFailoverSchema),
    async (req, res) => {
      assertBoard(req);
      const companyId = req.params.companyId as string;
      const agentId = req.params.agentId as string;
      assertCompanyAccess(req, companyId);
      const failover = await svc.setAgentFailover(companyId, agentId, req.body);
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "agent.subscription_failover_updated",
        entityType: "agent",
        entityId: agentId,
        details: { failover },
      });
      res.json({ agentId, failover });
    },
  );

  router.patch(
    "/companies/:companyId/model-subscriptions/:subscriptionId",
    validate(updateModelSubscriptionSchema),
    async (req, res) => {
      assertBoard(req);
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const existing = await loadOwned(companyId, req.params.subscriptionId as string);
      if (!existing) {
        res.status(404).json({ error: "Model subscription not found" });
        return;
      }
      const updated = await svc.update(existing, req.body, { userId: req.actor.userId ?? null });
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "model_subscription.updated",
        entityType: "model_subscription",
        entityId: updated.id,
        details: {
          // Never log the key itself, only that it changed.
          changed: Object.keys(req.body).map((key) => (key === "apiKey" ? "apiKey(rotated)" : key)),
        },
      });
      res.json(toModelSubscriptionApi(updated));
    },
  );

  router.delete("/companies/:companyId/model-subscriptions/:subscriptionId", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const existing = await loadOwned(companyId, req.params.subscriptionId as string);
    if (!existing) {
      res.status(404).json({ error: "Model subscription not found" });
      return;
    }
    await svc.remove(existing);
    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "model_subscription.deleted",
      entityType: "model_subscription",
      entityId: existing.id,
      details: { name: existing.name, provider: existing.provider },
    });
    res.status(204).end();
  });

  router.post("/companies/:companyId/model-subscriptions/:subscriptionId/test", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const existing = await loadOwned(companyId, req.params.subscriptionId as string);
    if (!existing) {
      res.status(404).json({ error: "Model subscription not found" });
      return;
    }
    res.json(await svc.test(existing));
  });

  return router;
}
