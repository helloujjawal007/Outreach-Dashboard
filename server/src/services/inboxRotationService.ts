import nodemailer, { type Transporter } from 'nodemailer';
import { query } from '../config/db';
import { env } from '../config/env';

export const WARMUP_TIERS = [
  { stage: 1, limit: 10, minGapSec: 180, label: 'Initial Warm-up (Days 1-3 · 10/day)' },
  { stage: 2, limit: 20, minGapSec: 150, label: 'Gradual Ramp (Days 4-7 · 20/day)' },
  { stage: 3, limit: 35, minGapSec: 120, label: 'Steady Growth (Days 8-12 · 35/day)' },
  { stage: 4, limit: 50, minGapSec: 90, label: 'Scaling Outbound (Days 13-18 · 50/day)' },
  { stage: 5, limit: 80, minGapSec: 60, label: 'Mature Sender (Days 19+ · 80/day)' },
] as const;

export function getWarmupTier(stage?: number | null) {
  const idx = Math.max(0, Math.min(WARMUP_TIERS.length - 1, (Number(stage) || 1) - 1));
  return WARMUP_TIERS[idx];
}

export function getEffectiveDailyLimit(inbox: Pick<ConnectedInboxRecord, 'daily_limit' | 'warmup_enabled' | 'warmup_stage'>): number {
  const base = Number(inbox.daily_limit) || 50;
  if (inbox.warmup_enabled === false) {
    return base;
  }
  const tier = getWarmupTier(inbox.warmup_stage);
  return Math.min(base, tier.limit);
}

export interface ConnectedInboxRecord {
  id: string;
  name: string;
  email: string;
  sender_name: string;
  provider: 'google_workspace' | 'office_365' | 'smtp';
  smtp_host: string;
  smtp_port: number;
  smtp_secure: boolean;
  smtp_user: string;
  smtp_pass: string;
  daily_limit: number;
  sent_today: number;
  last_reset_date: string;
  health_score: number;
  status: 'active' | 'paused' | 'exhausted' | 'error';
  is_default: boolean;
  warmup_enabled?: boolean;
  warmup_stage?: number;
  warmup_started_at?: string | null;
  warmup_last_advanced_at?: string | null;
  warmup_cooldown_until?: string | null;
  last_error?: string | null;
  last_sent_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface InboxPoolSummary {
  totalInboxes: number;
  activeInboxes: number;
  exhaustedInboxes: number;
  pausedInboxes: number;
  totalDailyCapacity: number;
  totalSentToday: number;
  remainingCapacityToday: number;
  averageHealthScore: number;
}

export class InboxRotationService {
  private transporterCache = new Map<string, Transporter>();

  /**
   * Automatically resets daily counters if a new calendar day has started
   * and advances warm-up stages every 2 healthy sending days.
   */
  async checkDailyReset(): Promise<void> {
    try {
      await query(`
        UPDATE connected_inboxes
        SET sent_today = 0,
            last_reset_date = CURRENT_DATE,
            status = CASE WHEN status = 'exhausted' THEN 'active' ELSE status END,
            warmup_stage = CASE
              WHEN warmup_enabled = true
                AND warmup_stage < 5
                AND health_score >= 75
                AND (warmup_cooldown_until IS NULL OR warmup_cooldown_until <= NOW())
                AND COALESCE(warmup_last_advanced_at, warmup_started_at, created_at) <= NOW() - INTERVAL '2 days'
              THEN warmup_stage + 1
              ELSE warmup_stage
            END,
            warmup_last_advanced_at = CASE
              WHEN warmup_enabled = true
                AND warmup_stage < 5
                AND health_score >= 75
                AND (warmup_cooldown_until IS NULL OR warmup_cooldown_until <= NOW())
                AND COALESCE(warmup_last_advanced_at, warmup_started_at, created_at) <= NOW() - INTERVAL '2 days'
              THEN NOW()
              ELSE warmup_last_advanced_at
            END,
            updated_at = NOW()
        WHERE last_reset_date < CURRENT_DATE;
      `);
    } catch (err) {
      console.error('[InboxRotationService] Daily reset check failed:', err);
    }
  }

