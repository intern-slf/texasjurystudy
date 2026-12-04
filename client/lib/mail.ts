import { randomUUID } from 'crypto';
import { getMailerAuthToken } from '@/lib/mailerAuth';
import { MAILING_ADDRESS } from '@/lib/legal-constants';
import { isHttpUrl } from '@/lib/httpUrl';
import { formatSessionDate } from '@/lib/timezone';

// ---------------------------------------------------------------------------
// Shared email wrapper – provides consistent branded header and footer
//
// Pass `unsubscribeUrl` for campaign (commercial) email. CAN-SPAM requires
// those to say they are a solicitation and to carry a visible unsubscribe link
// and the sender's postal address; the address renders on every email once
// MAILING_ADDRESS is set.
// ---------------------------------------------------------------------------
export function emailWrapper(
  content: string,
  { unsubscribeUrl }: { unsubscribeUrl?: string } = {}
): string {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>
<body style="margin:0;padding:0;background-color:#f4f6f9;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="100%" style="max-width:600px;" cellpadding="0" cellspacing="0" border="0">

          <!-- Header -->
          <tr>
            <td style="background-color:#1e3a8a;border-radius:8px 8px 0 0;padding:28px 36px;text-align:center;">
              <p style="margin:0;font-size:22px;font-weight:700;color:#ffffff;letter-spacing:-0.3px;">Texas Jury Study</p>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="background-color:#ffffff;padding:36px;border-left:1px solid #e2e8f0;border-right:1px solid #e2e8f0;color:#1e293b;line-height:1.7;">
              ${content}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#f8fafc;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 8px 8px;padding:20px 36px;text-align:center;">
              ${unsubscribeUrl ? `<p style="margin:0 0 8px;font-size:12px;color:#475569;line-height:1.6;">This is a solicitation from Texas Jury Study. You are receiving it because you signed up for the Texas Jury Study participant panel. <a href="${unsubscribeUrl}" style="color:#1e3a8a;font-weight:600;text-decoration:underline;">Unsubscribe</a></p>` : ''}
              ${MAILING_ADDRESS ? `<p style="margin:0 0 8px;font-size:12px;color:#475569;line-height:1.6;">${escHtml(MAILING_ADDRESS)}</p>` : ''}
              <p style="margin:0;font-size:11px;color:#cbd5e1;">© ${new Date().getFullYear()} Texas Jury Study. All rights reserved.</p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();
}

// ---------------------------------------------------------------------------
// Transport
//
// Mail is delivered by the `mailer` Cloud Run service (see /mailer), which
// sends through the Gmail API as support@. Nothing here talks SMTP any more:
// the old nodemailer pool existed to stop Gmail's "454-4.7.0 Too many login
// attempts", and a pool is meaningless on autoscaled serverless where every
// cold instance would re-authenticate anyway.
//
// Throughput limiting now lives in two places:
//   - the mailer paces actual Gmail API calls (SENDS_PER_SECOND there), and
//   - MAX_IN_FLIGHT below caps concurrent requests from this process, which is
//     the job nodemailer's `maxConnections: 3` used to do. Without it a
//     500-recipient campaign would open 500 sockets at once.
//
// NOTE: this still does not raise Gmail's daily send cap (~2000 Workspace).
// ---------------------------------------------------------------------------

const MAX_IN_FLIGHT = 3;
const MAX_ATTEMPTS = 3;

let inFlight = 0;
const waiting: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (inFlight < MAX_IN_FLIGHT) {
    inFlight++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
  inFlight++;
}

function releaseSlot(): void {
  inFlight--;
  waiting.shift()?.();
}

export interface EmailAttachment {
  /** Printable ASCII, no quotes: the mailer puts it in a header and refuses anything else. */
  filename: string;
  contentType: string;
  contentBase64: string;
}

export interface SendEmailOptions {
  to: string;
  subject: string;
  html: string;
  attachments?: EmailAttachment[];
}

export interface SendEmailResult {
  id: string;
  threadId: string;
  /**
   * How many attachments the mailer sent. Missing from a mailer deployed
   * before it took attachments, which sends the email without them.
   */
  attachments?: number;
}

interface MailerRequest extends SendEmailOptions {
  // Stable for the lifetime of one logical send, including every retry below,
  // so the mailer can recognise a repeat and decline to deliver twice. A Gmail
  // send is not idempotent and a lost response is indistinguishable from a
  // failed one, so without this a retry means a duplicate email.
  idempotencyKey: string;
}

async function postToMailer(
  body: MailerRequest,
  url: string,
  secret: string
): Promise<SendEmailResult> {
  let lastError: Error = new Error("No send attempt was made.");

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // The mailer is deployed privately, so Cloud Run's IAM check needs a
    // Google-signed token in Authorization. Fetched per attempt because it is
    // cached and cheap, and a retry after a long backoff may need a fresh one.
    // Null means federation isn't configured — fine for a public deployment,
    // where the shared secret alone suffices.
    let googleToken: string | null = null;
    try {
      googleToken = await getMailerAuthToken();
    } catch (error) {
      // A federation misconfiguration is permanent; retrying cannot fix it.
      throw error instanceof Error ? error : new Error(String(error));
    }

    let res: Response;
    try {
      res = await fetch(`${url.replace(/\/$/, "")}/send`, {
        method: "POST",
        headers: {
          // The shared secret lives in its own header: when the service is
          // private, Cloud Run owns Authorization for its IAM check, so a
          // secret placed there would be displaced by the Google token.
          "X-Mailer-Secret": secret,
          "Content-Type": "application/json",
          ...(googleToken
            ? { Authorization: `Bearer ${googleToken}` }
            : {}),
        },
        body: JSON.stringify(body),
        // A Cloud Run cold start plus the mailer's own pacing can take a few
        // seconds; give it room but never hang a request handler forever.
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      // Network-level failure: cold-start timeout, DNS, connection reset, or
      // our own AbortSignal firing. None of these say whether the mailer
      // actually delivered, which is exactly why every attempt carries the same
      // idempotencyKey — the mailer collapses the repeat instead of re-sending.
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
        continue;
      }
      break;
    }

    if (res.ok) {
      return (await res.json()) as SendEmailResult;
    }

    const detail = await res.text();
    lastError = new Error(`mailer responded ${res.status}: ${detail}`);

    // The mailer marks rate limits and upstream faults as retryable; a 400 or
    // 401 is a bug or misconfiguration and will fail identically next time.
    let retryable = res.status === 429 || res.status >= 500;
    try {
      const parsed = JSON.parse(detail) as { retryable?: boolean };
      if (typeof parsed.retryable === "boolean") retryable = parsed.retryable;
    } catch {
      // Non-JSON error body — fall back to the status-based guess above.
    }

    if (!retryable || attempt === MAX_ATTEMPTS) break;
    await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
  }

  throw lastError;
}

