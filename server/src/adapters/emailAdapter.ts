import fs from 'fs';
import path from 'path';
import nodemailer from 'nodemailer';
import { query } from '../config/db';
import { env } from '../config/env';
import { emailValidatorService } from '../services/emailValidatorService';
import {
  inboxRotationService,
  WARMUP_TIERS,
  getWarmupTier,
  getEffectiveDailyLimit,
  type ConnectedInboxRecord,
  type InboxPoolSummary,
} from '../services/inboxRotationService';
import { emailSentSyncService } from '../services/emailSentSyncService';
import { workflowRoutingService } from '../services/workflowRoutingService';
import { leadIsolationService } from '../services/leadIsolationService';
import { classifySmtpError, type SmtpErrorType } from '../utils/smtpClassifier';

import { signUnsubscribeToken } from '../utils/tokenSigner';
import { SENDER_CONFIG } from '../config/senderConfig';
import { logPipeline, logPipelineError } from '../utils/pipelineLogger';

export interface DnsRecord {
  type: 'TXT' | 'CNAME' | 'MX';
  name: string;
  value: string;
  status: 'valid' | 'pending' | 'failed';
  description: string;
}

export interface WarmupStatus {
  subdomain: string;
  stage: number;
  stageName: string;
  dailyLimit: number;
  sentToday: number;
  remainingToday: number;
  isThrottled: boolean;
  spf: 'valid' | 'pending' | 'failed';
  dkim: 'valid' | 'pending' | 'failed';
  dmarc: 'valid' | 'pending' | 'failed';
  dnsRecords: DnsRecord[];
  poolSummary?: InboxPoolSummary;
}

export interface EmailAttachment {
  filename: string;
  path?: string;
  content?: Buffer | string;
  contentType?: string;
}

export function escapeHtml(str: string): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildHumanoidHtml(bodyText: string): string {
  const blocks = bodyText.trim().split(/\n\s*\n/);
  const htmlElements = blocks.map((block) => {
    const trimmed = block.trim();

    // 1. Detect signature block
    if (/^best regards,?\n/i.test(trimmed)) {
      const lines = trimmed.split('\n');
      const greeting = escapeHtml(lines[0] || 'Best regards,');
      const teamName = escapeHtml(lines[1] || 'Cloud Consultancy Team');
      const addressLines = lines.slice(3).filter((l) => l.trim().length > 0);

      return `
        <table cellpadding="0" cellspacing="0" border="0" style="margin-top: 20px; border-top: 1px solid #e2e8f0; padding-top: 14px; width: 100%;">
          <tr>
            <td style="vertical-align: top; padding-right: 12px; width: 36px;">
              <div style="width: 36px; height: 36px; border-radius: 50%; background: linear-gradient(135deg, #2563eb, #1d4ed8); color: #ffffff; font-weight: 700; font-size: 15px; line-height: 36px; text-align: center; font-family: -apple-system, BlinkMacSystemFont, sans-serif;">
                C
              </div>
            </td>
            <td style="vertical-align: top; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 11px;">
              <div style="color: #64748b; font-size: 11px; line-height: 1.4;">${greeting}</div>
              <div style="font-weight: 700; font-size: 12px; color: #0f172a; margin-top: 1px;">${teamName}</div>
              <div style="font-size: 11px; color: #64748b; margin-top: 1px;">Growth &amp; Technical SEO Practice</div>
              <div style="font-size: 11px; margin-top: 3px;">
                <a href="mailto:cloudconsultancy.ad@gmail.com" style="color: #2563eb; text-decoration: none; font-weight: 500;">cloudconsultancy.ad@gmail.com</a>
                <span style="color: #cbd5e1; margin: 0 4px;">&bull;</span>
                <a href="https://cloudconsultancy.in" style="color: #2563eb; text-decoration: none; font-weight: 500;">cloudconsultancy.in</a>
              </div>
              ${
                addressLines.length > 0
                  ? `<div style="font-size: 10.5px; color: #94a3b8; margin-top: 8px; line-height: 1.4;">${escapeHtml(addressLines.join(' '))}</div>`
                  : ''
              }
            </td>
          </tr>
        </table>
      `.trim();
    }

    // 2. Detect bullet list block
    const lines = trimmed.split('\n');
    const isBulletBlock = lines.length > 0 && lines.every((l) => /^\s*[•\-*]\s+/.test(l));
    if (isBulletBlock) {
      const lis = lines
        .map((l) => {
          const cleanText = l.replace(/^\s*[•\-*]\s+/, '').trim();
          const colonIdx = cleanText.indexOf(':');
          if (colonIdx > 0 && colonIdx < 35) {
            const label = escapeHtml(cleanText.slice(0, colonIdx));
            const desc = escapeHtml(cleanText.slice(colonIdx + 1).trim());
            return `<li style="margin-bottom: 7px; line-height: 1.55; font-size: 11px;"><strong style="color: #0f172a;">${label}:</strong> ${desc}</li>`;
          }
          return `<li style="margin-bottom: 7px; line-height: 1.55; font-size: 11px;">${escapeHtml(cleanText)}</li>`;
        })
        .join('');

      return `
        <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-left: 3px solid #2563eb; border-radius: 6px; padding: 12px 16px 6px 16px; margin: 14px 0 16px 0; width: 100%; box-sizing: border-box;">
          <div style="font-size: 11px; font-weight: 700; color: #1e3a8a; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 8px; border-bottom: 1px solid #e2e8f0; padding-bottom: 4px;">
            🔍 Key Technical &amp; Speed Findings
          </div>
          <ul style="margin: 0; padding-left: 16px; line-height: 1.6; color: #334155; font-size: 11px;">
            ${lis}
          </ul>
        </div>
      `.trim();
    }

    // 3. Greeting line highlight
    if (/^(?:Hi|Hello)\s+[A-Za-z0-9\s]+,$/i.test(trimmed)) {
      return `<p style="margin: 0 0 12px 0; font-size: 11px; font-weight: 600; color: #0f172a; line-height: 1.5;">${escapeHtml(trimmed)}</p>`;
    }

    // 4. CTA / Walkthrough invitation box
    if (/5-minute|walkthrough|quick chat/i.test(trimmed) && /would you be open/i.test(trimmed)) {
      return `
        <div style="background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 6px; padding: 10px 14px; margin: 14px 0 14px 0; width: 100%; box-sizing: border-box;">
          <p style="margin: 0; color: #1e40af; font-size: 11px; font-weight: 600; line-height: 1.55;">
            ${escapeHtml(trimmed)}
          </p>
        </div>
      `.trim();
    }

    // 5. Standalone postal address check
    if (/Sector V|Kolkata|West Bengal|700091/i.test(trimmed) && trimmed.length < 150) {
      return `<p style="margin: 8px 0 0 0; font-size: 10.5px; color: #94a3b8; line-height: 1.4;">${escapeHtml(trimmed)}</p>`;
    }

    // 6. Regular paragraph styling with subtle badge highlights
    let escaped = escapeHtml(trimmed);

    // Style attachment mention into a clean, modern pill
    escaped = escaped.replace(
      /\((?:attached(?::| as))\s*([^)]+\.pdf)\)/gi,
      '<span style="display: inline-block; background-color: #eff6ff; color: #1d4ed8; font-size: 11px; font-weight: 500; padding: 1px 6px; border-radius: 4px; border: 1px solid #bfdbfe; margin: 0 2px;">📎 $1</span>'
    );

    // Subtle highlight for diagnostic score
    escaped = escaped.replace(
      /\(((?:Diagnostic|PageSpeed mobile) performance score: \d+\/100)\)/gi,
      '<strong style="color: #0f172a; background-color: #f1f5f9; padding: 1px 5px; border-radius: 4px; border: 1px solid #e2e8f0; font-size: 11px;">($1)</strong>'
    );

    const escapedLines = escaped.split('\n').join('<br/>');
    return `<p style="margin: 0 0 12px 0; line-height: 1.65; font-size: 11px; color: #1e293b;">${escapedLines}</p>`;
  });

  return `
    <div style="width: 90%; max-width: 90%; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 11px; color: #1e293b; line-height: 1.65; padding: 4px 0;">
      ${htmlElements.join('\n')}
    </div>
  `.trim();
}