  /**
   * Retrieves all connected inboxes with real-time stats (excluding legacy addresses)
   */
  async getAllInboxes(): Promise<ConnectedInboxRecord[]> {
    await this.checkDailyReset();
    const res = await query<ConnectedInboxRecord>(`
      SELECT id, name, email, sender_name, provider, smtp_host, smtp_port, smtp_secure,
             smtp_user, smtp_pass, daily_limit, sent_today, last_reset_date, health_score,
             status, is_default, warmup_enabled, warmup_stage, warmup_started_at,
             warmup_last_advanced_at, warmup_cooldown_until,
             last_error, last_sent_at, created_at, updated_at
      FROM connected_inboxes
      WHERE email NOT ILIKE '%onlinedigitalsolution%' AND email NOT ILIKE '%growthflow%'
      ORDER BY is_default DESC, created_at ASC;
    `);

    // If no valid inboxes are connected, auto-provision cloudconsultancy.ad@gmail.com
    if (res.rows.length === 0) {
      const defaultEmail = (env.SMTP_USER && !env.SMTP_USER.includes('onlinedigitalsolution'))
        ? env.SMTP_USER
        : 'cloudconsultancy.ad@gmail.com';
      const cleanPass = (env.SMTP_PASS || '').replace(/\s+/g, '');
      const inserted = await query<ConnectedInboxRecord>(`
        INSERT INTO connected_inboxes (
          name, email, sender_name, provider, smtp_host, smtp_port, smtp_secure,
          smtp_user, smtp_pass, daily_limit, sent_today, health_score, status, is_default
        ) VALUES (
          $1, $2, 'Cloud Consultancy', 'smtp', $3, $4, $5, $2, $6, 50, 0, 100, 'active', true
        )
        ON CONFLICT (email) DO UPDATE SET is_default = true, status = 'active', sender_name = 'Cloud Consultancy'
        RETURNING *;
      `, [
        `Primary (${defaultEmail})`,
        defaultEmail,
        env.SMTP_HOST || 'smtppro.zoho.in',
        env.SMTP_PORT || 465,
        env.SMTP_SECURE,
        cleanPass,
      ]);
      return inserted.rows;
    }

    return res.rows;
  }

  /**
   * Retrieves pool summary metrics for headers and deliverability dashboards
   */
  async getPoolSummary(): Promise<InboxPoolSummary> {
    await this.checkDailyReset();
    const res = await query<{
      total_inboxes: string;
      active_inboxes: string;
      exhausted_inboxes: string;
      paused_inboxes: string;
      total_daily_capacity: string;
      total_sent_today: string;
      avg_health_score: string;
    }>(`
      SELECT 
        COUNT(*)::text AS total_inboxes,
        COUNT(*) FILTER (WHERE status = 'active')::text AS active_inboxes,
        COUNT(*) FILTER (WHERE status = 'exhausted')::text AS exhausted_inboxes,
        COUNT(*) FILTER (WHERE status = 'paused')::text AS paused_inboxes,
        COALESCE(SUM(
          CASE WHEN COALESCE(warmup_enabled, true) THEN
            LEAST(daily_limit, CASE COALESCE(warmup_stage, 1) WHEN 1 THEN 10 WHEN 2 THEN 20 WHEN 3 THEN 35 WHEN 4 THEN 50 ELSE 80 END)
          ELSE daily_limit END
        ), 0)::text AS total_daily_capacity,
        COALESCE(SUM(sent_today), 0)::text AS total_sent_today,
        COALESCE(AVG(health_score), 100)::text AS avg_health_score
      FROM connected_inboxes
      WHERE email NOT ILIKE '%onlinedigitalsolution%' AND email NOT ILIKE '%growthflow%';
    `);

    const row = res.rows[0];
    const totalCap = parseInt(row?.total_daily_capacity || '0', 10);
    const totalSent = parseInt(row?.total_sent_today || '0', 10);

    return {
      totalInboxes: parseInt(row?.total_inboxes || '0', 10),
      activeInboxes: parseInt(row?.active_inboxes || '0', 10),
      exhaustedInboxes: parseInt(row?.exhausted_inboxes || '0', 10),
      pausedInboxes: parseInt(row?.paused_inboxes || '0', 10),
      totalDailyCapacity: totalCap,
      totalSentToday: totalSent,
      remainingCapacityToday: Math.max(0, totalCap - totalSent),
      averageHealthScore: Math.round(parseFloat(row?.avg_health_score || '100')),
    };
  }