export async function sendEmail({
  to,
  subject,
  html,
  attachments,
}: SendEmailOptions): Promise<SendEmailResult> {
  // Trimmed because these are pasted into a dashboard by hand. Stray
  // whitespace makes MAILER_URL an invalid URL, so fetch throws before any
  // request is made — indistinguishable from an auth failure from the outside,
  // and invisible in the Vercel UI.
  const url = process.env.MAILER_URL?.trim();
  const secret = process.env.MAILER_SHARED_SECRET?.trim();

  // Deliberately throws rather than returning quietly. lib/env.ts only runs at
  // build time (it is imported from next.config.ts), so it cannot catch a
  // missing value in a deployed function — swallowing this would mean mail
  // silently stops with nothing in the logs.
  if (!url || !secret) {
    throw new Error(
      "MAILER_URL and MAILER_SHARED_SECRET must be set to send email."
    );
  }

  // Generated once per call, so all MAX_ATTEMPTS share it.
  const idempotencyKey = randomUUID();

  await acquireSlot();
  try {
    const result = await postToMailer(
      { to, subject, html, ...(attachments?.length ? { attachments } : {}), idempotencyKey },
      url,
      secret
    );
    console.log("Email sent: %s", result.id);
    return result;
  } catch (error) {
    console.error(`Error sending email to ${to} via mailer service:`, error);
    throw error;
  } finally {
    releaseSlot();
  }
}

export async function sendRescheduleEmail(
  to: string,
  newDateStr: string,
  role: "participant" | "requestee",
  {
    timeStr,
    caseTimes = [],
    askToConfirm = false,
  }: {
    /** The session's new time, "10:00 AM – 12:00 PM CT", when it could be read. */
    timeStr?: string | null;
    /** A firm's own cases and when each now runs. */
    caseTimes?: { title: string; time: string }[];
    /**
     * Whether the firm's dashboard now asks it to confirm the time. A reschedule
     * clears its answer, but the Confirm button is only on the Approved tab, which
     * leaves out a case already moved to Past and one whose new time has gone by.
     */
    askToConfirm?: boolean;
  } = {},
) {
  const dashboardPath =
    role === "requestee" ? "/dashboard/requestee" : "/dashboard/participant";
  const dateText = formatSessionDate(newDateStr);

  const detailRow = (label: string, value: string) => `
      <tr>
        <td style="padding:12px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#92400e;text-transform:uppercase;letter-spacing:0.08em;">${label}</p>
          <p style="margin:0;font-size:18px;font-weight:700;color:#78350f;">${value}</p>
        </td>
      </tr>`;

  // One case: just its time. Several: each time beside its case's title.
  const caseTimesHtml =
    caseTimes.length === 1
      ? escHtml(caseTimes[0].time)
      : caseTimes.map((c) => `${escHtml(c.title)}: ${escHtml(c.time)}`).join("<br>");

  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#d97706;">Session Rescheduled</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Your Texas Jury Study session has been rescheduled. Please review the new date and time below.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fffbeb;border-left:4px solid #d97706;border-radius:6px;margin:0 0 24px;">
      ${detailRow("New Session Date", escHtml(dateText))}
      ${timeStr ? detailRow("New Session Time", escHtml(timeStr)) : ""}
      ${caseTimes.length ? detailRow(`Your Case Time${caseTimes.length > 1 ? "s" : ""}`, caseTimesHtml) : ""}
    </table>

    <p style="margin:0 0 28px;font-size:14px;color:#64748b;">
      ${role === "participant"
        ? "No action is required — your acceptance remains valid."
        : askToConfirm
          ? "Please confirm the new time on your dashboard."
          : "No action is required — your session details have been updated automatically."}
    </p>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#d97706;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}${dashboardPath}"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Dashboard
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Session Rescheduled – ${dateText}${timeStr ? `, ${timeStr}` : ""} | Texas Jury Study`,
    html,
  });
}

export async function sendSessionCreatedEmail(
  to: string,
  caseTitles: string[],
  sessionDate: string,
  timeStr: string,
  /** When each of `caseTitles` runs, in the same order. */
  caseTimes: string[],
  /** Set for an in-person session so the requestee knows to travel. */
  offline = false,
  /** The venue of an in-person session, when one is saved. */
  location?: string | null,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const caseListHtml = caseTitles
    .map((t) => `<li style="margin:4px 0;font-size:15px;font-weight:600;color:#1e3a8a;">${escHtml(t)}</li>`)
    .join("");

  // One case: just its time. Several: each time beside its case's title.
  const caseTimesHtml =
    caseTimes.length === 1
      ? caseTimes[0]
      : caseTitles.map((t, i) => `${escHtml(t)}: ${caseTimes[i] ?? "TBD"}`).join("<br>");

  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#1e3a8a;">Session Scheduled</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      A study session has been created for your case${caseTitles.length > 1 ? "s" : ""}. Please review the details below.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 16px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 8px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Case${caseTitles.length > 1 ? "s" : ""}</p>
          <ul style="margin:0;padding-left:18px;">${caseListHtml}</ul>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:12px 20px;border-bottom:1px solid #e2e8f0;">
          <p style="margin:0 0 2px;font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.08em;">Session Date</p>
          <p style="margin:0;font-size:15px;font-weight:600;color:#1e293b;">${sessionDateText}</p>
        </td>
      </tr>
      <tr>
        <td style="padding:12px 20px;border-bottom:1px solid #e2e8f0;">
          <p style="margin:0 0 2px;font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.08em;">Session Time</p>
          <p style="margin:0;font-size:15px;font-weight:600;color:#1e293b;">${timeStr}</p>
        </td>
      </tr>
      <tr>
        <td style="padding:12px 20px;border-bottom:1px solid #e2e8f0;">
          <p style="margin:0 0 2px;font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.08em;">Your Case Time${caseTimes.length > 1 ? "s" : ""}</p>
          <p style="margin:0;font-size:15px;font-weight:600;color:#1e293b;">${caseTimesHtml}</p>
        </td>
      </tr>
      <tr>
        <td style="padding:12px 20px;">
          <p style="margin:0 0 2px;font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.08em;">Format</p>
          <p style="margin:0;font-size:15px;font-weight:600;color:#1e293b;">${offline ? "In-Person" : "Online (Zoom)"}</p>
        </td>
      </tr>
    </table>

    ${offline && location ? `
    <p style="margin:0 0 12px;font-size:14px;color:#166534;">
      This is an <strong>in-person</strong> focus group, held at:
    </p>
    ${venueAddressBlock(location)}` : offline ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0;font-size:14px;color:#166534;">
            This is an <strong>in-person</strong> focus group. We will send you the venue address before the session date.
          </p>
        </td>
      </tr>
    </table>` : ''}

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/requestee?tab=approved"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View Session Details
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Session Scheduled: ${caseTitles.join(", ")} | Texas Jury Study`,
    html,
  });
}

export async function sendSessionCompletedEmail(
  to: string,
  caseTitles: string[],
  sessionDate: string,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const caseListHtml = caseTitles
    .map((t) => `<li style="margin:4px 0;font-size:15px;font-weight:600;color:#1e3a8a;">${escHtml(t)}</li>`)
    .join("");

  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#15803d;">Session Completed</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Thank you for being a part of the Texas Jury Study. Your session has been successfully completed.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 16px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 8px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Case${caseTitles.length > 1 ? "s" : ""}</p>
          <ul style="margin:0;padding-left:18px;">${caseListHtml}</ul>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">Session Date</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#15803d;">${sessionDateText}</p>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;border-left:4px solid #94a3b8;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0;font-size:14px;color:#475569;">
            Your <strong>transcripts and video of the session</strong> can be requested from your <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/requestee" style="color:#2563eb;text-decoration:underline;">Requestee Dashboard</a>. You'll be notified when they're ready for download.
          </p>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Session Completed: ${caseTitles.join(", ")} | Texas Jury Study`,
    html,
  });
}