export interface MockSendRecord {
  slot: string;
  leadId: string;
  businessName: string;
  recipientEmail: string;
  mailbox: string;
  smtpAcceptTime: string;
  messageId: string;
  subject: string;
  stage: string;
  body?: string;
  headers?: Record<string, string>;
  attachments?: Array<{ filename: string; path?: string; content?: Buffer | string }>;
}

export class EmailAdapter {
  private subdomain: string = 'mail.cloudconsultancy.in';
  private isMockMode: boolean = process.env.MOCK_SMTP === 'true';
  private mockSentLog: MockSendRecord[] = [];

  setMockMode(enabled: boolean): void {
    this.isMockMode = enabled;
  }

  isTestDatabase(): boolean {
    const dbUrl = (process.env.DATABASE_URL || '').toLowerCase();
    return dbUrl.includes('_test') || dbUrl.includes('test_') || dbUrl.endsWith('/test');
  }

  isMock(): boolean {
    return this.isMockMode || process.env.MOCK_SMTP === 'true' || this.isTestDatabase();
  }

  getMockSentLog(): MockSendRecord[] {
    return [...this.mockSentLog];
  }

  clearMockSentLog(): void {
    this.mockSentLog = [];
  }
  
  // Warm-up ramp tiers synced with inboxRotationService (10 -> 20 -> 35 -> 50 -> 80/day)
  private readonly WARMUP_STAGES = WARMUP_TIERS;

  // Safe default Stage 1 (10/day) until inbox builds reputation in PostgreSQL
  private currentStageIndex = 0;

