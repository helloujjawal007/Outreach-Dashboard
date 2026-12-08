import { Router, Request, Response } from 'express';
import { fiveSlotSenderService, maskSecret } from '../services/fiveSlotSenderService';

export const slotsRouter = Router();

/**
 * GET /api/slots/status
 * Returns current status of all 5 slots A-E, next send times, queued leads, assigned mailboxes
 */
slotsRouter.get('/status', async (_req: Request, res: Response) => {
  try {
    const status = await fiveSlotSenderService.getSlotsStatus();
    res.json({ success: true, ...status });
  } catch (err: any) {
    console.error('[slotsRouter.status] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to fetch slots status' });
  }
});

/**
 * POST /api/slots/settings
 * Update slot cycle duration, offset, or TD webhook credentials
 */
slotsRouter.post('/settings', async (req: Request, res: Response) => {
  try {
    const updated = await fiveSlotSenderService.updateSettings(req.body);
    const safeSettings = {
      ...updated,
      td_shared_secret: undefined as any,
      td_shared_secret_masked: maskSecret(updated.td_shared_secret),
      td_callback_secret: undefined as any,
      td_callback_secret_masked: maskSecret(updated.td_callback_secret),
    };
    res.json({ success: true, settings: safeSettings });
  } catch (err: any) {
    console.error('[slotsRouter.settings] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to update slots settings' });
  }
});

/**
 * POST /api/slots/trigger-tick
 * Manually fire a global scheduler tick for testing / verification
 * Supports { force: true } to bypass window/cap guards for instant manual send testing
 */
slotsRouter.post('/trigger-tick', async (req: Request, res: Response) => {
  try {
    const force = req.body?.force === true;
    const result = await fiveSlotSenderService.processGlobalTick(
      undefined,
      undefined,
      force
        ? {
            bypassWindow: true,
            bypassMinGap: true,
            bypassDailyCap: true,
            forceSend: true,
          }
        : undefined
    );
    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('[slotsRouter.trigger-tick] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to trigger slot tick' });
  }
});

/**
 * POST /api/slots/distribute-leads
 * Explicitly partitions and splits active unassigned leads across Slots A-E round-robin
 * Supports { rebalanceAll: true } to re-partition all active leads evenly
 */
slotsRouter.post('/distribute-leads', async (req: Request, res: Response) => {
  try {
    const { rebalanceAll, listId, replaceExisting } = req.body || {};
    const result = await fiveSlotSenderService.autoAssignUnassignedLeads({
      rebalanceAll,
      listId,
      replaceExisting: replaceExisting !== undefined ? Boolean(replaceExisting) : Boolean(listId),
    });
    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('[slotsRouter.distribute-leads] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to distribute leads across slots' });
  }
});

/**
 * POST /api/slots/reset-circuit-breaker
 * Resets the circuit breaker and resumes slot sender
 */
slotsRouter.post('/reset-circuit-breaker', async (_req: Request, res: Response) => {
  try {
    fiveSlotSenderService.resetCircuitBreaker();
    await fiveSlotSenderService.updateSettings({ is_active: true });
    res.json({ success: true, message: 'Circuit breaker reset. 5-slot sender resumed.' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to reset circuit breaker' });
  }
});

/**
 * POST /api/slots/toggle-pause
 * Toggles pause or resumes 5-slot sending
 */
slotsRouter.post('/toggle-pause', async (req: Request, res: Response) => {
  try {
    const { pause } = req.body || {};
    const result = await fiveSlotSenderService.togglePause(pause);
    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('[slotsRouter.toggle-pause] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to toggle pause state' });
  }
});

/**
 * POST /api/slots/terminate
 * Terminates active sending schedule (all slots or single selected slot)
 * Unassigns leads from queue, cancels pending dispatches, and leaves CRM leads intact.
 */
slotsRouter.post('/terminate', async (req: Request, res: Response) => {
  try {
    const { slotId, pauseSender } = req.body || {};
    const result = await fiveSlotSenderService.terminateSlotSchedule({ slotId, pauseSender });
    res.json(result);
  } catch (err: any) {
    console.error('[slotsRouter.terminate] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to terminate slot schedule' });
  }
});

/**
 * POST /api/slots/queue-list
 * Adds a list schedule to the Schedule Queue so it auto-starts after the active schedule completes
 */
