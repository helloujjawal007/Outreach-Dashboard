import { ImapFlow, type FetchMessageObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import { query } from '../config/db';
import { env } from '../config/env';
import { suppressionService } from './suppressionService';
import { sequenceEnrollmentService } from './sequenceEnrollmentService';
import { logPipeline, logPipelineError } from '../utils/pipelineLogger';

export interface InboundEmailResult {
  syncedCount: number;
  syncedSentCount?: number;
  newReplies: Array<{
    senderEmail: string;
    businessName: string;
    text: string;
    subject: string;
    entityType: 'lead' | 'client';
    entityId: string;
  }>;
  bouncesRecorded: number;
  message: string;
}

export class EmailInboundService {
  private isSyncing = false;
  private pollIntervalTimer: NodeJS.Timeout | null = null;

  private readonly STOP_KEYWORDS = [
    'unsubscribe',
    'stop',
    'remove',
    'opt out',
    'opt-out',
    'cancel',
    'quit',
    'dont message',
    "don't message",
    'do not contact',
    'leave me alone',
    'not interested',
    'wrong person',
    'take me off',
  ];

  /**
   * Cleans quoted text from reply body to extract only the recipient's new message
   */
  private extractCleanReply(text: string): string {
    if (!text) return '';
    const lines = text.split(/\r?\n/);
    const cleanLines: string[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      // Stop at reply quote indicators
      if (
        trimmed.startsWith('>') ||
        /^on\s.+wrote:?/i.test(trimmed) ||
        /^on\s.+at\s.+/i.test(trimmed) ||
        trimmed.startsWith('-----Original Message-----') ||
        trimmed.startsWith('From: ') ||
        /^wrote:$/i.test(trimmed) ||
        /<.+@.+\..+>\s*wrote:?/i.test(trimmed)
      ) {
        break;
      }
      cleanLines.push(line);
    }

    const result = cleanLines.join('\n').trim();
    return result || text.trim();
  }

  /**
   * Extracts the failed recipient email address from delivery failure notification text and headers
   */
  private extractBouncedRecipient(
    rawBody: string,
    parsed: any,
    myEmail: string
  ): { email: string | null; reason: string } {
    const text = rawBody || '';
    let reason = 'Delivery Bounced: Address could not be found or rejected by recipient server.';

    // 1. Try X-Failed-Recipients header if present
    const failedHeader = parsed?.headers?.get('x-failed-recipients');
    if (failedHeader && typeof failedHeader === 'string') {
      const match = failedHeader.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      if (match) {
        return { email: match[0].toLowerCase().trim(), reason };
      }
    }

    // 2. Extract error response code/message if present
    const responseMatch =
      text.match(/(55\d\s+[0-9.]+\s+[^\r\n]+)/i) ||
      text.match(/The response was:\s*[\r\n]+(55\d[^\r\n]+)/i) ||
      text.match(/(address not found[^\r\n]*)/i);
    if (responseMatch) {
      reason = `Delivery Bounced: ${responseMatch[1].trim()}`;
    }

    // 3. Search for common delivery failure patterns in body
    const pattern1 = text.match(
      /(?:wasn't delivered to|not delivered to|failed to deliver to|could not be delivered to)\s+([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i
    );
    if (pattern1 && pattern1[1]) {
      return { email: pattern1[1].toLowerCase().trim(), reason };
    }

    const pattern2 = text.match(
      /final-recipient:\s*(?:rfc822;)?\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i
    );
    if (pattern2 && pattern2[1]) {
      return { email: pattern2[1].toLowerCase().trim(), reason };
    }

    const pattern3 = text.match(/(?:to\s+<)([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})>/i);
    if (pattern3 && pattern3[1]) {
      return { email: pattern3[1].toLowerCase().trim(), reason };
    }

    // 4. Scan all emails in text, excluding sender daemon, own email, and Google internal domains
    const allEmails = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
    const filtered = allEmails
      .map((e) => e.toLowerCase().trim())
      .filter((e) => {
        if (e === myEmail.toLowerCase().trim()) return false;
        if (e.includes('mailer-daemon')) return false;
        if (e.includes('postmaster')) return false;
        if (e.includes('@google.com') || e.includes('@googlemail.com')) return false;
        if (e.endsWith('@mx.google.com')) return false;
        if (e.includes('support.google.com')) return false;
        return true;
      });

    if (filtered.length > 0) {
      return { email: filtered[0], reason };
    }

    return { email: null, reason };
  }

  /**
   * Identifies automated system emails, newsletters, marketing broadcasts, and bot alerts
   */
  private isAutomatedOrMarketingEmail(
    parsed: any,
    senderAddress: string,
    lowerSubject: string,
    lowerBody: string
  ): { isIgnored: boolean; isOoo: boolean; reason: string } {
    // 0. Detect Out-of-Office specifically so it can be rescheduled rather than discarded
    const isOoo =
      /out of office|away from the office|vacation response|auto-reply|autoreply|automatic reply/i.test(lowerSubject) ||
      lowerBody.includes('i am currently out of the office') ||
      lowerBody.includes('i am away from the office') ||
      lowerBody.includes('out of office until') ||
      lowerBody.includes('limited access to email') ||
      lowerBody.includes('will respond upon my return');

    if (isOoo) {
      return { isIgnored: false, isOoo: true, reason: 'Out of Office auto-reply detected' };
    }

    const listUnsubscribe = String(parsed?.headers?.get('list-unsubscribe') || '');
    const listId = String(parsed?.headers?.get('list-id') || '');
    const precedence = String(parsed?.headers?.get('precedence') || '').toLowerCase();
    const autoSubmitted = String(parsed?.headers?.get('auto-submitted') || '').toLowerCase();
    const xAutoReply = String(parsed?.headers?.get('x-autoreply') || '').toLowerCase();

    // 1. Mailing lists, bulk newsletters, auto-submitted headers
    if (listUnsubscribe || listId) {
      return { isIgnored: true, isOoo: false, reason: 'Mailing list / newsletter header detected' };
    }
    if (precedence === 'bulk' || precedence === 'list' || precedence === 'junk') {
      return { isIgnored: true, isOoo: false, reason: `Precedence header: ${precedence}` };
    }
    if (autoSubmitted.includes('auto-replied') || autoSubmitted.includes('auto-generated') || xAutoReply === 'yes') {
      return { isIgnored: true, isOoo: false, reason: 'Auto-reply / auto-submitted header detected' };
    }

    // 2. Automated sender prefix patterns
    if (
      /(^|[-._])(no[-_]?reply|donotreply|do-not-reply|notifications?|alerts?|newsletter|newsletters|marketing|updates?|billing|support|digest|mailer-daemon|postmaster|daemon|automated|recommendations?)(@|[-._])/i.test(
        senderAddress
      )
    ) {
      return { isIgnored: true, isOoo: false, reason: `Automated sender prefix pattern in ${senderAddress}` };
    }

    // 3. Known automated / platform / newsletter / SaaS domains
    const automatedDomains = [
      'engage.canva.com',
      'canva.com',
      'ahrefs.com',
      'hostinger.com',
      'hostinger.in',
      'mail.bolt.new',
      'bolt.new',
      'email.openai.com',
      'openai.com',
      'email.claude.com',
      'anthropic.com',
      'google.com',
      'googlemail.com',
      'youtube.com',
      'issuewire.com',
      'inspire.pinterest.com',
      'pinterest.com',
      'mailchimp.com',
      'sendgrid.net',
      'hubspot.com',
      'hubspotlinks.com',
      'substack.com',
    ];
    const senderDomain = senderAddress.split('@')[1] || '';
    if (automatedDomains.some((dom) => senderDomain === dom || senderDomain.endsWith('.' + dom))) {
      return { isIgnored: true, isOoo: false, reason: `Automated platform domain ${senderDomain}` };
    }

    // 4. Subject patterns
    const automatedSubjectPatterns = [
      /new crawl complete|robots\.txt rules/i,
      /performance report|monthly build/i,
      /terms of service|privacy policy|security alert/i,
      /account was recovered|security warning/i,
      /domain.*(expired|renew|canceled|last chance)/i,
      /tokens for you|build with bolt/i,
      /not monitored|no longer monitored|automated response/i,
      /describe the feature|welcome to claude/i,
      /ideas and stories for your|translate anything, your way/i,
      /your photos, edited with|match a style from a photo/i,
      /bring your designs to life|it's been 10 months/i,
      /manage your unused oauth/i,
    ];
    for (const pat of automatedSubjectPatterns) {
      if (pat.test(lowerSubject)) {
        return { isIgnored: true, isOoo: false, reason: `Automated subject match: "${lowerSubject}"` };
      }
    }

    // 5. Body keywords indicating non-human automated response
    if (
      lowerBody.includes('this is an automated response') ||
      lowerBody.includes('this is an automated message') ||
      lowerBody.includes('please do not reply to this email') ||
      lowerBody.includes('do not reply to this email') ||
      lowerBody.includes('this inbox is not monitored')
    ) {
      return { isIgnored: true, isOoo: false, reason: 'Automated body text pattern' };
    }

    return { isIgnored: false, isOoo: false, reason: '' };
  }

  /**
   * Connects to Gmail IMAP and synchronizes new inbound emails
   */
  async syncInboundEmails(): Promise<InboundEmailResult> {
    if (this.isSyncing) {
      return {
        syncedCount: 0,
        newReplies: [],
        bouncesRecorded: 0,
        message: 'Sync is already in progress',
      };
    }

    const user = env.SMTP_USER || process.env.SMTP_USER;
    const pass = (env.SMTP_PASS || process.env.SMTP_PASS ? (env.SMTP_PASS || process.env.SMTP_PASS)!.replace(/\s+/g, '') : '');
    const host = env.IMAP_HOST || process.env.IMAP_HOST || 'imappro.zoho.in';
    const port = env.IMAP_PORT || parseInt(process.env.IMAP_PORT || '993', 10);

    if (!user || !pass) {
      return {
        syncedCount: 0,
        newReplies: [],
        bouncesRecorded: 0,
        message: 'SMTP_USER or SMTP_PASS not configured for IMAP synchronization',
      };
    }

    this.isSyncing = true;
    const newReplies: InboundEmailResult['newReplies'] = [];
    let bouncesRecorded = 0;
    let syncedSentCount = 0;

    const client = new ImapFlow({
      host,
      port,
      secure: true,
      disableCompression: true,
      auth: { user, pass },
      logger: false,
      connectionTimeout: 35000,
      greetingTimeout: 35000,
      socketTimeout: 60000,
    });

    // Prevent unhandled EventEmitter errors from crashing Node process on network drops / idle resets
    client.on('error', (err) => {
      console.warn('[EmailInboundService] IMAP socket event warning (handled):', err?.message || err);
    });

    try {
      console.log(`[EmailInboundService] 🔄 Connecting to IMAP server ${host}:${port} as ${user}...`);
      await client.connect();
      console.log('[EmailInboundService] Connected to IMAP. Checking INBOX...');
      const lock = await client.getMailboxLock('INBOX');

      try {
        const totalExists = (client.mailbox && typeof client.mailbox === 'object') ? client.mailbox.exists : 0;
        if (totalExists > 0) {
          // Fetch up to the last 200 messages to catch recent replies and bounces even during bursts
          const startSeq = Math.max(1, totalExists - 200);
          const fetchRange = `${startSeq}:*`;

          // Pass 1: Fetch message envelopes into array first to avoid nested IMAP command deadlocks
          const inboxMessages: FetchMessageObject[] = [];
          for await (const message of client.fetch(fetchRange, {
            envelope: true,
            uid: true,
          })) {
            inboxMessages.push(message);
          }

          // Pass 2: Process messages sequentially now that socket fetch command is complete
          for (const message of inboxMessages) {
            try {
              const messageId =
                message.envelope?.messageId ||
                `${message.uid}_${new Date(message.envelope?.date || Date.now()).getTime()}@imap.gmail.com`;

              // Check if already processed
              const checkRes = await query<{
                id: string;
                matched_entity_id: string | null;
              }>(
                `SELECT id, matched_entity_id FROM processed_inbound_emails WHERE message_id = $1 LIMIT 1`,
                [messageId]
              );

              // If already processed, skip immediately without downloading body
              if (checkRes.rows.length > 0) {
                continue;
              }

              const senderAddress =
                message.envelope?.from?.[0]?.address?.toLowerCase().trim() || '';

              // Ignore messages sent by ourselves
              if (senderAddress === user.toLowerCase().trim()) {
                await query(
                  `INSERT INTO processed_inbound_emails (message_id, uid, sender_email, subject, processed_at)
                   VALUES ($1, $2, $3, $4, NOW()) ON CONFLICT (message_id) DO NOTHING`,
                  [messageId, message.uid, senderAddress, message.envelope?.subject || '']
                );
                continue;
              }

              // Download and parse full email only for new unprocessed inbound messages
              let parsed: any;
              try {
                const dl = await client.download(String(message.uid), undefined, { uid: true });
                if (!dl || !dl.content) continue;
                parsed = await simpleParser(dl.content);
              } catch (dlErr) {
                console.warn('[EmailInboundService] Failed to download message', message.uid, dlErr);
                continue;
              }

              const lowerSubject = (parsed.subject || message.envelope?.subject || '').toLowerCase();
              const rawBody = parsed.text || (typeof parsed.html === 'string' ? parsed.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '');
              const lowerBody = rawBody.toLowerCase();

              // Check for delivery failure / bounce notifications
              const isSuspiciousBlock =
                lowerBody.includes('appears suspicious') ||
                lowerBody.includes('message blocked') ||
                lowerBody.includes('550 5.7.1') ||
                lowerBody.includes('unsolicited mail');

              const isBounce =
                isSuspiciousBlock ||
                senderAddress.includes('mailer-daemon') ||
                senderAddress.includes('postmaster') ||
                lowerSubject.includes('delivery status notification') ||
                lowerSubject.includes('address not found') ||
                lowerSubject.includes('undelivered mail') ||
                lowerSubject.includes('failure notice') ||
                lowerSubject.includes('returned mail') ||
                lowerBody.includes('address not found') ||
                lowerBody.includes('message wasn\'t delivered') ||
                lowerBody.includes('the email account that you tried to reach does not exist');

            if (isBounce) {
              if (isSuspiciousBlock) {
                const { inboxRotationService } = await import('./inboxRotationService');
                await inboxRotationService.recordSuspiciousBlockCooldown(
                  user,
                  `Gmail blocked delivery as suspicious: ${(parsed.subject || '').slice(0, 140)}`
                );
                logPipelineError(
                  'Warmup Shield',
                  `Gmail blocked email from ${user} ("appears suspicious"). Warm-up stepped down & 4h cooldown activated.`
                );
              }
              // Track bounce in daily_send_metrics for email channel
              await query(
                `INSERT INTO daily_send_metrics (metric_date, channel, bounced_count, updated_at)
                 VALUES (CURRENT_DATE, 'email', 1, NOW())
                 ON CONFLICT (metric_date, channel)
                 DO UPDATE SET bounced_count = daily_send_metrics.bounced_count + 1, updated_at = NOW()`
              );
              bouncesRecorded++;

              // Extract which recipient bounced from the body/headers
              const { email: bouncedRecipient, reason: bounceReason } = this.extractBouncedRecipient(
                rawBody,
                parsed,
                user
              );
              let matchedLeadId: string | null = null;
              let matchedClientId: string | null = null;

              if (bouncedRecipient) {
                // Find matching lead in PostgreSQL
                const leadMatch = await query<{ id: string; business_name: string; email: string }>(
                  `SELECT id, business_name, email 
                   FROM leads 
                   WHERE deleted_at IS NULL AND LOWER(email) = LOWER($1) 
                   LIMIT 1`,
                  [bouncedRecipient]
                );

                if (leadMatch.rows.length > 0) {
                  matchedLeadId = leadMatch.rows[0].id;

                  // Requirement: "if msg is failed lead should directly removed from list and move to need to check"
                  await query(`DELETE FROM lead_list_memberships WHERE lead_id = $1`, [matchedLeadId]);

                  // Move lead to manual_review status with explicit reason
                  await query(
                    `UPDATE leads 
                     SET status = 'manual_review', 
                         manual_review_reason = $1, 
                         manual_review_at = NOW(),
                         updated_at = NOW() 
                     WHERE id = $2`,
                    [bounceReason, matchedLeadId]
                  );

                  // Cancel/discard pending queue items so cold sender stops retrying
                  await query(
                    `UPDATE send_queue 
                     SET status = 'discarded', 
                         error_details = $1, 
                         updated_at = NOW() 
                     WHERE lead_id = $2 AND status = 'draft'`,
                    [bounceReason, matchedLeadId]
                  );

                  // Add delivery failure record to conversation thread
                  let convId: string;
                  const convRes = await query<{ id: string }>(
                    `SELECT id FROM conversations WHERE entity_type = 'lead' AND lead_id = $1 AND channel = 'email' LIMIT 1`,
                    [matchedLeadId]
                  );

                  if (convRes.rows.length > 0) {
                    convId = convRes.rows[0].id;
                  } else {
                    const newConv = await query<{ id: string }>(
                      `INSERT INTO conversations (entity_type, lead_id, channel, status, subject, last_message_at)
                       VALUES ('lead', $1, 'email', 'closed', 'Delivery Status Notification (Failure)', NOW()) RETURNING id`,
                      [matchedLeadId]
                    );
                    convId = newConv.rows[0].id;
                  }

                  // Record delivery failure in messages table marked as read/seen/replied so it NEVER counts as an unread client reply
                  await query(
                    `INSERT INTO messages (conversation_id, channel, direction, text, status, sent_at, created_at, is_read, is_seen, is_replied, metadata)
                     VALUES ($1, 'email', 'inbound', $2, 'bounced', NOW(), NOW(), true, true, true, $3)`,
                    [
                      convId,
                      `[DELIVERY FAILURE / BOUNCED] ${bounceReason}\nRecipient: ${bouncedRecipient}\nSubject: ${parsed.subject || 'Delivery Status Notification'}`,
                      JSON.stringify({ is_bounce: true, bounced_recipient: bouncedRecipient, bounce_reason: bounceReason })
                    ]
                  );

                  // Update conversation status to closed so it doesn't appear as an active open reply thread
                  await query(`UPDATE conversations SET status = 'closed', last_message_at = NOW() WHERE id = $1`, [convId]);

                  // 1. Auto-suppress recipient in global_suppression_list
                  await suppressionService.suppress({
                    email: bouncedRecipient,
                    reason: `Hard bounce: ${bounceReason}`,
                    source: 'dsn_bounce',
                  });

                  // 2. Update sequence enrollments
                  await sequenceEnrollmentService.updateStatusForLead(matchedLeadId, 'bounced');

                  // 3. Log to unified activity_logs
                  await query(
                    `INSERT INTO activity_logs (lead_id, actor_type, activity_type, title, description, metadata)
                     VALUES ($1, 'system', 'email_bounced', 'Hard Bounce: Recipient Mailbox Unavailable', $2, $3)`,
                    [
                      matchedLeadId,
                      bounceReason,
                      JSON.stringify({ email: bouncedRecipient, reason: bounceReason, dsn: parsed.subject || 'Delivery Failure' }),
                    ]
                  ).catch(() => {});

                  console.log(
                    `[EmailInboundService] ⚠️ MOVED LEAD "${leadMatch.rows[0].business_name}" (${bouncedRecipient}) to Manual Checking. Reason: ${bounceReason}`
                  );
                  logPipeline(
                    'EMAIL_RECEIVED',
                    `Delivery Bounce DSN from ${senderAddress} for ${bouncedRecipient} ("${leadMatch.rows[0].business_name}")`
                  );
                  logPipelineError('Email Bounce', `"${leadMatch.rows[0].business_name}" (${bouncedRecipient}): ${bounceReason}`);
                } else {
                  // Check if it matches a client
                  const clientMatch = await query<{ id: string; business_name: string }>(
                    `SELECT id, business_name FROM clients WHERE deleted_at IS NULL AND LOWER(email) = LOWER($1) LIMIT 1`,
                    [bouncedRecipient]
                  );
                  if (clientMatch.rows.length > 0) {
                    matchedClientId = clientMatch.rows[0].id;
                    await query(
                      `UPDATE clients SET status = 'paused', notes = COALESCE(notes || ' | ', '') || $1, updated_at = NOW() WHERE id = $2`,
                      [bounceReason, matchedClientId]
                    );
                    console.log(`[EmailInboundService] ⚠️ Client "${clientMatch.rows[0].business_name}" paused due to delivery bounce.`);
                  }
                }
              }

              // Update processed_inbound_emails with matched lead/client (NEVER treat bounces as unmatched client inquiries)
              await query(
                `INSERT INTO processed_inbound_emails (message_id, uid, sender_email, subject, matched_entity_type, matched_entity_id, is_unmatched, raw_snippet, processed_at)
                 VALUES ($1, $2, $3, $4, $5, $6, false, $7, NOW()) 
                 ON CONFLICT (message_id) 
                 DO UPDATE SET matched_entity_type = EXCLUDED.matched_entity_type, 
                               matched_entity_id = EXCLUDED.matched_entity_id, 
                               is_unmatched = false, 
                               raw_snippet = EXCLUDED.raw_snippet`,
                [
                  messageId,
                  message.uid,
                  senderAddress,
                  parsed.subject || 'Delivery Status Notification',
                  matchedLeadId ? 'lead' : matchedClientId ? 'client' : 'orphan_bounce',
                  matchedLeadId || matchedClientId || null,
                  rawBody.slice(0, 400),
                ]
              );
              continue;
            }

            // Check for automated robot auto-responders, marketing emails, newsletters, and unmonitored inboxes
            const autoCheck = this.isAutomatedOrMarketingEmail(parsed, senderAddress, lowerSubject, lowerBody);
            if (autoCheck.isIgnored) {
              console.log(`[EmailInboundService] Filtered automated/marketing email from ${senderAddress}: "${parsed.subject}" (${autoCheck.reason})`);
              await query(
                `INSERT INTO processed_inbound_emails (message_id, uid, sender_email, subject, is_unmatched, processed_at)
                 VALUES ($1, $2, $3, $4, false, NOW()) 
                 ON CONFLICT (message_id) 
                 DO UPDATE SET is_unmatched = false`,
                [messageId, message.uid, senderAddress, parsed.subject || 'Automated Reply']
              );
              continue;
            }

            // Handle Out-of-Office specifically: reschedule sequence by 7 days instead of dropping or treating as hot reply
            if (autoCheck.isOoo) {
              console.log(`[EmailInboundService] 🏖️ Out-of-Office auto-reply detected from ${senderAddress}: "${parsed.subject}"`);
              logPipeline('EMAIL_RECEIVED', `Out-of-Office reply from ${senderAddress} | Subject: "${parsed.subject || 'No Subject'}"`);

              const oooLeadRes = await query<{ id: string; business_name: string }>(
                `SELECT id, business_name FROM leads WHERE deleted_at IS NULL AND LOWER(email) = LOWER($1) LIMIT 1`,
                [senderAddress]
              );

              if (oooLeadRes.rows.length > 0) {
                const oooLead = oooLeadRes.rows[0];

                // 1. Postpone sequence enrollment by 7 days
                await sequenceEnrollmentService.delayForOoo(oooLead.id, 7);

                // 2. Postpone lead's next contact window
                await query(
                  `UPDATE leads SET last_contacted_at = NOW() + INTERVAL '7 days', updated_at = NOW() WHERE id = $1`,
                  [oooLead.id]
                );

                // 3. Save message into thread marked read/seen so it doesn't pop as unread hot reply
                const convRes = await query<{ id: string }>(
                  `SELECT id FROM conversations WHERE entity_type = 'lead' AND lead_id = $1 AND channel = 'email' LIMIT 1`,
                  [oooLead.id]
                );
                const convId = convRes.rows.length > 0
                  ? convRes.rows[0].id
                  : (await query<{ id: string }>(
                      `INSERT INTO conversations (entity_type, lead_id, channel, status, last_message_at) VALUES ('lead', $1, 'email', 'open', NOW()) RETURNING id`,
                      [oooLead.id]
                    )).rows[0].id;

                await query(
                  `INSERT INTO messages (conversation_id, channel, direction, text, status, sent_at, created_at, is_read, is_seen, is_replied, metadata)
                   VALUES ($1, 'email', 'inbound', $2, 'delivered', NOW(), NOW(), true, true, false, $3)`,
                  [
                    convId,
                    `[OUT OF OFFICE AUTO-REPLY]: ${parsed.text || parsed.subject || 'Prospect is out of office'}`,
                    JSON.stringify({ is_ooo: true, subject: parsed.subject }),
                  ]
                );

                // 4. Log to unified activity timeline
                await query(
                  `INSERT INTO activity_logs (lead_id, actor_type, activity_type, title, description, metadata)
                   VALUES ($1, 'system', 'auto_reply_ooo', 'Out of Office Auto-Reply Received', $2, $3)`,
                  [
                    oooLead.id,
                    `Out-of-office notification received. Follow-up sequence postponed by 7 days.`,
                    JSON.stringify({ subject: parsed.subject, snippet: (parsed.text || '').slice(0, 300) }),
                  ]
                ).catch(() => {});
              }

              await query(
                `INSERT INTO processed_inbound_emails (message_id, uid, sender_email, subject, is_unmatched, processed_at)
                 VALUES ($1, $2, $3, $4, false, NOW()) 
                 ON CONFLICT (message_id) 
                 DO UPDATE SET is_unmatched = false`,
                [messageId, message.uid, senderAddress, parsed.subject || 'Out of Office Reply']
              );
              continue;
            }

            // Look up matching Lead in PostgreSQL
            const leadRes = await query<{
              id: string;
              business_name: string;
              email: string;
              consent_status: string;
              status: string;
            }>(
              `SELECT id, business_name, email, consent_status, status
               FROM leads
               WHERE deleted_at IS NULL AND LOWER(email) = LOWER($1)
               ORDER BY last_contacted_at DESC NULLS LAST, created_at DESC
               LIMIT 1`,
              [senderAddress]
            );

            // Look up matching Client in PostgreSQL
            const clientRes = await query<{
              id: string;
              business_name: string;
              email: string;
              status: string;
            }>(
              `SELECT id, business_name, email, status
               FROM clients
               WHERE deleted_at IS NULL AND LOWER(email) = LOWER($1)
               ORDER BY updated_at DESC
               LIMIT 1`,
              [senderAddress]
            );

            const rawText = parsed.text || '';
            const cleanText = this.extractCleanReply(rawText);
            const finalReplyText = cleanText || rawText || '(Empty email reply)';
            const emailDate = parsed.date || new Date();

            if (leadRes.rows.length > 0) {
              const matchedLead = leadRes.rows[0];

              // Check for opt-out keywords
              const lowerText = finalReplyText.toLowerCase();
              const isOptOut = this.STOP_KEYWORDS.some((kw) => lowerText.includes(kw));

              if (isOptOut) {
                await query(
                  `UPDATE leads SET consent_status = 'opted_out', updated_at = NOW() WHERE id = $1`,
                  [matchedLead.id]
                );
                await query(
                  `UPDATE send_queue SET status = 'discarded', updated_at = NOW() WHERE lead_id = $1 AND status = 'draft'`,
                  [matchedLead.id]
                );
                await query(
                  `UPDATE scheduled_dispatches
                   SET status = 'cancelled', error_message = 'Cancelled: Prospect opted out via inbound email', updated_at = NOW()
                   WHERE (lead_id = $1 OR LOWER(recipient_email) = LOWER($2)) AND status IN ('scheduled', 'processing')`,
                  [matchedLead.id, senderAddress]
                );

                // Auto-suppress globally
                await suppressionService.suppress({
                  email: senderAddress,
                  reason: 'Unsubscribe requested by prospect',
                  source: 'email_reply',
                });
                await sequenceEnrollmentService.updateStatusForLead(matchedLead.id, 'paused');

                console.log(`[EmailInboundService] Lead ${matchedLead.id} marked opted_out. Added to global suppression list.`);
              } else {
                await query(
                  `UPDATE leads SET consent_status = 'replied', last_contacted_at = $2, updated_at = NOW() WHERE id = $1`,
                  [matchedLead.id, emailDate]
                );
                await query(
                  `UPDATE send_queue SET status = 'discarded', updated_at = NOW() WHERE lead_id = $1 AND status = 'draft'`,
                  [matchedLead.id]
                );
                await query(
                  `UPDATE scheduled_dispatches
                   SET status = 'cancelled', error_message = 'Cancelled: Prospect replied to outreach email', updated_at = NOW()
                   WHERE (lead_id = $1 OR LOWER(recipient_email) = LOWER($2)) AND status IN ('scheduled', 'processing')`,
                  [matchedLead.id, senderAddress]
                );

                // Update sequence enrollment to replied
                await sequenceEnrollmentService.updateStatusForLead(matchedLead.id, 'replied');

                console.log(`[EmailInboundService] Lead ${matchedLead.id} replied. Sequence updated and follow-ups stopped.`);
              }

              // Locate or create conversation thread for this lead
              let convId: string;
              const convQuery = await query<{ id: string }>(
                `SELECT id FROM conversations WHERE entity_type = 'lead' AND lead_id = $1 AND channel = 'email' LIMIT 1`,
                [matchedLead.id]
              );

              if (convQuery.rows.length > 0) {
                convId = convQuery.rows[0].id;
              } else {
                const newConv = await query<{ id: string }>(
                  `INSERT INTO conversations (entity_type, lead_id, channel, status, subject, last_message_at)
                   VALUES ('lead', $1, 'email', 'open', $2, $3)
                   RETURNING id`,
                  [matchedLead.id, parsed.subject || 'Email Outreach Reply', emailDate]
                );
                convId = newConv.rows[0].id;
              }

              // Insert inbound message into messages table
              const msgInsertRes = await query<{ id: string }>(
                `INSERT INTO messages (conversation_id, channel, direction, text, status, sent_at, created_at)
                 VALUES ($1, 'email', 'inbound', $2, 'delivered', $3, $3) RETURNING id`,
                [convId, finalReplyText, emailDate]
              );
              const insertedMsgId = msgInsertRes.rows[0]?.id;

              // Update conversation thread timestamp
              await query(
                `UPDATE conversations SET last_message_at = $1, status = 'open' WHERE id = $2`,
                [emailDate, convId]
              );

              // Extreme Automation: Trigger Autonomous Inbound Agent (Sentiment, Auto-Draft & Hot Lead Auto-Conversion)
              try {
                const { autonomousInboundAgent } = await import('./autonomousInboundAgent');
                await autonomousInboundAgent.processInboundMessage({
                  messageId: insertedMsgId,
                  conversationId: convId,
                  entityType: 'lead',
                  entityId: matchedLead.id,
                  senderEmail: senderAddress,
                  subject: parsed.subject || 'Email Reply',
                  replyText: finalReplyText,
                });
              } catch (agentErr) {
                console.error('[EmailInboundService] Inbound agent processing warning:', agentErr);
              }

              newReplies.push({
                senderEmail: senderAddress,
                businessName: matchedLead.business_name,
                text: finalReplyText,
                subject: parsed.subject || 'Email Reply',
                entityType: 'lead',
                entityId: matchedLead.id,
              });

              // Mark email as processed
              await query(
                `INSERT INTO processed_inbound_emails (message_id, uid, sender_email, subject, matched_entity_type, matched_entity_id, processed_at)
                 VALUES ($1, $2, $3, $4, 'lead', $5, NOW()) ON CONFLICT (message_id) DO NOTHING`,
                [messageId, message.uid, senderAddress, parsed.subject || '', matchedLead.id]
              );

              console.log(`[EmailInboundService] Recorded email reply from ${senderAddress} to Lead "${matchedLead.business_name}".`);
              logPipeline(
                'EMAIL_RECEIVED',
                `Reply from ${senderAddress} [Lead: "${matchedLead.business_name}"] | Subject: "${parsed.subject || 'Email Reply'}"`
              );
            } else if (clientRes.rows.length > 0) {
              const matchedClient = clientRes.rows[0];

              // Locate or create conversation thread for this client
              let convId: string;
              const convQuery = await query<{ id: string }>(
                `SELECT id FROM conversations WHERE entity_type = 'client' AND client_id = $1 AND channel = 'email' LIMIT 1`,
                [matchedClient.id]
              );

              if (convQuery.rows.length > 0) {
                convId = convQuery.rows[0].id;
              } else {
                const newConv = await query<{ id: string }>(
                  `INSERT INTO conversations (entity_type, client_id, channel, status, subject, last_message_at)
                   VALUES ('client', $1, 'email', 'open', $2, $3)
                   RETURNING id`,
                  [matchedClient.id, parsed.subject || 'Client Email Reply', emailDate]
                );
                convId = newConv.rows[0].id;
              }

              // Insert inbound message
              await query(
                `INSERT INTO messages (conversation_id, channel, direction, text, status, sent_at, created_at)
                 VALUES ($1, 'email', 'inbound', $2, 'delivered', $3, $3)`,
                [convId, finalReplyText, emailDate]
              );

              await query(
                `UPDATE conversations SET last_message_at = $1, status = 'open' WHERE id = $2`,
                [emailDate, convId]
              );
              await query(
                `UPDATE clients SET updated_at = NOW() WHERE id = $1`,
                [matchedClient.id]
              );

              newReplies.push({
                senderEmail: senderAddress,
                businessName: matchedClient.business_name,
                text: finalReplyText,
                subject: parsed.subject || 'Email Reply',
                entityType: 'client',
                entityId: matchedClient.id,
              });

              // Mark email as processed
              await query(
                `INSERT INTO processed_inbound_emails (message_id, uid, sender_email, subject, matched_entity_type, matched_entity_id, processed_at)
                 VALUES ($1, $2, $3, $4, 'client', $5, NOW()) ON CONFLICT (message_id) DO NOTHING`,
                [messageId, message.uid, senderAddress, parsed.subject || '', matchedClient.id]
              );

              console.log(`[EmailInboundService] Recorded email reply from ${senderAddress} to Client "${matchedClient.business_name}".`);
              logPipeline(
                'EMAIL_RECEIVED',
                `Reply from ${senderAddress} [Client: "${matchedClient.business_name}"] | Subject: "${parsed.subject || 'Email Reply'}"`
              );
            } else {
              // Unknown sender — mark as unmatched so it appears in the Manual Review queue
              await query(
                `INSERT INTO processed_inbound_emails (message_id, uid, sender_email, subject, is_unmatched, raw_snippet, processed_at)
                 VALUES ($1, $2, $3, $4, true, $5, NOW()) 
                 ON CONFLICT (message_id) 
                 DO UPDATE SET is_unmatched = true, raw_snippet = EXCLUDED.raw_snippet`,
                [messageId, message.uid, senderAddress, parsed.subject || '', (parsed.text || '').slice(0, 400)]
              );
              console.log(`[EmailInboundService] Inbound email from unmatched sender ${senderAddress} logged for Manual Review.`);
              logPipeline(
                'EMAIL_RECEIVED',
                `Inbound email from unmatched sender ${senderAddress} | Subject: "${parsed.subject || 'No Subject'}" (Manual Review)`
              );
            }
          } catch (itemErr) {
            console.error('[EmailInboundService] Error processing message item:', itemErr);
            logPipelineError('Inbound Email', 'Error processing inbound message', itemErr);
          }
        }
      }
    } finally {
      try {
        lock.release();
      } catch (_lockErr) {
        // Ignore lock release error if connection already dropped
      }
    }

      console.log('[EmailInboundService] 📬 INBOX sync finished. Now checking Sent Mailbox...');
      // Step 2: Synchronize Sent Mail ([Gmail]/Sent Mail or Sent) so Sent tab & CRM reflect emails sent from Gmail / clients
      syncedSentCount = 0;
      try {
        let sentMailboxPath: string | null = null;
        try {
          const mailboxes = await client.list();
          const sentBox =
            mailboxes.find((m) => m.specialUse === '\\Sent' || m.specialUse === '\\\\Sent') ||
            mailboxes.find((m) => m.path === '[Gmail]/Sent Mail') ||
            mailboxes.find((m) => /sent/i.test(m.path));
          sentMailboxPath = sentBox ? sentBox.path : '[Gmail]/Sent Mail';
        } catch {
          sentMailboxPath = '[Gmail]/Sent Mail';
        }

        if (sentMailboxPath && client.usable) {
          const sentLock = await client.getMailboxLock(sentMailboxPath);
          try {
            const sentTotalExists = (client.mailbox && typeof client.mailbox === 'object') ? client.mailbox.exists : 0;
            if (sentTotalExists > 0) {
              const startSentSeq = Math.max(1, sentTotalExists - 200);
              const fetchRange = `${startSentSeq}:*`;

              // Pass 1: Fetch sent message envelopes into array first to avoid nested IMAP command deadlocks
              const sentMessages: FetchMessageObject[] = [];
              for await (const message of client.fetch(fetchRange, {
                envelope: true,
                uid: true,
              })) {
                sentMessages.push(message);
              }

              // Pass 2: Process sent messages sequentially now that socket fetch command is complete
              for (const message of sentMessages) {
                try {
                  const toAddresses: string[] = [];
                  if (message.envelope?.to) {
                    message.envelope.to.forEach((t: { address?: string }) => {
                      if (t.address) toAddresses.push(t.address.toLowerCase().trim());
                    });
                  }
                  if (toAddresses.length === 0) continue;

                  const sentDate = message.envelope?.date || new Date();
                  const subject = message.envelope?.subject || '(No Subject)';
                  const messageId =
                    message.envelope?.messageId ||
                    `${message.uid}_${new Date(sentDate).getTime()}@sent.gmail.com`;

                  for (const recipientEmail of toAddresses) {
                    if (!recipientEmail || recipientEmail === user.toLowerCase()) continue;

                    // Match with a lead or client in CRM
                    const matchedLead = await query<{
                      id: string;
                      business_name: string;
                      status: string;
                      outreach_stage: string;
                      slot_id: string;
                    }>(
                      `SELECT id, business_name, status, outreach_stage, slot_id 
                       FROM leads 
                       WHERE LOWER(email) = $1 AND deleted_at IS NULL 
                       LIMIT 1`,
                      [recipientEmail]
                    );

                    let entityType: 'lead' | 'client' = 'lead';
                    let entityId: string | null = null;
                    let businessName = '';

                    if (matchedLead.rows.length > 0) {
                      entityId = matchedLead.rows[0].id;
                      businessName = matchedLead.rows[0].business_name;
                    } else {
                      const matchedClient = await query<{ id: string; business_name: string }>(
                        `SELECT id, business_name FROM clients WHERE LOWER(email) = $1 AND deleted_at IS NULL LIMIT 1`,
                        [recipientEmail]
                      );
                      if (matchedClient.rows.length > 0) {
                        entityType = 'client';
                        entityId = matchedClient.rows[0].id;
                        businessName = matchedClient.rows[0].business_name;
                      }
                    }

                    if (entityId) {
                      // Check if already in messages table
                      const existingMsg = await query<{ id: string }>(
                        `SELECT m.id FROM messages m 
                         JOIN conversations c ON c.id = m.conversation_id 
                         WHERE (m.external_id = $1 OR (m.direction = 'outbound' AND m.sent_at >= $2::timestamptz - INTERVAL '2 minutes' AND m.sent_at <= $2::timestamptz + INTERVAL '2 minutes'))
                           AND ((c.lead_id = $3) OR (c.client_id = $3))
                         LIMIT 1`,
                        [messageId, sentDate, entityId]
                      );

                      if (existingMsg.rows.length === 0) {
                        // Download full text only for matched prospect emails
                        let rawBody = subject;
                        try {
                          const dl = await client.download(String(message.uid), undefined, { uid: true });
                          if (dl && dl.content) {
                            const parsed = await simpleParser(dl.content);
                            rawBody = parsed.text || (typeof parsed.html === 'string' ? parsed.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '') || subject;
                          }
                        } catch {
                          rawBody = subject;
                        }

                        // Find or create conversation
                        let convId: string;
                        const convRes = await query<{ id: string }>(
                          entityType === 'lead'
                            ? `SELECT id FROM conversations WHERE entity_type = 'lead' AND lead_id = $1 AND channel = 'email' LIMIT 1`
                            : `SELECT id FROM conversations WHERE entity_type = 'client' AND client_id = $1 AND channel = 'email' LIMIT 1`,
                          [entityId]
                        );

                        if (convRes.rows.length > 0) {
                          convId = convRes.rows[0].id;
                        } else {
                          const newConv = await query<{ id: string }>(
                            entityType === 'lead'
                              ? `INSERT INTO conversations (entity_type, lead_id, channel, status, last_message_at)
                                 VALUES ('lead', $1, 'email', 'open', $2) RETURNING id`
                              : `INSERT INTO conversations (entity_type, client_id, channel, status, last_message_at)
                                 VALUES ('client', $1, 'email', 'open', $2) RETURNING id`,
                            [entityId, sentDate]
                          );
                          convId = newConv.rows[0].id;
                        }

                        // Insert into messages
                        await query(
                          `INSERT INTO messages (conversation_id, channel, direction, text, status, sent_at, created_at, external_id, inbox_email, is_seen, is_read, metadata)
                           VALUES ($1, 'email', 'outbound', $2, 'sent', $3, $3, $4, $5, true, true, $6)`,
                          [
                            convId,
                            rawBody,
                            sentDate,
                            messageId,
                            user,
                            JSON.stringify({ subject, synced_from: 'imap_sent_folder' })
                          ]
                        );

                        // Update lead's last_sent_at, outreach_stage
                        if (entityType === 'lead') {
                          await query(
                            `UPDATE leads 
                             SET last_sent_at = COALESCE(last_sent_at, $1),
                                 last_contacted_at = COALESCE(last_contacted_at, $1),
                                 outreach_stage = CASE 
                                   WHEN outreach_stage IS NULL OR outreach_stage = 'initial' THEN 'followup_1' 
                                   ELSE outreach_stage 
                                 END,
                                 updated_at = NOW() 
                             WHERE id = $2`,
                            [sentDate, entityId]
                          );
                        }

                        syncedSentCount++;
                        console.log(`[EmailInboundService] 📤 Synced outbound sent email for "${businessName}" (${recipientEmail}) - Subject: "${subject}"`);
                      }
                    }
                  }
                } catch (sentMsgErr: any) {
                  console.warn('[EmailInboundService] Error parsing sent message:', sentMsgErr?.message);
                }
              }
            }
          } finally {
            try { sentLock.release(); } catch {}
          }
        }
      } catch (sentSyncErr: any) {
        console.warn('[EmailInboundService] Sent mailbox sync warning (non-fatal):', sentSyncErr?.message || sentSyncErr);
      }

      console.log('[EmailInboundService] 📤 Sent Mail sync finished. Logging out of IMAP...');
      try {
        if (client.usable) {
          await client.logout();
        } else {
          client.close();
        }
      } catch (_logoutErr) {
        // Ignore logout error if socket was closed/reset
      }
    } catch (connErr) {
      console.error('[EmailInboundService] IMAP connection or sync error:', connErr);
      logPipelineError('IMAP Sync', 'IMAP connection or sync error', connErr);
      return {
        syncedCount: 0,
        syncedSentCount: 0,
        newReplies: [],
        bouncesRecorded: 0,
        message: connErr instanceof Error ? connErr.message : 'IMAP connection failed',
      };
    } finally {
      this.isSyncing = false;
      try {
        if (client.usable) {
          client.close();
        }
      } catch (_closeErr) {
        // Safe closure
      }
    }

    const count = newReplies.length;
    let msg = '';
    if (count > 0 && (syncedSentCount || 0) > 0) {
      msg = `Synced ${count} new email ${count === 1 ? 'reply' : 'replies'} and ${syncedSentCount} sent email(s) from Gmail.`;
    } else if (count > 0) {
      msg = `Synced ${count} new email ${count === 1 ? 'reply' : 'replies'} from Gmail inbox.`;
    } else if ((syncedSentCount || 0) > 0) {
      msg = `Synced ${syncedSentCount} sent email(s) from Gmail into Sent tab.`;
    } else {
      msg = 'Gmail inbox and sent mail up to date (0 new replies, 0 new sent).';
    }

    return {
      syncedCount: count,
      syncedSentCount,
      newReplies,
      bouncesRecorded,
      message: msg,
    };
  }

  /**
   * Starts background polling for new incoming email replies
   */
  startPolling(intervalMs: number = 60000) {
    if (this.pollIntervalTimer) {
      clearInterval(this.pollIntervalTimer);
    }

    console.log(`[EmailInboundService] Starting automated Gmail inbox sync (polling every ${intervalMs / 1000}s)...`);
    // Run an initial sync on start
    setTimeout(() => {
      this.syncInboundEmails().catch((err) =>
        console.error('[EmailInboundService] Initial sync error:', err)
      );
    }, 3000);

    this.pollIntervalTimer = setInterval(() => {
      this.syncInboundEmails().catch((err) =>
        console.error('[EmailInboundService] Background sync error:', err)
      );
    }, intervalMs);
  }

  /**
   * Retrieves all unmatched or bounced emails for manual checking / review
   */
  async getUnmatchedInboundEmails(): Promise<
    Array<{
      id: string;
      messageId: string;
      senderEmail: string;
      subject: string;
      snippet: string;
      processedAt: string;
      isBounce: boolean;
    }>
  > {
    const res = await query<{
      id: string;
      message_id: string;
      sender_email: string;
      subject: string;
      raw_snippet: string;
      processed_at: string;
    }>(`
      SELECT id, message_id, sender_email, subject, raw_snippet, processed_at
      FROM processed_inbound_emails
      WHERE is_unmatched = true
      ORDER BY processed_at DESC
      LIMIT 100
    `);

    return res.rows.map((row) => ({
      id: row.id,
      messageId: row.message_id,
      senderEmail: row.sender_email,
      subject: row.subject,
      snippet: row.raw_snippet || '',
      processedAt: row.processed_at,
      isBounce:
        (row.sender_email || '').includes('mailer-daemon') ||
        (row.subject || '').toLowerCase().includes('failure') ||
        (row.subject || '').toLowerCase().includes('delivery status notification'),
    }));
  }

  /**
   * Dismisses / deletes a single unmatched email notification
   */
  async dismissUnmatchedEmail(id: string): Promise<boolean> {
    const res = await query(`DELETE FROM processed_inbound_emails WHERE id = $1`, [id]);
    return (res.rowCount || 0) > 0;
  }

  /**
   * Clears all unmatched email notifications
   */
  async clearAllUnmatchedEmails(): Promise<number> {
    const res = await query(`DELETE FROM processed_inbound_emails WHERE is_unmatched = true`);
    return res.rowCount || 0;
  }

  /**
   * Stops background polling
   */
  stopPolling() {
    if (this.pollIntervalTimer) {
      clearInterval(this.pollIntervalTimer);
      this.pollIntervalTimer = null;
    }
  }
}

export const emailInboundService = new EmailInboundService();