export async function sendProfileUpdatedEmail(
  to: string,
  firstName: string,
  changedFields: string[]
) {
  const fieldListHtml = changedFields
    .map((f) => `<li style="margin:4px 0;font-size:14px;color:#1e293b;">${f}</li>`)
    .join("");

  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#1e3a8a;">Profile Updated</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${firstName}, an administrator has updated your participant profile.
    </p>

    ${changedFields.length > 0 ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 8px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Fields Updated</p>
          <ul style="margin:0;padding-left:18px;">${fieldListHtml}</ul>
        </td>
      </tr>
    </table>
    ` : ""}

    <p style="margin:0 0 28px;font-size:14px;color:#64748b;">
      If you believe any of these changes are incorrect, please contact us.
    </p>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/participant"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Profile
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: "Your Profile Has Been Updated | Texas Jury Study",
    html,
  });
}

export async function sendPresenceConfirmedEmail(
  to: string,
  firstName: string,
  sessionDate: string,
  timeStr: string,
  /** In-person sessions require travel, so say so rather than implying Zoom. */
  offline = false,
  /** The venue of an in-person session, when one is saved. */
  location?: string | null,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#15803d;">Presence Confirmed</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${firstName}, we have confirmed your presence for the upcoming Texas Jury Study session. Please review the details below.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 16px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">Session Date</p>
          <p style="margin:0;font-size:20px;font-weight:700;color:#15803d;">${sessionDateText}</p>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;border-left:4px solid #94a3b8;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:0.08em;">Session Time</p>
          <p style="margin:0;font-size:16px;font-weight:600;color:#1e293b;">${timeStr}</p>
        </td>
      </tr>
    </table>

    ${offline && location ? `
    <p style="margin:0 0 12px;font-size:14px;color:#166534;">
      This session is held <strong>in person</strong> at the venue below &mdash; please plan your travel and bring your <strong>Texas State ID</strong>.
    </p>
    ${venueAddressBlock(location)}` : offline ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0;font-size:14px;color:#166534;">
            This session is held <strong>in person</strong>. We will send you the full address before the session date — please plan your travel and bring your <strong>Texas State ID</strong>.
          </p>
        </td>
      </tr>
    </table>` : ''}

    <p style="margin:0 0 28px;font-size:14px;color:#64748b;">
      We look forward to seeing you. If you have any questions, please feel free to contact us.
    </p>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/participant"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Dashboard
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Your Presence Has Been Confirmed – ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

export async function sendPresenceDeclinedEmail(
  to: string,
  firstName: string,
  sessionDate: string,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#dc2626;">Session Invitation Declined</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${firstName}, we wanted to let you know that your attendance for the upcoming Texas Jury Study session has been marked as declined on your behalf.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef2f2;border-left:4px solid #dc2626;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#991b1b;text-transform:uppercase;letter-spacing:0.08em;">Session Date</p>
          <p style="margin:0;font-size:20px;font-weight:700;color:#dc2626;">${sessionDateText}</p>
        </td>
      </tr>
    </table>

    <p style="margin:0 0 28px;font-size:14px;color:#64748b;">
      If you believe this was a mistake or have any questions, please contact us as soon as possible.
    </p>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/participant"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Dashboard
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Session Invitation Declined – ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

export async function sendApprovalEmail(
  to: string,
  caseTitle: string,
  payment?: {
    plan: "deposit" | "full" | "scheduled";
    depositCents: number;
    balanceCents: number;
    totalCents: number;
    /** Online payment is off until Stripe is configured; then it's check only. */
    payOnline: boolean;
  }
) {
  const money = (cents: number) =>
    new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
  const schedule = payment
    ? payment.plan === "deposit"
      ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 28px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0 0 4px;font-size:14px;color:#1e3a8a;"><strong>30% deposit due now:</strong> ${money(payment.depositCents)}</p>
          <p style="margin:0;font-size:14px;color:#1e3a8a;"><strong>Balance due on the day of your focus group:</strong> ${money(payment.balanceCents)}</p>
        </td>
      </tr>
    </table>
    <p style="margin:0 0 28px;font-size:14px;color:#475569;">
      ${
        payment.payOnline
          ? `You can pay the deposit online from your invoice, or pay the full ${money(payment.totalCents)} up front if you prefer.`
          : `You can pay the deposit by check — the details are on your invoice — or pay the full ${money(payment.totalCents)} up front if you prefer.`
      }
    </p>`
      : payment.plan === "full"
        ? `
    <p style="margin:0 0 28px;font-size:14px;color:#475569;">
      ${
        payment.payOnline
          ? `Your invoice of <strong>${money(payment.totalCents)}</strong> is ready to pay online from your case page.`
          : `Your invoice of <strong>${money(payment.totalCents)}</strong> is ready on your case page; the details for paying by check are on it.`
      }
    </p>`
        : ""
    : "";
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#15803d;">Case Approved</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      We are pleased to inform you that your case has been reviewed and approved by the program administrator.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 20px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Approved Case</p>
          <p style="margin:0;font-size:18px;font-weight:700;color:#1e3a8a;">${escHtml(caseTitle)}</p>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 28px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0;font-size:14px;color:#15803d;">
            You will receive a follow-up notification once a study session has been scheduled for this case.
          </p>
        </td>
      </tr>
    </table>
    ${schedule}

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/requestee?tab=approved"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View Approved Cases
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Case Approved: ${caseTitle} | Texas Jury Study`,
    html,
  });
}