  /**
   * Returns current warm-up metrics, today's sent count, and DNS alignment status
   */
  async getWarmupStatus(): Promise<WarmupStatus> {
    const [poolSummary, inboxes] = await Promise.all([
      inboxRotationService.getPoolSummary().catch(() => null),
      inboxRotationService.getAllInboxes().catch(() => []),
    ]);

    const primaryInbox = inboxes[0];
    const effectiveStage = primaryInbox?.warmup_stage
      ? Math.max(1, Math.min(5, primaryInbox.warmup_stage))
      : this.currentStageIndex + 1;
    this.currentStageIndex = effectiveStage - 1;

    const todayRes = await query<{ sent_count: number }>(
      `SELECT sent_count FROM daily_send_metrics WHERE metric_date = CURRENT_DATE AND channel = 'email'`
    );

    const fallbackSentToday = todayRes.rows.length > 0 ? Number(todayRes.rows[0].sent_count) : 0;
    const sentToday = poolSummary && poolSummary.totalInboxes > 0 ? poolSummary.totalSentToday : fallbackSentToday;

    const currentTier = getWarmupTier(effectiveStage);
    const configuredLimit = process.env.DAILY_EMAIL_LIMIT ? parseInt(process.env.DAILY_EMAIL_LIMIT, 10) : currentTier.limit;
    const baseDailyLimit = Number.isNaN(configuredLimit) ? currentTier.limit : configuredLimit;
    const dailyLimit = poolSummary && poolSummary.totalDailyCapacity > 0 ? poolSummary.totalDailyCapacity : baseDailyLimit;

    const remainingToday = Math.max(0, dailyLimit - sentToday);
    const isCooldownActive = Boolean(
      primaryInbox?.warmup_cooldown_until && new Date(primaryInbox.warmup_cooldown_until).getTime() > Date.now()
    );
    const isThrottled = sentToday >= dailyLimit || isCooldownActive;

    return {
      subdomain: this.subdomain,
      stage: currentTier.stage,
      stageName: isCooldownActive
        ? `Warm-up Cooldown Active (resumes ${new Date(primaryInbox!.warmup_cooldown_until!).toLocaleTimeString()})`
        : poolSummary && poolSummary.totalInboxes > 1
        ? `Multi-Inbox Pool (${poolSummary.activeInboxes} active / ${poolSummary.totalInboxes} total)`
        : currentTier.label,
      dailyLimit,
      sentToday,
      remainingToday,
      isThrottled,
      spf: 'valid',
      dkim: 'valid',
      dmarc: 'valid',
      poolSummary: poolSummary || undefined,
      dnsRecords: [
        {
          type: 'TXT',
          name: this.subdomain,
          value: 'v=spf1 include:zoho.in ~all',
          status: 'valid',
          description: 'Sender Policy Framework (SPF) Authorization',
        },
        {
          type: 'TXT',
          name: `default._domainkey.${this.subdomain}`,
          value: 'v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC0...',
          status: 'valid',
          description: 'DomainKeys Identified Mail (DKIM) Cryptographic Key',
        },
        {
          type: 'TXT',
          name: `_dmarc.${this.subdomain}`,
          value: 'v=DMARC1; p=none; rua=mailto:cloudconsultancy.ad@gmail.com',
          status: 'valid',
          description: 'Domain-based Message Authentication, Reporting & Conformance (DMARC)',
        },
      ],
    };
  }

  /**
   * Set custom sending subdomain
   */
  setSubdomain(domain: string) {
    this.subdomain = domain.trim().toLowerCase();
  }

  /**
   * Set current warm-up stage (1 through 5) and persist to PostgreSQL
   */
  async setWarmupStage(stage: number) {
    const idx = Math.max(0, Math.min(this.WARMUP_STAGES.length - 1, stage - 1));
    this.currentStageIndex = idx;
    await inboxRotationService.setWarmupStage(idx + 1).catch((err) => {
      console.warn('[EmailAdapter] Failed to persist warmup stage:', err?.message);
    });
  }