  /**
   * Selects the next available healthy inbox using weighted least-sent round-robin
   */
  async getNextAvailableInbox(): Promise<ConnectedInboxRecord | null> {
    await this.checkDailyReset();

    const res = await query<ConnectedInboxRecord>(`
      SELECT *
      FROM connected_inboxes
      WHERE status = 'active'
        AND email NOT ILIKE '%onlinedigitalsolution%'
        AND email NOT ILIKE '%growthflow%'
        AND (warmup_cooldown_until IS NULL OR warmup_cooldown_until <= NOW())
        AND sent_today < (
          CASE WHEN COALESCE(warmup_enabled, true) THEN
            LEAST(daily_limit, CASE COALESCE(warmup_stage, 1) WHEN 1 THEN 10 WHEN 2 THEN 20 WHEN 3 THEN 35 WHEN 4 THEN 50 ELSE 80 END)
          ELSE daily_limit END
        )
      ORDER BY 
        (sent_today::float / NULLIF(
          CASE WHEN COALESCE(warmup_enabled, true) THEN
            LEAST(daily_limit, CASE COALESCE(warmup_stage, 1) WHEN 1 THEN 10 WHEN 2 THEN 20 WHEN 3 THEN 35 WHEN 4 THEN 50 ELSE 80 END)
          ELSE daily_limit END, 0
        )) ASC,
        last_sent_at ASC NULLS FIRST
      LIMIT 1;
    `);

    if (res.rows.length === 0) {
      return null;
    }

    return res.rows[0];
  }

  /**
   * Retrieves a specific inbox by ID
   */
  async getInboxById(id: string): Promise<ConnectedInboxRecord | null> {
    const res = await query<ConnectedInboxRecord>(`SELECT * FROM connected_inboxes WHERE id = $1`, [id]);
    return res.rows[0] || null;
  }

  /**
   * Returns a cached reusable Nodemailer transporter for an inbox
   */
  getTransporter(inbox: ConnectedInboxRecord): Transporter {
    const cached = this.transporterCache.get(inbox.id);
    if (cached) return cached;

    const isGmail = inbox.provider === 'google_workspace' || 
                    inbox.smtp_host.toLowerCase().includes('gmail') || 
                    inbox.email.toLowerCase().endsWith('@gmail.com');

    const cleanPass = inbox.smtp_pass.replace(/\s+/g, '');

    const transporter = nodemailer.createTransport(
      (isGmail
        ? {
            service: 'gmail',
            auth: {
              user: inbox.smtp_user,
              pass: cleanPass,
            },
            family: 4,
            connectionTimeout: 20000,
            greetingTimeout: 15000,
            socketTimeout: 25000,
            pool: false,
          }
        : (() => {
            let host = (inbox.smtp_host || '').trim();
            const port = inbox.smtp_port || 465;
            if (!host || /^\d+$/.test(host) || host.length < 4 || host.includes('cloudconsultancy.in')) {
              host = 'smtppro.zoho.in';
            }
            return {
              host,
              port,
              secure: inbox.smtp_secure || port === 465,
              auth: {
                user: inbox.smtp_user,
                pass: cleanPass,
              },
              family: 4,
              connectionTimeout: 20000,
              greetingTimeout: 15000,
              socketTimeout: 25000,
              tls: {
                rejectUnauthorized: process.env.SMTP_ALLOW_SELF_SIGNED !== 'true',
                minVersion: 'TLSv1.2',
              },
              pool: false,
            };
          })()) as any
    );

    this.transporterCache.set(inbox.id, transporter);
    return transporter;
  }