export async function sendInviteAcceptedConfirmationEmail(
  to: string,
  sessionDate: string,
  timeStr: string,
  /** In-person sessions promise an address, not a meeting link. */
  offline = false,
  /** The venue of an in-person session, when one is saved. */
  location?: string | null,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#15803d;">Thank You for Accepting!</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Thank you for accepting your invitation to the Texas Jury Study. We're excited to have you join us!
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 16px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">Scheduled Date</p>
          <p style="margin:0;font-size:20px;font-weight:700;color:#15803d;">${sessionDateText}</p>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;border-left:4px solid #94a3b8;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:0.08em;">Scheduled Time</p>
          <p style="margin:0;font-size:16px;font-weight:600;color:#1e293b;">${timeStr}</p>
        </td>
      </tr>
    </table>

    ${offline && location ? `
    <p style="margin:0 0 12px;font-size:14px;color:#166534;">
      This is an <strong>in-person session</strong> &mdash; you will be attending at the venue below, not over Zoom. Please plan your travel.
    </p>
    ${venueAddressBlock(location)}` : offline ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 28px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0 0 6px;font-size:14px;color:#166534;">
            This is an <strong>in-person session</strong> — you will be attending in a room, not over Zoom.
          </p>
          <p style="margin:0;font-size:14px;color:#166534;">
            We will send you the <strong>full address</strong> before the session. Please keep an eye on your inbox closer to the date and plan your travel.
          </p>
        </td>
      </tr>
    </table>` : `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 28px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0;font-size:14px;color:#1e40af;">
            We will send you the <strong>meeting link</strong> for your session soon. Please keep an eye on your inbox closer to the date.
          </p>
        </td>
      </tr>
    </table>`}

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/participant"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Dashboard
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Thank You for Accepting – ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

export async function sendInviteDeclinedConfirmationEmail(to: string) {
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#475569;">Thank You for Responding</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      We have recorded your response. We completely understand and appreciate you letting us know.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;border-left:4px solid #94a3b8;border-radius:6px;margin:0 0 28px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0;font-size:14px;color:#475569;">
            We hope to see you at a future session. We will send you an invitation when another opportunity becomes available that matches your profile.
          </p>
        </td>
      </tr>
    </table>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/participant"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Dashboard
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: "Thank You for Responding | Texas Jury Study",
    html,
  });
}

export async function sendRejectionEmail(to: string, caseTitle: string, reason: string) {
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#dc2626;">Case Rejected</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      We regret to inform you that your case has been reviewed and was not approved by the program administrator.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef2f2;border-left:4px solid #dc2626;border-radius:6px;margin:0 0 16px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#991b1b;text-transform:uppercase;letter-spacing:0.08em;">Case</p>
          <p style="margin:0;font-size:18px;font-weight:700;color:#991b1b;">${escHtml(caseTitle)}</p>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef2f2;border-left:4px solid #f87171;border-radius:6px;margin:0 0 28px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#991b1b;text-transform:uppercase;letter-spacing:0.08em;">Reason for Rejection</p>
          <p style="margin:0;font-size:14px;color:#1e293b;line-height:1.6;">${escHtml(reason)}</p>
        </td>
      </tr>
    </table>

    <p style="margin:0 0 28px;font-size:14px;color:#64748b;">
      If you have any questions or would like to discuss this further, please feel free to contact us.
    </p>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/requestee"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Dashboard
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Case Rejected: ${caseTitle} | Texas Jury Study`,
    html,
  });
}

export async function sendSessionFullEmail(
  to: string,
  firstName: string,
  sessionDate: string,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#1e3a8a;">Session Update</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${firstName}, thank you for your interest in the Texas Jury Study. We wanted to let you know that the session scheduled for <strong>${sessionDateText}</strong> has reached its participant capacity and is now full.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Session Date</p>
          <p style="margin:0;font-size:20px;font-weight:700;color:#1e3a8a;">${sessionDateText}</p>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 28px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0;font-size:14px;color:#15803d;">
            Please don't worry — you will be considered for the next available session that matches your profile. We appreciate your willingness to participate and will reach out again soon.
          </p>
        </td>
      </tr>
    </table>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/participant"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Dashboard
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Session Full – You'll Be Considered for the Next Session | Texas Jury Study`,
    html,
  });
}

/**
 * The connection rule for an online session, in the team's own words. It goes in
 * the Zoom link email and in the online invitation (lib/participant/invite.ts), so
 * people know it before they accept, not just when the link arrives. Kept in one
 * place so the two can't drift apart. Not in the waitlist emails: waitlisters hold
 * in the waiting room on their own terms and are paid for waiting.
 */
export const ZOOM_CONNECTION_NOTICE =
  `To participate in this Zoom session, you must have a <strong>stable Wi-Fi connection</strong>, and your <strong>camera and audio must be turned on throughout</strong>. If you are unable to establish a reliable connection <strong>within the first 15 minutes</strong>, you will be removed from the session to avoid disrupting the presenters and other participants. You will then be considered for the next focus group.`;

export async function sendZoomLinkEmail(
  to: string,
  firstName: string,
  sessionDate: string,
  zoomLink: string,
  timeStr?: string,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#1e3a8a;">Your Zoom Link is Ready</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${firstName}, your session is coming up. Use the link below to join the Texas Jury Study session on <strong>${sessionDateText}</strong>.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;border-bottom:1px solid #bfdbfe;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Session Date</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#1e3a8a;">${sessionDateText}</p>
        </td>
      </tr>
      ${timeStr ? `
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Session Time</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#1e3a8a;">${timeStr}</p>
        </td>
      </tr>` : ''}
    </table>

    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${zoomLink}"
             style="display:inline-block;padding:14px 32px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:6px;">
            Join Zoom Meeting
          </a>
        </td>
      </tr>
    </table>

    <p style="margin:0 0 24px;font-size:13px;color:#64748b;">
      Or copy this link into your browser:<br/>
      <span style="color:#2563eb;word-break:break-all;">${zoomLink}</span>
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef9c3;border-left:4px solid #ca8a04;border-radius:6px;margin:0 0 8px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 8px;font-size:11px;font-weight:700;color:#854d0e;text-transform:uppercase;letter-spacing:0.08em;">Required to Participate &amp; Get Paid</p>
          <p style="margin:0 0 10px;font-size:14px;color:#854d0e;">
            Please join from a <strong>computer (desktop or laptop)</strong> with a <strong>working camera</strong> and <strong>working audio</strong> (microphone and speakers or headphones).
          </p>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 10px;">
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; Camera must stay on for the entire session</td></tr>
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; Microphone and speakers must work so you can be heard and hear others</td></tr>
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; Test your camera and audio in Zoom <strong>before</strong> the session starts</td></tr>
            <tr><td style="padding:0;font-size:14px;color:#854d0e;">&bull;&nbsp; Join on time from a quiet place</td></tr>
          </table>
          <p style="margin:0 0 10px;font-size:14px;color:#854d0e;">
            ${ZOOM_CONNECTION_NOTICE}
          </p>
          <p style="margin:0;font-size:14px;font-weight:700;color:#854d0e;">
            If you cannot join from a computer with working camera and audio, you will lose your spot in the session and will not receive payment.
          </p>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Zoom Link for Your Session on ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

/* =========================
   IN-PERSON SESSION EMAILS

   The offline counterparts to the Zoom templates. Deliberately separate rather
   than a branch inside them: almost every instruction differs. There is no link
   to click and no camera to test — instead there is an address to travel to, a
   time to arrive by, and a Texas State ID to bring for check-in. Both formats
   do have a waitlist, but on different terms (see lib/participant/waitlist).
   Mixing the two into
   one template is how someone ends up being told to test their microphone before
   driving to a conference room.
========================= */

/** Google Maps deep link built from the address — no extra column to maintain. */
function mapsUrl(location: string): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location)}`;
}

/** Address block shared by the participant and requestee in-person templates. */
function locationCard(location: string, sessionDate: string, timeStr?: string): string {
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;border-bottom:1px solid #bbf7d0;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">Where</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#15803d;white-space:pre-line;">${escHtml(location)}</p>
        </td>
      </tr>
      <tr>
        <td style="padding:16px 20px;${timeStr ? "border-bottom:1px solid #bbf7d0;" : ""}">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">Session Date</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#15803d;">${sessionDate}</p>
        </td>
      </tr>
      ${timeStr ? `
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">Session Time</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#15803d;">${timeStr}</p>
        </td>
      </tr>` : ''}
    </table>`;
}