slotsRouter.post('/queue-list', async (req: Request, res: Response) => {
  try {
    const { listId, listName, slotCycleMin, slotOffsetMin, globalMinGapSec, scheduledFor } = req.body || {};
    if (!listId) {
      return res.status(400).json({ success: false, error: 'listId is required' });
    }
    const result = await fiveSlotSenderService.enqueueListSchedule({
      listId,
      listName,
      slotCycleMin,
      slotOffsetMin,
      globalMinGapSec,
      scheduledFor,
    });
    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('[slotsRouter.queue-list] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to queue list schedule' });
  }
});

/**
 * DELETE /api/slots/queue/:queueId
 * Removes a queued list schedule from the Schedule Queue
 */
slotsRouter.delete('/queue/:queueId', async (req: Request, res: Response) => {
  try {
    const queueId = String(req.params.queueId || '').trim();
    if (!queueId) {
      return res.status(400).json({ success: false, error: 'queueId is required' });
    }
    const result = await fiveSlotSenderService.removeQueuedListSchedule(queueId);
    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('[slotsRouter.queue-delete] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to remove queued list schedule' });
  }
});

/**
 * POST /api/slots/assign-lead
 * Assign a lead to a sticky round-robin slot and trigger audit
 */
slotsRouter.post('/assign-lead', async (req: Request, res: Response) => {
  try {
    const { leadId } = req.body;
    if (!leadId) {
      return res.status(400).json({ success: false, error: 'leadId is required' });
    }
    const slotId = await fiveSlotSenderService.assignLeadToSlot(leadId);
    res.json({ success: true, leadId, slotId });
  } catch (err: any) {
    console.error('[slotsRouter.assign-lead] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to assign slot' });
  }
});

/**
 * POST /api/slots/test-td-connection
 * Tests connectivity and secret verification with Technical Dashboard (TD)
 */
slotsRouter.post('/test-td-connection', async (req: Request, res: Response) => {
  try {
    const { url, secret } = req.body || {};
    const result = await fiveSlotSenderService.testTdConnection(url, secret);
    res.json({ success: result.ok, ...result });
  } catch (err: any) {
    console.error('[slotsRouter.test-td-connection] Error:', err);
    res.status(500).json({ success: false, ok: false, message: err?.message || 'TD probe failure' });
  }
});

/**
 * POST /api/slots/test-five-leads
 * Executes 7-step pipeline test across all 5 slots (Slot 1 to 5) for 5 leads and logs steps to console:
 *   1. Scraped Site URL
 *   2. Sent Site URL to Technical Audit dashboard
 *   3. Received JSON from Technical Dashboard
 *   4. Transformed in PDF
 *   5. Email Drafted
 *   6. PDF Attached
 *   7. Email Sent
 */
slotsRouter.post('/test-five-leads', async (req: Request, res: Response) => {
  try {
    const { leadIds } = req.body || {};
    const result = await fiveSlotSenderService.testFiveSlots({ leadIds });
    res.json({ ...result, success: true });
  } catch (err: any) {
    console.error('[slotsRouter.test-five-leads] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to execute 5-slot test' });
  }
});

/**
 * GET /api/slots/history
 * Returns slot-wise sending history, all lists with total leads & per-slot breakdown, and exact sent message logs
 */
slotsRouter.get('/history', async (req: Request, res: Response) => {
  try {
    const slotId = typeof req.query.slotId === 'string' ? req.query.slotId : undefined;
    const listId = typeof req.query.listId === 'string' ? req.query.listId : undefined;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : undefined;

    const history = await fiveSlotSenderService.getSlotSendingHistory({
      slotId,
      listId,
      status,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    res.json({ success: true, ...history });
  } catch (err: any) {
    console.error('[slotsRouter.history] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to fetch slot sending history' });
  }
});

/**
 * DELETE /api/slots/history/:listKey
 * Deletes Slot Sending History & List Breakdown for a completed list (preserving CRM leads)
 */
slotsRouter.delete('/history/:listKey', async (req: Request, res: Response) => {
  try {
    const listKey = String(req.params.listKey || '').trim();
    const result = await fiveSlotSenderService.deleteListSendingHistory(listKey);
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (err: any) {
    console.error('[slotsRouter.delete-history] Error:', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to delete list sending history' });
  }
});