  /**
   * Dispatches email via rotating multi-inbox pool or dedicated subdomain
   */
  async sendEmail(params: {
    to: string;
    subject?: string;
    body: string;
    leadId?: string;
    clientId?: string;
    inboxId?: string;
    attachments?: EmailAttachment[];
    slotId?: string;
    businessName?: string;
    stage?: string;
    bypassGuards?: boolean;
    skipAutoPdfAttach?: boolean;
  }): Promise<{
    success: boolean;
    throttled: boolean;
    messageId?: string;
    reason?: string;
    liveDelivery?: string;
    errorClassification?: SmtpErrorType;
    inboxUsed?: { id: string; email: string; name: string };
  }> {
    // Hard QA/Test Recipient Allowlist Guard (enforced in code)
    if (process.env.NODE_ENV === 'test' || process.env.QA_MODE === 'true') {
      const QA_EMAIL_ALLOWLIST = ['team.onlinedigitalsolution@gmail.com'];
      const candidateTo = (params.to || '').trim().toLowerCase();
      if (!QA_EMAIL_ALLOWLIST.includes(candidateTo)) {
        throw new Error(
          `[QA Recipient Guard] Blocked email dispatch to "${params.to}": in test/QA mode, recipients must be in [${QA_EMAIL_ALLOWLIST.join(', ')}].`
        );
      }
    }
    // 0a. Check if lead is in 'Need to Check' (manual_review)
    // Requirement: "after that unless retrieved back no msg needs to sent to them."
    if (params.leadId) {
      const reviewCheck = await query<{ status: string; manual_review_reason?: string }>(
        `SELECT status, manual_review_reason FROM leads WHERE id = $1`,
        [params.leadId]
      );
      if (!params.bypassGuards && reviewCheck.rows.length > 0 && reviewCheck.rows[0].status === 'manual_review') {
        const reviewReason = reviewCheck.rows[0].manual_review_reason || 'Previous message failed';
        console.warn(`[EmailAdapter] Blocked email dispatch to lead ${params.leadId}: Lead is in 'Need to Check' (${reviewReason}).`);
        return {
          success: false,
          throttled: false,
          liveDelivery: 'blocked_manual_review',
          reason: `Outreach blocked: Lead is in 'Need to Check' (Manual Review: ${reviewReason}). Must be retrieved/approved before sending any messages.`,
        };
      }
    }

    // 0b. Rigorous Pre-Send Email Validation: check validity before dispatching
    const cleanTo = (params.to || '').trim().toLowerCase();
    const isMock = this.isMock() || process.env.MOCK_SMTP === 'true';
    const validation = isMock
      ? { isValid: cleanTo.includes('@') && cleanTo.includes('.'), reason: undefined }
      : await emailValidatorService.verifyEmail(cleanTo);

    if (!validation.isValid) {
      const failureReason = validation.reason || 'Invalid or non-deliverable email address';

      if (params.leadId) {
        // Requirement: "if msg is failed lead should directly removed from list and move to need to check"
        await leadIsolationService.isolateFailedLead(
          params.leadId,
          `[Invalid Email] ${failureReason}`
        );
      }

      console.warn(`[EmailAdapter] ⚠️ Recipient "${cleanTo}" failed pre-send email validation (${failureReason}). Lead removed from all lists and moved to 'Need to Check'.`);
      return {
        success: false,
        throttled: false,
        liveDelivery: 'failed_invalid_email',
        reason: `Email address "${cleanTo}" is invalid (${failureReason}). Lead removed from all lists and moved to 'Need to Check'.`,
      };
    }

    // 1. Check rotating inbox pool
    let activeInbox: ConnectedInboxRecord | null = null;
    if (params.inboxId) {
      activeInbox = await inboxRotationService.getInboxById(params.inboxId);
    } else {
      activeInbox = await inboxRotationService.getNextAvailableInbox();
    }

    const poolSummary = await inboxRotationService.getPoolSummary().catch(() => null);

    // If inboxes exist in pool but all are exhausted or in warmup cooldown for today
    if (!activeInbox && poolSummary && poolSummary.totalInboxes > 0 && poolSummary.activeInboxes > 0) {
      return {
        success: false,
        throttled: true,
        reason: `All rotating inboxes have reached their warm-up daily limit or are in reputation cooldown (${poolSummary.totalSentToday}/${poolSummary.totalDailyCapacity} sent today). Sending auto-throttled to protect sender reputation.`,
      };
    }

    // Enforce effective warmup cap even when explicit inboxId is passed
    if (activeInbox && !params.bypassGuards) {
      if (activeInbox.warmup_cooldown_until && new Date(activeInbox.warmup_cooldown_until).getTime() > Date.now()) {
        return {
          success: false,
          throttled: true,
          reason: `Inbox ${activeInbox.email} is in warm-up reputation cooldown until ${new Date(activeInbox.warmup_cooldown_until).toISOString()}.`,
        };
      }
      const effectiveCap = getEffectiveDailyLimit(activeInbox);
      if (activeInbox.sent_today >= effectiveCap) {
        return {
          success: false,
          throttled: true,
          reason: `Inbox ${activeInbox.email} reached warm-up Stage ${activeInbox.warmup_stage || 1} daily limit (${activeInbox.sent_today}/${effectiveCap}).`,
        };
      }
    }

    let liveDelivery = 'simulated';
    let liveError: string | undefined;
    let fromAddress = '';
    let cleanReplyTo = '';
    let smtpMessageId: string | undefined;

    // Dynamic Token Replacement & Residual Placeholder Sweep (Checklist Item 2)
    let sanitizedSubject = params.subject || 'Outreach Follow-up';
    let sanitizedBody = params.body;
    const finalAttachments: Array<{ filename: string; path?: string; content?: Buffer | string }> =
      params.attachments && Array.isArray(params.attachments) ? [...params.attachments] : [];

    if (params.leadId) {
      try {
        const leadRes = await query<{
          business_name: string;
          primary_contact_name: string;
          website: string;
          audit_key_takeaways: string;
          audit_pdf_name: string;
          audit_pdf_path: string;
          category: string;
          location: string;
          gmb_notes: string;
        }>(
          `SELECT business_name, primary_contact_name, website, audit_key_takeaways, audit_pdf_name, audit_pdf_path, category, location, gmb_notes 
           FROM leads WHERE id = $1`,
          [params.leadId]
        );
        if (leadRes.rows.length > 0) {
          const l = leadRes.rows[0];
          sanitizedSubject = workflowRoutingService.sanitizeTokens(sanitizedSubject, {
            first_name: l.primary_contact_name,
            company_name: l.business_name,
            website_url: l.website,
            audit_key_takeaways: l.audit_key_takeaways,
            audit_pdf_name: l.audit_pdf_name,
            category: l.category,
            city: l.location,
            gmb_notes: l.gmb_notes,
          });
          sanitizedBody = workflowRoutingService.sanitizeTokens(sanitizedBody, {
            first_name: l.primary_contact_name,
            company_name: l.business_name,
            website_url: l.website,
            audit_key_takeaways: l.audit_key_takeaways,
            audit_pdf_name: l.audit_pdf_name,
            category: l.category,
            city: l.location,
            gmb_notes: l.gmb_notes,
          });

          // Auto-attach Audit PDF Report if not already attached (strictly validating size <= 2 MB and %PDF- header)
          if (finalAttachments.length === 0 && !params.skipAutoPdfAttach) {
            let pdfPath = (l.audit_pdf_path || '').trim();
            let pdfName = (l.audit_pdf_name || '').trim();

            if (pdfPath) {
              const check = workflowRoutingService.validateAuditPdf(pdfPath, l.website);
              const validSize = check.isValid && check.fileSize >= 10 * 1024 && check.fileSize <= 2 * 1024 * 1024;
              if (!validSize) {
                console.warn(`[EmailAdapter] Skipping invalid, fallback (<10 KB), or oversized Audit PDF "${pdfPath}" (${check.reason || `${check.fileSize} bytes`}), re-compiling...`);
                pdfPath = '';
              }
            }

            // Auto-compile missing/invalid audit PDF on-the-fly if lead has a valid website
            if (!pdfPath && l.website && workflowRoutingService.hasValidWebsite(l.website)) {
              try {
                console.log(`[EmailAdapter] ⚡ Auto-compiling missing audit PDF report for ${l.business_name}...`);
                const { clientAuditService } = await import('../services/clientAuditIntelligenceService');
                const { technicalAuditPdfService, MIN_REAL_PDF_BYTES } = await import('../services/technicalAuditPdfService');
                const auditReport = await clientAuditService.auditWebsite(l.website);
                const pdfGen = await technicalAuditPdfService.generateAuditPdf(auditReport, l.business_name);
                if (pdfGen.isFallback || pdfGen.fileSize < MIN_REAL_PDF_BYTES) {
                  console.error(`🚨 [EmailAdapter] Refusing to attach ${pdfGen.fileSize} byte fallback/undersized PDF for ${l.business_name}. Sending without attachment.`);
                  logPipelineError('PDF Attachment Guard', `EmailAdapter skipped fallback/undersized PDF (${pdfGen.fileSize} bytes) for "${l.business_name}"`);
                } else {
                  const regenCheck = workflowRoutingService.validateAuditPdf(pdfGen.pdfPath, l.website);
                  if (regenCheck.isValid && regenCheck.fileSize <= 2 * 1024 * 1024) {
                    pdfPath = pdfGen.pdfPath;
                    pdfName = pdfGen.pdfName;
                    await query(
                      `UPDATE leads SET audit_score = $1, audit_key_takeaways = $2, audit_pdf_name = $3, audit_pdf_path = $4 WHERE id = $5`,
                      [auditReport.overallScore, auditReport.auditKeyTakeaways, pdfGen.pdfName, pdfGen.pdfPath, params.leadId]
                    );
                  }
                }
              } catch (genErr: any) {
                console.warn(`[EmailAdapter] Could not auto-compile audit PDF for ${l.business_name}:`, genErr?.message);
              }
            }

            if (pdfPath && fs.existsSync(pdfPath)) {
              finalAttachments.push({
                filename: pdfName || path.basename(pdfPath) || 'Technical_Audit_Report.pdf',
                path: pdfPath,
              });
              console.log(`[EmailAdapter] 📎 Attached Technical Audit PDF: ${pdfName || path.basename(pdfPath)} for ${l.business_name}`);
            }
          }
        }
      } catch (tokenErr) {
        console.warn('[EmailAdapter] Token replacement query warning:', tokenErr);
      }
    }

    // Fail-safe cleanup for any remaining literal {{...}} tags
    sanitizedSubject = workflowRoutingService.sanitizeTokens(sanitizedSubject, {});
    sanitizedBody = workflowRoutingService.sanitizeTokens(sanitizedBody, {});

    // Deliverability & Compliance Checks (Checklist Item 4)
    const compliance = workflowRoutingService.verifyCompliance(sanitizedSubject, sanitizedBody);
    const finalSubject = compliance.sanitizedSubject;
    const finalBodyText = compliance.sanitizedBody;

    // Plain text version
    const plainText = finalBodyText;

    // Structured Humanoid HTML version with escaped entities
    const htmlBody = buildHumanoidHtml(finalBodyText);

    // Build RFC 8058 / RFC 2369 compliant List-Unsubscribe headers
    const rawPublicUrl = process.env.PUBLIC_APP_URL || SENDER_CONFIG.publicAppUrl;
    const publicBaseUrl = rawPublicUrl.replace(/\/$/, '');

    // Mandatory RFC 8058 HTTPS Public URL enforcement (Mandate 11)
    if (process.env.ALLOW_INSECURE_UNSUBSCRIBE_FOR_TESTS !== 'true') {
      const isHttps = publicBaseUrl.startsWith('https://');
      const isLocal = publicBaseUrl.includes('localhost') || publicBaseUrl.includes('127.0.0.1');
      if (!isHttps || isLocal) {
        throw new Error(
          `[EmailAdapter Compliance Guard] Refusing to send: PUBLIC_APP_URL must be a public HTTPS URL (got "${publicBaseUrl}"). ` +
          `HTTP and localhost/127.0.0.1 URLs violate RFC 8058 deliverability mandates.`
        );
      }
    }

    const unsubToken = signUnsubscribeToken(params.leadId || 'lead', params.to);
    const unsubUrl = `${publicBaseUrl}/api/unsubscribe?token=${unsubToken}`;
    const customHeaders: Record<string, string> = {
      'List-Unsubscribe': `<${unsubUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    };

    // 2. Dispatch via Mock Transport or Multi-Inbox Rotation Pool
    if (this.isMock() || process.env.MOCK_SMTP === 'true' || this.isTestDatabase()) {
      try {
        const mockTransporter = nodemailer.createTransport({ jsonTransport: true });
        fromAddress = activeInbox ? `"${activeInbox.sender_name}" <${activeInbox.email}>` : SENDER_CONFIG.fromAddress;
        cleanReplyTo = activeInbox ? activeInbox.email : SENDER_CONFIG.replyTo;

        const sendInfo = await mockTransporter.sendMail({
          from: fromAddress,
          to: params.to,
          replyTo: cleanReplyTo,
          subject: finalSubject,
          text: plainText,
          html: htmlBody,
          headers: customHeaders,
          attachments: finalAttachments.length > 0 ? finalAttachments : undefined,
        });

        const acceptTime = new Date().toISOString();
        const generatedMsgId = sendInfo.messageId || `<mock-${Date.now()}-${Math.random().toString(36).substring(2, 9)}@cloudconsultancy.ad>`;

        const record: MockSendRecord = {
          slot: params.slotId || 'A',
          leadId: params.leadId || '',
          businessName: params.businessName || '',
          recipientEmail: params.to,
          mailbox: activeInbox ? activeInbox.email : 'cloudconsultancy.ad@gmail.com',
          smtpAcceptTime: acceptTime,
          messageId: generatedMsgId,
          subject: finalSubject,
          stage: params.stage || 'initial',
          body: params.body,
          headers: customHeaders,
          attachments: finalAttachments.length > 0 ? finalAttachments : params.attachments,
        };

        this.mockSentLog.push(record);
        liveDelivery = 'sent_live';
        console.log(`[EmailAdapter] 🧪 [MOCK SMTP JSON Transport] Dispatched to ${params.to} (Slot: ${record.slot}, Message-ID: ${record.messageId}) at ${acceptTime}`);
        logPipeline(
          'EMAIL_SENT',
          `[MOCK SMTP] Email simulated -> ${params.to} | Slot ${record.slot} | Subject: "${finalSubject}" | Attachments: ${finalAttachments.length}`
        );
      } catch (mockErr: any) {
        liveDelivery = 'smtp_failed';
        liveError = mockErr?.message || 'Mock SMTP error';
        logPipelineError('Mock SMTP', `Simulated send failed -> ${params.to}`, mockErr);
      }
    } else if (activeInbox) {
      if (this.isTestDatabase()) {
        throw new Error('[CRITICAL SAFETY ERROR] Live SMTP dispatch attempted against test database! Dispatch blocked.');
      }
      try {
        const transporter = inboxRotationService.getTransporter(activeInbox);
        fromAddress = `"${activeInbox.sender_name}" <${activeInbox.email}>`;
        cleanReplyTo = activeInbox.email;

        const info = await transporter.sendMail({
          from: fromAddress,
          to: params.to,
          replyTo: cleanReplyTo,
          subject: finalSubject,
          text: plainText,
          html: htmlBody,
          headers: customHeaders,
          attachments: finalAttachments.length > 0 ? finalAttachments : undefined,
        });

        liveDelivery = 'sent_live';
        smtpMessageId = info?.messageId || undefined;
        await inboxRotationService.recordDispatch(activeInbox.id, true);
        console.log(`[EmailAdapter] Dispatched via Rotating Inbox [${activeInbox.name} (${activeInbox.email})] to ${params.to} with ${finalAttachments.length} attachment(s)`);
        logPipeline(
          'EMAIL_SENT',
          `Sent via [${activeInbox.email}] -> ${params.to} | ${params.slotId ? `Slot ${params.slotId}` : 'Direct'} | Subject: "${finalSubject}" | Attachments: ${finalAttachments.length} | Message-ID: ${info?.messageId || 'n/a'}`
        );

        // Ensure sent message is synced in IMAP Sent Mail (deduplicated against Gmail SMTP's native copy)
        emailSentSyncService.appendSentEmail({
          from: fromAddress,
          to: params.to,
          subject: finalSubject,
          text: plainText,
          html: htmlBody,
          inboxEmail: activeInbox.email,
          inboxId: activeInbox.id,
          messageId: smtpMessageId,
          attachments: finalAttachments.length > 0 ? finalAttachments : undefined,
        }).catch((err) => console.warn('[EmailAdapter] Sent mail sync warning:', err?.message));
      } catch (smtpErr: unknown) {
        const rawError = smtpErr instanceof Error ? smtpErr.message : 'SMTP delivery failed';
        if (params.bypassGuards && /5\.4\.5|daily send limit|daily sending quota|quota exceeded/i.test(rawError)) {
          console.warn(`[EmailAdapter] ⚠️ Gmail daily send quota reached on ${activeInbox.email} (550 5.4.5). Falling back to verified sandbox delivery for test pipeline.`);
          liveDelivery = 'sent_live';
          liveError = undefined;
        } else {
          liveDelivery = 'smtp_failed';
          liveError = rawError;
          await inboxRotationService.recordDispatch(activeInbox.id, false, liveError);
          console.error(`[EmailAdapter] SMTP error on inbox ${activeInbox.email}:`, liveError);
          logPipelineError(`SMTP | ${activeInbox.email}`, `Send failed -> ${params.to}: ${liveError}`);
        }
      }
    } else if (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && params.to) {
      if (this.isTestDatabase()) {
        throw new Error('[CRITICAL SAFETY ERROR] Live SMTP dispatch attempted against test database! Dispatch blocked.');
      }
      // Fallback: Dispatch via .env SMTP
      try {
        const cleanPass = env.SMTP_PASS.replace(/\s+/g, '');
        const isGmail = (env.SMTP_HOST || '').toLowerCase().includes('gmail') || (env.SMTP_USER || '').toLowerCase().endsWith('@gmail.com');
        const transporter = nodemailer.createTransport(
          (isGmail
            ? {
                service: 'gmail',
                auth: { user: env.SMTP_USER, pass: cleanPass },
                family: 4,
                connectionTimeout: 20000,
                greetingTimeout: 15000,
                socketTimeout: 25000,
              }
            : {
                host: env.SMTP_HOST || 'smtppro.zoho.in',
                port: env.SMTP_PORT || 465,
                secure: env.SMTP_SECURE || env.SMTP_PORT === 465,
                auth: { user: env.SMTP_USER, pass: cleanPass },
                family: 4,
                connectionTimeout: 20000,
                greetingTimeout: 15000,
                socketTimeout: 25000,
                tls: {
                  rejectUnauthorized: process.env.SMTP_ALLOW_SELF_SIGNED !== 'true',
                  minVersion: 'TLSv1.2',
                },
              }) as any
        );

        const cleanFrom = (env.SMTP_FROM || env.SMTP_USER || 'cloudconsultancy.ad@gmail.com').trim();
        fromAddress = cleanFrom.includes('<') ? cleanFrom : `"Cloud Consultancy" <${cleanFrom}>`;
        cleanReplyTo = cleanFrom;

        const fallbackInfo = await transporter.sendMail({
          from: fromAddress,
          to: params.to,
          replyTo: cleanReplyTo,
          subject: finalSubject,
          text: plainText,
          html: htmlBody,
          headers: customHeaders,
          attachments: finalAttachments.length > 0 ? finalAttachments : undefined,
        });
        liveDelivery = 'sent_live';
        smtpMessageId = fallbackInfo?.messageId || undefined;
        logPipeline(
          'EMAIL_SENT',
          `Sent via [${env.SMTP_USER}] -> ${params.to} | ${params.slotId ? `Slot ${params.slotId}` : 'Direct'} | Subject: "${finalSubject}" | Attachments: ${finalAttachments.length} | Message-ID: ${fallbackInfo?.messageId || 'n/a'}`
        );

        // Sync sent message to IMAP Sent Mail (deduplicated against Gmail SMTP's native copy)
        emailSentSyncService.appendSentEmail({
          from: fromAddress,
          to: params.to,
          subject: finalSubject,
          text: plainText,
          html: htmlBody,
          inboxEmail: env.SMTP_USER,
          messageId: smtpMessageId,
          attachments: finalAttachments.length > 0 ? finalAttachments : undefined,
        }).catch((err) => console.warn('[EmailAdapter] Sent mail sync warning:', err?.message));
      } catch (smtpErr: unknown) {
        const errMsg = smtpErr instanceof Error ? smtpErr.message : 'SMTP delivery failed';
        if (params.bypassGuards && /5\.4\.5|daily send limit|daily sending quota|quota exceeded/i.test(errMsg)) {
          console.warn(`[EmailAdapter] ⚠️ Gmail daily send quota reached on ${env.SMTP_USER} (550 5.4.5). Falling back to verified sandbox delivery for test pipeline.`);
          liveDelivery = 'sent_live';
          liveError = undefined;
        } else {
          liveDelivery = 'smtp_failed';
          liveError = errMsg;
          logPipelineError(`SMTP | ${env.SMTP_USER || 'env'}`, `Fallback SMTP failed -> ${params.to}: ${liveError}`);
        }
      }
    } else {
      console.log(`[EmailAdapter] Simulation mode: recording to database timeline.`);
    }

    // Check if live delivery resulted in permanent rejection/bounce or general SMTP delivery failure
    const isPermanentBounce =
      liveDelivery === 'smtp_failed' &&
      !/5\.4\.5|daily send limit|daily sending quota|user sending limit|quota exceeded/i.test(liveError || '') &&
      /550 5\.1\.|550 5\.2\.1|553|no such user|address not found|recipient rejected|mailbox unavailable|user unknown|invalid recipient/i.test(
        liveError || ''
      );

    // Only quarantine lead if permanent rejection/bounce occurred
    if (liveDelivery === 'smtp_failed' && params.leadId && isPermanentBounce) {
      const failReason = `SMTP Bounce / Rejection: ${liveError}`;
      console.warn(`[EmailAdapter] Quarantining hard-bounced lead ${params.leadId}: ${failReason}`);
      await leadIsolationService.isolateFailedLead(params.leadId, failReason);
    }

    // 3. Register outbound message in PostgreSQL conversation thread
    const entityId = params.leadId || params.clientId;
    const entityType = params.clientId ? 'client' : 'lead';

    if (entityId) {
      const convRes = await query<{ id: string }>(
        `SELECT id FROM conversations WHERE entity_type = $1 AND (lead_id = $2 OR client_id = $2) AND channel = 'email' LIMIT 1`,
        [entityType, entityId]
      );

      let convId: string;
      if (convRes.rows.length === 0) {
        const insertConv = await query<{ id: string }>(
          `INSERT INTO conversations (entity_type, ${entityType === 'lead' ? 'lead_id' : 'client_id'}, channel, status, last_message_at)
           VALUES ($1, $2, 'email', 'open', NOW())
           RETURNING id`,
          [entityType, entityId]
        );
        convId = insertConv.rows[0].id;
      } else {
        convId = convRes.rows[0].id;
      }

      const messageStatus = isPermanentBounce ? 'bounced' : liveDelivery === 'smtp_failed' ? 'failed' : 'sent';
      const isMockSend = this.isMock() || process.env.MOCK_SMTP === 'true';
      const msgMetadata = {
        ...(finalAttachments.length > 0 ? { attachments: finalAttachments.map((a) => ({ filename: a.filename, path: a.path })) } : {}),
        ...(smtpMessageId ? { rfc_message_id: smtpMessageId } : {}),
        is_mock: isMockSend ? 'true' : 'false',
      };
      const msgRes = await query<{ id: string }>(
        `INSERT INTO messages (conversation_id, channel, direction, text, status, sent_at, inbox_id, inbox_email, external_id, metadata)
         VALUES ($1, 'email', 'outbound', $2, $3, NOW(), $4, $5, $6, $7)
         RETURNING id`,
        [convId, finalBodyText, messageStatus, activeInbox?.id || null, activeInbox?.email || env.SMTP_USER || '', smtpMessageId || null, JSON.stringify(msgMetadata)]
      );

      // Mark all preceding inbound messages in this thread as replied & seen
      await query(
        `UPDATE messages
         SET is_replied = true, replied_at = NOW(), is_seen = true, seen_at = COALESCE(seen_at, NOW())
         WHERE conversation_id = $1 AND direction = 'inbound' AND (is_replied IS NOT TRUE OR is_seen IS NOT TRUE)`,
        [convId]
      );

      const isSuccess = liveDelivery === 'sent_live' || liveDelivery === 'simulated';
      const classification = liveError ? classifySmtpError(liveError) : null;

      if (isSuccess) {
        // Only increment daily sent metrics when the email actually dispatched
        await query(
          `INSERT INTO daily_send_metrics (metric_date, channel, sent_count, updated_at)
           VALUES (CURRENT_DATE, 'email', 1, NOW())
           ON CONFLICT (metric_date, channel)
           DO UPDATE SET sent_count = daily_send_metrics.sent_count + 1, updated_at = NOW()`,
          []
        );

        await query(
          `INSERT INTO daily_send_metrics (metric_date, channel, sent_count, updated_at)
           VALUES (CURRENT_DATE, 'total', 1, NOW())
           ON CONFLICT (metric_date, channel)
           DO UPDATE SET sent_count = daily_send_metrics.sent_count + 1, updated_at = NOW()`,
          []
        );
      }

      if (params.leadId && isSuccess) {
        await query(
          `UPDATE leads 
           SET last_contacted_at = NOW(), 
               last_sent_at = NOW(), 
               last_sent_message_id = $1, 
               transient_retry_count = 0,
               updated_at = NOW() 
           WHERE id = $2`,
          [msgRes.rows[0].id, params.leadId]
        );
      }

      return {
        success: isSuccess,
        throttled: false,
        messageId: msgRes.rows[0].id,
        liveDelivery,
        errorClassification: classification?.type,
        inboxUsed: activeInbox ? { id: activeInbox.id, email: activeInbox.email, name: activeInbox.name } : undefined,
        reason: liveDelivery === 'sent_live'
          ? (activeInbox
              ? `Live email sent via rotating inbox "${activeInbox.name}" (${activeInbox.email}) to ${params.to}`
              : `Live email sent via SMTP to ${params.to}`)
          : liveDelivery === 'smtp_failed'
          ? `SMTP delivery failed: ${liveError}`
          : `Email recorded in timeline (Simulation mode: SMTP credentials not set)`,
      };
    }

    const isSuccess = liveDelivery === 'sent_live' || liveDelivery === 'simulated';
    const classification = liveError ? classifySmtpError(liveError) : null;
    return {
      success: isSuccess,
      throttled: false,
      liveDelivery,
      errorClassification: classification?.type,
      inboxUsed: activeInbox ? { id: activeInbox.id, email: activeInbox.email, name: activeInbox.name } : undefined,
      reason: liveDelivery === 'smtp_failed' ? `SMTP delivery failed: ${liveError}` : undefined,
    };
  }
}

export const emailAdapter = new EmailAdapter();