/**
 * The venue on its own, for the emails where the date and time are already laid
 * out elsewhere — above all the invitation, which has to say where before anyone
 * is asked to accept. The address is admin-typed free text, so it is escaped,
 * and it is often several lines, so the line breaks are kept.
 */
export function venueAddressBlock(location: string): string {
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">Where</p>
          <p style="margin:0 0 10px;font-size:16px;font-weight:700;color:#15803d;white-space:pre-line;">${escHtml(location)}</p>
          <a href="${mapsUrl(location)}" style="font-size:13px;font-weight:600;color:#15803d;text-decoration:underline;">Get directions</a>
        </td>
      </tr>
    </table>`;
}

/**
 * The in-person counterpart to `sendZoomLinkEmail`: an address instead of a
 * link, sent to everyone holding a seat on an offline session.
 */
export async function sendSessionLocationEmail(
  to: string,
  firstName: string,
  sessionDate: string,
  location: string,
  timeStr?: string,
  hourlyRate?: string,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#15803d;">Your Session Location</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${escHtml(firstName)}, your Texas Jury Study session on <strong>${sessionDateText}</strong> is being held <strong>in person</strong>. The address is below — please plan your travel now.
    </p>

    ${locationCard(location, sessionDateText, timeStr)}

    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
      <tr>
        <td style="border-radius:6px;background-color:#16a34a;">
          <a href="${mapsUrl(location)}"
             style="display:inline-block;padding:14px 32px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:6px;">
            Get Directions
          </a>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef9c3;border-left:4px solid #ca8a04;border-radius:6px;margin:0 0 8px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 8px;font-size:11px;font-weight:700;color:#854d0e;text-transform:uppercase;letter-spacing:0.08em;">Required to Participate &amp; Get Paid</p>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 10px;">
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; Arrive <strong>15 minutes early</strong> so check-in does not delay the session</td></tr>
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; Bring your <strong>Texas State ID</strong> &mdash; we check it at the door</td></tr>
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; Stay for the <strong>entire session</strong> — payment covers the full scheduled length</td></tr>
            <tr><td style="padding:0;font-size:14px;color:#854d0e;">&bull;&nbsp; If something changes and you cannot attend, tell us <strong>as early as you can</strong></td></tr>
          </table>
          <p style="margin:0;font-size:14px;font-weight:700;color:#854d0e;">
            Seats are held for you by name. Arriving late or not at all means you cannot take part and will not be paid.
          </p>
        </td>
      </tr>
    </table>

    ${hourlyRate ? `
    <p style="margin:16px 0 0;font-size:13px;color:#64748b;">
      In-person sessions are paid <strong>${hourlyRate} per hour</strong> for the full scheduled session length.
    </p>` : ''}
  `);

  await sendEmail({
    to,
    subject: `Location for Your In-Person Session on ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

/* =========================
   WAITLIST EMAILS

   A waitlister accepted after the session filled up. They hold a reserve slot
   and are admitted only if a seat opens — online by waiting in the Zoom waiting
   room, in person by holding on site. The five templates below cover the whole
   arc: landing on the waitlist, the joining details with hold instructions (a
   Zoom link OR a venue address — sendWaitlistZoomLinkEmail and
   sendWaitlistLocationEmail), being called in, and being thanked for waiting.
   Kept separate from the seated-participant templates so the terms are never
   implied to someone who does not have a seat.
========================= */

export async function sendWaitlistConfirmationEmail(
  to: string,
  firstName: string,
  sessionDate: string,
  holdMinutes: number,
  hourlyRate: string,
  waitFee: string,
  timeStr?: string,
  /** In-person reserve slots are held at the venue, not in a Zoom waiting room. */
  offline = false,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#1e3a8a;">You're on the Waitlist</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${escHtml(firstName)}, thank you for accepting. This session had already reached its participant capacity, so you have been placed on the <strong>waitlist</strong> for <strong>${sessionDateText}</strong>. Waitlist spots are paid — please read how it works below.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;${timeStr ? "border-bottom:1px solid #bfdbfe;" : ""}">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Session Date</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#1e3a8a;">${sessionDateText}</p>
        </td>
      </tr>
      ${timeStr ? `
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Session Time</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#1e3a8a;">${timeStr}</p>
        </td>
      </tr>` : ''}
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef9c3;border-left:4px solid #ca8a04;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 10px;font-size:11px;font-weight:700;color:#854d0e;text-transform:uppercase;letter-spacing:0.08em;">How the Waitlist Works</p>
          <table role="presentation" cellpadding="0" cellspacing="0">
            ${offline
              ? `<tr><td style="padding:0 0 8px;font-size:14px;color:#854d0e;">&bull;&nbsp; Come to the venue and check in <strong>15 minutes before</strong> the start time, exactly like a confirmed participant.</td></tr>
            <tr><td style="padding:0 0 8px;font-size:14px;color:#854d0e;">&bull;&nbsp; You will wait on site for up to <strong>${holdMinutes} minutes</strong>.</td></tr>`
              : `<tr><td style="padding:0 0 8px;font-size:14px;color:#854d0e;">&bull;&nbsp; Join the Zoom meeting at the session start time, exactly like a confirmed participant.</td></tr>
            <tr><td style="padding:0 0 8px;font-size:14px;color:#854d0e;">&bull;&nbsp; You will be held in the Zoom waiting room for up to <strong>${holdMinutes} minutes</strong>.</td></tr>`}
            <tr><td style="padding:0 0 8px;font-size:14px;color:#854d0e;">&bull;&nbsp; If a confirmed participant does not show up, you will be admitted and take part in the full session.</td></tr>
            <tr><td style="padding:0;font-size:14px;color:#854d0e;">&bull;&nbsp; If no spot opens within ${holdMinutes} minutes, you are free to leave.</td></tr>
          </table>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 28px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 10px;font-size:11px;font-weight:700;color:#15803d;text-transform:uppercase;letter-spacing:0.08em;">What You Are Paid</p>
          <p style="margin:0 0 8px;font-size:14px;color:#15803d;">
            <strong>If you are called into the session:</strong> the standard rate of <strong>${hourlyRate} per hour</strong> for the full session length — the same as any confirmed participant.
          </p>
          <p style="margin:0;font-size:14px;color:#15803d;">
            <strong>If you wait the full ${holdMinutes} minutes and are not called in:</strong> <strong>${waitFee}</strong> for holding the slot.
          </p>
        </td>
      </tr>
    </table>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/participant"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Dashboard
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `You're on the Waitlist for ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

export async function sendWaitlistZoomLinkEmail(
  to: string,
  firstName: string,
  sessionDate: string,
  zoomLink: string,
  holdMinutes: number,
  hourlyRate: string,
  waitFee: string,
  timeStr?: string,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#1e3a8a;">Your Waitlist Zoom Link</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${escHtml(firstName)}, you are on the <strong>waitlist</strong> for the session on <strong>${sessionDateText}</strong>. Use the link below to join at the start time and wait to be admitted.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;${timeStr ? "border-bottom:1px solid #bfdbfe;" : ""}">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Session Date</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#1e3a8a;">${sessionDateText}</p>
        </td>
      </tr>
      ${timeStr ? `
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Session Time</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#1e3a8a;">${timeStr}</p>
        </td>
      </tr>` : ''}
    </table>

    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${zoomLink}"
             style="display:inline-block;padding:14px 32px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:6px;">
            Join Zoom Meeting
          </a>
        </td>
      </tr>
    </table>

    <p style="margin:0 0 24px;font-size:13px;color:#64748b;">
      Or copy this link into your browser:<br/>
      <span style="color:#2563eb;word-break:break-all;">${zoomLink}</span>
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef9c3;border-left:4px solid #ca8a04;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 10px;font-size:11px;font-weight:700;color:#854d0e;text-transform:uppercase;letter-spacing:0.08em;">As a Waitlist Participant</p>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 10px;">
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; Join at the start time and stay in the waiting room — do not leave early.</td></tr>
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; You will be admitted only if a confirmed participant does not show up.</td></tr>
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; If you have not been admitted after <strong>${holdMinutes} minutes</strong>, you may leave — you will still be paid <strong>${waitFee}</strong> for waiting.</td></tr>
            <tr><td style="padding:0;font-size:14px;color:#854d0e;">&bull;&nbsp; If you are admitted, you are paid the full rate of <strong>${hourlyRate} per hour</strong> for the session.</td></tr>
          </table>
          <p style="margin:0;font-size:14px;font-weight:700;color:#854d0e;">
            Join from a computer with a working camera and audio. If you are admitted without them, you cannot take part and will not receive the session payment.
          </p>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Waitlist Zoom Link for ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

/**
 * The in-person counterpart to `sendWaitlistZoomLinkEmail`: the venue address
 * plus the hold rules, for someone holding a reserve slot at an offline session.
 * Separate template rather than a branch — a waitlister who is told to "stay in
 * the waiting room" when they are meant to drive to a building is the exact
 * failure this whole split exists to prevent.
 */
export async function sendWaitlistLocationEmail(
  to: string,
  firstName: string,
  sessionDate: string,
  location: string,
  holdMinutes: number,
  hourlyRate: string,
  waitFee: string,
  timeStr?: string,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#15803d;">Your Waitlist Details &amp; Location</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${escHtml(firstName)}, you are holding a <strong>waitlist spot</strong> for the in-person session on <strong>${sessionDateText}</strong>. The address is below &mdash; please read the hold rules before you travel.
    </p>

    ${locationCard(location, sessionDateText, timeStr)}

    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
      <tr>
        <td style="border-radius:6px;background-color:#16a34a;">
          <a href="${mapsUrl(location)}"
             style="display:inline-block;padding:14px 32px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:6px;">
            Get Directions
          </a>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef9c3;border-left:4px solid #ca8a04;border-radius:6px;margin:0 0 8px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 8px;font-size:11px;font-weight:700;color:#854d0e;text-transform:uppercase;letter-spacing:0.08em;">How Your Waitlist Spot Works</p>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 10px;">
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; Arrive and check in <strong>15 minutes before</strong> the start time</td></tr>
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; Bring your <strong>Texas State ID</strong> &mdash; we check it at the door</td></tr>
            <tr><td style="padding:0 0 6px;font-size:14px;color:#854d0e;">&bull;&nbsp; Wait on site for up to <strong>${holdMinutes} minutes</strong> &mdash; do not leave early</td></tr>
            <tr><td style="padding:0;font-size:14px;color:#854d0e;">&bull;&nbsp; You take part <strong>only</strong> if a confirmed participant does not show up</td></tr>
          </table>
          <p style="margin:0 0 6px;font-size:14px;color:#854d0e;">
            <strong>Called in:</strong> ${hourlyRate} per hour for the full session length.
          </p>
          <p style="margin:0;font-size:14px;color:#854d0e;">
            <strong>Not called in:</strong> ${waitFee} for holding the slot the full ${holdMinutes} minutes. You are paid for waiting either way.
          </p>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Waitlist Details for Your In-Person Session on ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

export async function sendWaitlistCalledInEmail(
  to: string,
  firstName: string,
  sessionDate: string,
  payoutAmount: string,
  hourlyRate: string,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#15803d;">You're In — Thank You for Waiting</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${escHtml(firstName)}, a spot opened in the session on <strong>${sessionDateText}</strong> and you were called in from the waitlist. You are now a full participant in that session.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#15803d;text-transform:uppercase;letter-spacing:0.08em;">Your Payment for This Session</p>
          <p style="margin:0 0 6px;font-size:24px;font-weight:700;color:#15803d;">${payoutAmount}</p>
          <p style="margin:0;font-size:13px;color:#15803d;">
            The standard rate of ${hourlyRate} per hour for the full session length — the waitlist waiting fee no longer applies.
          </p>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 28px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0;font-size:14px;color:#1e40af;">
            <strong>About your payment:</strong> it is sent to the PayPal username on your profile. PayPal treats it as a &ldquo;service&rdquo; payment and takes a processing fee, so the amount that reaches you is about <strong>$2 to $3 less</strong>. That fee is PayPal&rsquo;s, not ours.
          </p>
        </td>
      </tr>
    </table>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/participant"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Dashboard
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `You Were Called Into the Session on ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

export async function sendWaitlistWaitedOutEmail(
  to: string,
  firstName: string,
  sessionDate: string,
  waitFee: string,
  holdMinutes: number,
  /** They held at the venue rather than in a Zoom waiting room. */
  offline = false,
) {
  const sessionDateText = formatSessionDate(sessionDate);
  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#1e3a8a;">Thank You for Waiting</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Hi ${escHtml(firstName)}, every confirmed participant showed up for the session on <strong>${sessionDateText}</strong>, so no spot opened and you were not called in. Thank you for holding your waitlist slot — that reliability is exactly what makes the waitlist work.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#15803d;text-transform:uppercase;letter-spacing:0.08em;">Your Waiting Payment</p>
          <p style="margin:0 0 6px;font-size:24px;font-weight:700;color:#15803d;">${waitFee}</p>
          <p style="margin:0;font-size:13px;color:#15803d;">
            For holding the waitlist slot for the full ${holdMinutes} minutes${offline ? " at the venue" : ""}.
          </p>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 28px;">
      <tr>
        <td style="padding:14px 20px;">
          <p style="margin:0;font-size:14px;color:#1e40af;">
            Payment is sent to the PayPal username on your profile, and you remain fully eligible for upcoming sessions — waiting does not use up your turn.
          </p>
        </td>
      </tr>
    </table>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${process.env.NEXT_PUBLIC_APP_URL}/dashboard/participant"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            View My Dashboard
          </a>
        </td>
      </tr>
    </table>
  `);

  await sendEmail({
    to,
    subject: `Thank You for Waiting — Session on ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

// Escape user-supplied text before interpolating into the email HTML (and the
// pages the email links land on). String() so a column that comes back as a
// number or boolean is shown rather than thrown on.
export function escHtml(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// A link for an http(s) URL, and escaped plain text for anything else (javascript:,
// data:, a bare word), so a link typed by a firm can't run script or break out of
// the attribute. Both the URL and the text are escaped.
function linkOrText(url: string, style: string, text: string = url): string {
  return isHttpUrl(url)
    ? `<a href="${escHtml(url)}" style="${style}">${escHtml(text)}</a>`
    : escHtml(text);
}

export interface PresenterCaseInfo {
  title: string;
  description?: string | null;
  documents: { name: string; url: string }[];
  driveUrls: string[];
}

export interface PresenterParticipantInfo {
  first_name: string;
  last_name: string;
  email: string;
  city?: string;
  county?: string;
  state?: string;
  gender?: string;
  race?: string;
  age?: number | null;
  marital_status?: string;
  political_affiliation?: string;
  education_level?: string;
  currently_employed?: string;
  family_income?: string;
  served_on_jury?: string;
  has_children?: string;
}

export async function sendPresenterInfoEmail(
  to: string,
  sessionDate: string,
  zoomLink: string | null,
  cases: PresenterCaseInfo[],
  participants: PresenterParticipantInfo[],
  /**
   * Set for an in-person session, in which case it replaces the Zoom block
   * entirely — an offline session has an address and no link, and showing a
   * "no Zoom link yet" warning for one would read as a missing step.
   */
  offline?: { location: string | null },
) {
  const sessionDateText = formatSessionDate(sessionDate);
  // How the requestee gets to their own session: a Zoom link, or an address.
  const zoomHtml = offline
    ? offline.location
      ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">In-Person Location</p>
          <p style="margin:0 0 8px;font-size:15px;font-weight:600;color:#15803d;white-space:pre-line;">${escHtml(offline.location)}</p>
          <a href="${mapsUrl(offline.location)}" style="font-size:14px;font-weight:600;color:#15803d;">Get Directions →</a>
        </td>
      </tr>
    </table>`
      : `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef9c3;border-left:4px solid #ca8a04;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0;font-size:14px;color:#854d0e;">This is an <strong>in-person</strong> session. The location has not been set yet.</p>
        </td>
      </tr>
    </table>`
    : zoomLink
    ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Zoom Meeting Link</p>
          ${linkOrText(zoomLink, "margin:0;font-size:15px;font-weight:600;color:#2563eb;word-break:break-all;")}
        </td>
      </tr>
    </table>`
    : `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef9c3;border-left:4px solid #ca8a04;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0;font-size:14px;color:#854d0e;">Zoom link has not been set for this session yet.</p>
        </td>
      </tr>
    </table>`;

  // Cases section — one card per case: name, description, documents, drive links.
  // Everything in a card comes from the firm (the title, description, file names
  // and Drive links), and this email goes to whichever address the admin types, so
  // every value is escaped and only http(s) links are links.
  let casesHtml = "";
  if (cases.length > 0) {
    const caseCards = cases
      .map((c) => {
        const descHtml =
          c.description && c.description.trim()
            ? `<p style="margin:4px 0 10px;font-size:14px;color:#334155;line-height:1.6;">${escHtml(c.description)}</p>`
            : "";

        const docItems = c.documents
          .map(
            (doc) =>
              `<li style="margin:4px 0;">${linkOrText(doc.url, "font-size:14px;color:#2563eb;word-break:break-all;", doc.name)}</li>`,
          )
          .join("");
        const docsHtml =
          c.documents.length > 0
            ? `<p style="margin:8px 0 4px;font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">Documents</p><ul style="margin:0;padding-left:18px;">${docItems}</ul>`
            : "";

        const driveItems = c.driveUrls
          .map(
            (u) =>
              `<li style="margin:4px 0;">${linkOrText(u, "font-size:14px;color:#2563eb;word-break:break-all;")}</li>`,
          )
          .join("");
        const caseDriveHtml =
          c.driveUrls.length > 0
            ? `<p style="margin:8px 0 4px;font-size:11px;font-weight:700;color:#166534;text-transform:uppercase;letter-spacing:0.08em;">Google Drive Links</p><ul style="margin:0;padding-left:18px;">${driveItems}</ul>`
            : "";

        return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f0fdf4;border-left:4px solid #16a34a;border-radius:6px;margin:0 0 16px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 4px;font-size:15px;font-weight:700;color:#166534;">${escHtml(c.title)}</p>
          ${descHtml}
          ${docsHtml}
          ${caseDriveHtml}
        </td>
      </tr>
    </table>`;
      })
      .join("");

    casesHtml = `
    <p style="margin:0 0 8px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Cases in this Session (${cases.length})</p>
    ${caseCards}`;
  } else {
    casesHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef9c3;border-left:4px solid #ca8a04;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0;font-size:14px;color:#854d0e;">No cases are attached to this session yet.</p>
        </td>
      </tr>
    </table>`;
  }

  // Participants table. Participants write these fields themselves, so they are
  // escaped too.
  let participantsHtml = "";
  if (participants.length > 0) {
    const rows = participants
      .map(
        (p, i) => `
      <tr style="background-color:${i % 2 === 0 ? "#ffffff" : "#f8fafc"};">
        <td style="padding:8px 12px;font-size:13px;color:#1e293b;border-bottom:1px solid #e2e8f0;">${escHtml(p.first_name)} ${escHtml(p.last_name)}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.email)}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${p.age ?? "N/A"}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.gender || "N/A")}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.race || "N/A")}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.city || "N/A")}, ${escHtml(p.county)}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.political_affiliation || "N/A")}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.education_level || "N/A")}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.marital_status || "N/A")}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.currently_employed || "N/A")}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.family_income || "N/A")}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.served_on_jury || "N/A")}</td>
        <td style="padding:8px 12px;font-size:13px;color:#475569;border-bottom:1px solid #e2e8f0;">${escHtml(p.has_children || "N/A")}</td>
      </tr>`
      )
      .join("");

    participantsHtml = `
    <p style="margin:0 0 8px;font-size:11px;font-weight:700;color:#1e40af;text-transform:uppercase;letter-spacing:0.08em;">Accepted Participants (${participants.length})</p>
    <div style="overflow-x:auto;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:6px;border-collapse:collapse;margin:0 0 24px;">
        <tr style="background-color:#1e3a8a;">
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Name</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Email</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Age</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Gender</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Race</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Location</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Political</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Education</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Marital</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Employed</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Income</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Jury</th>
          <th style="padding:10px 12px;font-size:11px;font-weight:700;color:#ffffff;text-align:left;text-transform:uppercase;letter-spacing:0.05em;">Children</th>
        </tr>
        ${rows}
      </table>
    </div>`;
  } else {
    participantsHtml = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fef9c3;border-left:4px solid #ca8a04;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0;font-size:14px;color:#854d0e;">No participants have accepted this session yet.</p>
        </td>
      </tr>
    </table>`;
  }

  const html = emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#1e3a8a;">Session Information for Presenter</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      You have been notified about the Texas Jury Study session on <strong>${sessionDateText}</strong>. Below you will find all the details you need.
    </p>

    ${zoomHtml}
    ${casesHtml}
    ${participantsHtml}
  `);

  await sendEmail({
    to,
    subject: `Session Details: ${sessionDateText} | Texas Jury Study`,
    html,
  });
}

// ---------------------------------------------------------------------------
// Reactivation campaign — "Are you still interested?" email
// Two HMAC-signed CTAs: a green Yes button and a red No button.
// This is commercial email under CAN-SPAM, so it also carries an Unsubscribe
// link in the footer, plus the postal address once MAILING_ADDRESS is set.
// ---------------------------------------------------------------------------
export async function sendReactivationEmail(opts: {
  to: string;
  firstName: string | null;
  yesUrl: string;
  noUrl: string;
  profileEditUrl: string;
  unsubscribeUrl: string;
}) {
  const { to, firstName, yesUrl, noUrl, profileEditUrl, unsubscribeUrl } = opts;
  const salutation = firstName ? `Dear ${firstName},` : "Dear Participant,";

  const html = emailWrapper(`
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:700;color:#1e3a8a;line-height:1.3;">
      Are you still interested in participating?
    </h2>

    <p style="margin:0 0 16px;font-size:15px;color:#1e293b;line-height:1.7;">
      ${salutation}
    </p>
    <p style="margin:0 0 16px;font-size:15px;color:#475569;line-height:1.7;">
      Thank you for your past interest in the <strong>Texas Jury Study</strong>.
      We have recently launched our new website and are writing to confirm whether
      you would still like to remain a member of our paid focus group panel.
    </p>
    <p style="margin:0 0 24px;font-size:15px;color:#475569;line-height:1.7;">
      Please select one of the options below to record your response.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr>
        <td align="center" style="padding:0 0 12px;">
          <a href="${yesUrl}"
             style="display:inline-block;background-color:#16a34a;color:#ffffff;font-size:16px;font-weight:700;text-decoration:none;padding:14px 28px;border-radius:8px;min-width:240px;text-align:center;line-height:1.2;">
            Yes, I&rsquo;m still interested
          </a>
        </td>
      </tr>
      <tr>
        <td align="center" style="padding:0 0 28px;">
          <a href="${noUrl}"
             style="display:inline-block;background-color:#dc2626;color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;padding:14px 28px;border-radius:8px;min-width:240px;text-align:center;line-height:1.2;">
            No, please remove me
          </a>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#fff7ed;border-left:4px solid #f97316;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;">
          <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#c2410c;text-transform:uppercase;letter-spacing:0.05em;">
            Action Required to Stay Active
          </p>
          <p style="margin:0 0 12px;font-size:14px;color:#7c2d12;line-height:1.7;">
            To continue receiving paid session invitations, your participant profile
            must include the following:
          </p>
          <ul style="margin:0 0 12px 0;padding-left:20px;color:#7c2d12;font-size:14px;line-height:1.7;">
            <li><strong>PayPal username</strong> &mdash; we pay exclusively via PayPal</li>
            <li><strong>Texas State ID number and photo</strong> &mdash; to verify Texas residency</li>
          </ul>
          <p style="margin:0 0 12px;font-size:14px;color:#7c2d12;line-height:1.7;">
            Please note: there is a 2&ndash;3 dollar deduction for payments processed
            through PayPal as the payment is categorized as a &ldquo;service&rdquo;.
          </p>
          <p style="margin:0;font-size:14px;color:#7c2d12;line-height:1.7;">
            After clicking <em>Yes</em>, please log in and
            <a href="${profileEditUrl}" style="color:#c2410c;font-weight:700;text-decoration:underline;">update your profile</a>
            if any of this information is missing. You will not be able to accept
            session invitations until your profile is complete.
          </p>
        </td>
      </tr>
    </table>

    <p style="margin:0 0 20px;font-size:14px;color:#64748b;line-height:1.7;">
      You have <strong>30 days</strong> to respond. If we do not hear from you
      within that time, your profile will be marked inactive in our panel.
    </p>

    <p style="margin:0;font-size:14px;color:#475569;line-height:1.7;">
      Sincerely,<br/>
      <strong>The Texas Jury Study Team</strong>
    </p>
  `, { unsubscribeUrl });

  await sendEmail({
    to,
    subject: "Texas Jury Study — are you still interested in participating?",
    html,
  });
}