  /**
   * Records a dispatch attempt, updates counters, and checks for daily capacity exhaustion
   */
  async recordDispatch(inboxId: string, success: boolean, errorMessage?: string): Promise<void> {
    try {
      if (success) {
        await query(`
          UPDATE connected_inboxes
          SET sent_today = sent_today + 1,
              last_sent_at = NOW(),
              status = CASE
                WHEN sent_today + 1 >= (
                  CASE WHEN COALESCE(warmup_enabled, true) THEN
                    LEAST(daily_limit, CASE COALESCE(warmup_stage, 1) WHEN 1 THEN 10 WHEN 2 THEN 20 WHEN 3 THEN 35 WHEN 4 THEN 50 ELSE 80 END)
                  ELSE daily_limit END
                ) THEN 'exhausted'
                ELSE status
              END,
              last_error = NULL,
              health_score = LEAST(100, health_score + 1),
              updated_at = NOW()
          WHERE id = $1;
        `, [inboxId]);
      } else {
        // Invalidate cached transporter on failure so stale sockets are not reused
        this.transporterCache.delete(inboxId);

        await query(`
          UPDATE connected_inboxes
          SET last_error = $2,
              health_score = GREATEST(10, health_score - 5),
              updated_at = NOW()
          WHERE id = $1;
        `, [inboxId, errorMessage || 'Delivery failed']);
      }
    } catch (err) {
      console.error('[InboxRotationService] Failed to record dispatch metrics:', err);
    }
  }

  /**
   * Tests an inbox connection before saving or during health checks
   */
  async testConnection(config: {
    smtp_host: string;
    smtp_port: number;
    smtp_secure: boolean;
    smtp_user: string;
    smtp_pass: string;
    provider?: string;
  }): Promise<{ success: boolean; message: string }> {
    const isGmail = config.provider === 'google_workspace' || 
                    config.smtp_host.toLowerCase().includes('gmail') || 
                    config.smtp_user.toLowerCase().endsWith('@gmail.com');

    const cleanPass = config.smtp_pass.replace(/\s+/g, '');

    const tempTransporter = nodemailer.createTransport(
      (isGmail
        ? {
            service: 'gmail',
            auth: {
              user: config.smtp_user,
              pass: cleanPass,
            },
            family: 4,
          }
        : (() => {
            let host = (config.smtp_host || '').trim();
            const port = config.smtp_port || 465;
            if (!host || /^\d+$/.test(host) || host.length < 4 || host.includes('cloudconsultancy.in')) {
              host = 'smtppro.zoho.in';
            }
            return {
              host,
              port,
              secure: config.smtp_secure || port === 465,
              auth: {
                user: config.smtp_user,
                pass: cleanPass,
              },
              family: 4,
              connectionTimeout: 10000,
            };
          })()) as any
    );

    try {
      await tempTransporter.verify();
      return { success: true, message: 'SMTP credentials verified successfully.' };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Unknown connection error';
      return { success: false, message: `SMTP verification failed: ${errorMsg}` };
    }
  }

  /**
   * Adds a new inbox to the rotation pool
   */
  async addInbox(data: {
    name: string;
    email: string;
    sender_name: string;
    provider: 'google_workspace' | 'office_365' | 'smtp';
    smtp_host: string;
    smtp_port: number;
    smtp_secure: boolean;
    smtp_user: string;
    smtp_pass: string;
    daily_limit?: number;
  }): Promise<{ success: boolean; inbox?: ConnectedInboxRecord; error?: string }> {
    // 1. Validate connection
    const test = await this.testConnection(data);
    if (!test.success) {
      return { success: false, error: test.message };
    }

    try {
      const cleanPass = data.smtp_pass.replace(/\s+/g, '');
      const limit = data.daily_limit && data.daily_limit > 0 ? data.daily_limit : 40;

      const res = await query<ConnectedInboxRecord>(`
        INSERT INTO connected_inboxes (
          name, email, sender_name, provider, smtp_host, smtp_port, smtp_secure,
          smtp_user, smtp_pass, daily_limit, sent_today, health_score, status, is_default
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, 100, 'active', false
        )
        RETURNING *;
      `, [
        data.name.trim(),
        data.email.trim().toLowerCase(),
        data.sender_name.trim(),
        data.provider,
        data.smtp_host.trim(),
        data.smtp_port,
        data.smtp_secure,
        data.smtp_user.trim(),
        cleanPass,
        limit,
      ]);

      return { success: true, inbox: res.rows[0] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save inbox';
      if (msg.includes('unique') || msg.includes('duplicate')) {
        return { success: false, error: `An inbox with email "${data.email}" is already connected.` };
      }
      return { success: false, error: msg };
    }
  }

  /**
   * Updates an existing inbox
   */
  async updateInbox(id: string, data: Partial<{
    name: string;
    sender_name: string;
    daily_limit: number;
    status: 'active' | 'paused';
    smtp_pass?: string;
  }>): Promise<ConnectedInboxRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];

    if (data.name !== undefined) {
      values.push(data.name.trim());
      fields.push(`name = $${values.length}`);
    }
    if (data.sender_name !== undefined) {
      values.push(data.sender_name.trim());
      fields.push(`sender_name = $${values.length}`);
    }
    if (data.daily_limit !== undefined) {
      values.push(Math.max(5, data.daily_limit));
      fields.push(`daily_limit = $${values.length}`);
    }
    if (data.status !== undefined) {
      values.push(data.status);
      fields.push(`status = $${values.length}`);
    }
    if (data.smtp_pass !== undefined && data.smtp_pass.trim()) {
      values.push(data.smtp_pass.replace(/\s+/g, ''));
      fields.push(`smtp_pass = $${values.length}`);
      this.transporterCache.delete(id); // invalidate cached connection
    }

    if (fields.length === 0) {
      return this.getInboxById(id);
    }

    fields.push(`updated_at = NOW()`);

    const sql = `
      UPDATE connected_inboxes
      SET ${fields.join(', ')}
      WHERE id = $1
      RETURNING *;
    `;

    const res = await query<ConnectedInboxRecord>(sql, values);
    return res.rows[0] || null;
  }

  /**
   * Removes an inbox from the rotation pool
   */
  async deleteInbox(id: string): Promise<boolean> {
    this.transporterCache.delete(id);
    const res = await query(`DELETE FROM connected_inboxes WHERE id = $1 RETURNING id;`, [id]);
    return res.rows.length > 0;
  }

  /**
   * Persists warmup stage (1-5) for all active inboxes or a specific inbox
   */
  async setWarmupStage(stage: number, inboxId?: string): Promise<void> {
    const clamped = Math.max(1, Math.min(5, Math.round(stage)));
    if (inboxId) {
      await query(
        `UPDATE connected_inboxes SET warmup_stage = $1, warmup_last_advanced_at = NOW(), updated_at = NOW() WHERE id = $2`,
        [clamped, inboxId]
      );
    } else {
      await query(
        `UPDATE connected_inboxes SET warmup_stage = $1, warmup_last_advanced_at = NOW(), updated_at = NOW()`,
        [clamped]
      );
    }
  }

  /**
   * Enables or disables warmup cap enforcement
   */
  async setWarmupEnabled(enabled: boolean, inboxId?: string): Promise<void> {
    if (inboxId) {
      await query(`UPDATE connected_inboxes SET warmup_enabled = $1, updated_at = NOW() WHERE id = $2`, [enabled, inboxId]);
    } else {
      await query(`UPDATE connected_inboxes SET warmup_enabled = $1, updated_at = NOW()`, [enabled]);
    }
  }

  /**
   * Called when Gmail/SMTP returns a suspicious/spam block bounce ("appears suspicious", "Message blocked", 550 5.7.1).
   * Steps down warmup stage by 1 and places a 4-hour cooldown on the inbox to protect sender reputation.
   */
  async recordSuspiciousBlockCooldown(inboxEmail: string, reason: string): Promise<void> {
    try {
      await query(
        `UPDATE connected_inboxes
         SET warmup_enabled = true,
             warmup_stage = GREATEST(1, COALESCE(warmup_stage, 1) - 1),
             warmup_cooldown_until = NOW() + INTERVAL '4 hours',
             health_score = GREATEST(10, health_score - 15),
             last_error = $2,
             updated_at = NOW()
         WHERE LOWER(email) = LOWER($1)`,
        [inboxEmail, reason.slice(0, 500)]
      );
    } catch (err) {
      console.error('[InboxRotationService] Failed to record suspicious block cooldown:', err);
    }
  }

  /**
   * Returns the recommended minimum gap (in seconds) based on the active inbox's warmup stage.
   */
  async getActiveWarmupMinGapSec(): Promise<number> {
    try {
      const res = await query<{ warmup_enabled: boolean; warmup_stage: number }>(
        `SELECT warmup_enabled, warmup_stage FROM connected_inboxes WHERE status = 'active' ORDER BY is_default DESC, created_at ASC LIMIT 1`
      );
      if (res.rows.length === 0) return 180;
      const row = res.rows[0];
      if (row.warmup_enabled === false) return 60;
      return getWarmupTier(row.warmup_stage).minGapSec;
    } catch {
      return 180;
    }
  }
}

export const inboxRotationService = new InboxRotationService();
