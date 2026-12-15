import { env, isProduction } from '../config/env.js';
import { logger } from './logger.js';

/**
 * Pluggable mail transport.
 *
 * MAIL_DRIVER=console (default in development) prints the message to stdout, so
 * the whole OTP flow is testable with no SMTP account. Point MAIL_DRIVER at smtp
 * and fill the SMTP_* vars for anything real. Swapping in SendGrid/SES/Resend
 * means adding one branch here — nothing else in the codebase knows how mail is
 * delivered.
 */

let transporter;

const getTransporter = async () => {
  if (transporter) return transporter;

  const { default: nodemailer } = await import('nodemailer');
  transporter = nodemailer.createTransport({
    host: env.mail.smtp.host,
    port: env.mail.smtp.port,
    secure: env.mail.smtp.secure,
    auth: env.mail.smtp.user ? { user: env.mail.smtp.user, pass: env.mail.smtp.pass } : undefined,
  });

  return transporter;
};

export const sendMail = async ({ to, subject, text, html }) => {
  if (env.mail.driver === 'console') {
    logger.info(
      [
        '',
        '--------------------------- MAIL (console driver) ---------------------------',
        `To:      ${to}`,
        `Subject: ${subject}`,
        '',
        text,
        '-----------------------------------------------------------------------------',
      ].join('\n')
    );
    return { driver: 'console' };
  }

  const mailer = await getTransporter();
  return mailer.sendMail({ from: env.mail.from, to, subject, text, html });
};

/** "aayushi.sharma@gmail.com" → "aa***@gmail.com" — enough to recognise, not to harvest. */
const maskEmail = (email) => {
  const [local = '', domain = ''] = String(email).split('@');
  return `${local.slice(0, 2)}***@${domain}`;
};

/**
 * Sent to the OLD address once an email change is verified. The old inbox is
 * where someone whose account was taken over still reads mail; the in-app
 * notification alone would reach only whoever now holds the session.
 *
 * It cannot offer a reset link — Forgot password now goes to the new address —
 * so it points the reader at support instead.
 */
export const sendEmailChangedAlert = async ({ to, newEmail, changedAt }) => {
  const when = new Date(changedAt).toUTCString();
  const masked = maskEmail(newEmail);

  await sendMail({
    to,
    subject: 'Your Chum email was changed',
    text: `The email on your Chum account was changed to ${masked} on ${when}.\n\nIf you made this change, you can ignore this email.\nIf you did not, your account may be in someone else's hands — reply to this email or contact Chum support right away so we can secure it.`,
    html: `<p>The email on your Chum account was changed to <strong>${masked}</strong> on ${when}.</p>
<p>If you made this change, you can ignore this email.</p>
<p>If you did not, your account may be in someone else's hands — reply to this email or contact Chum support right away so we can secure it.</p>`,
  });
};

export const sendOtpMail = async ({ to, code, purpose, ttlSeconds }) => {
  // An email-change code goes to an address that is not on the account yet, so
  // "your sign-in code" would be both wrong and alarming to its reader.
  const MAIL_COPY = {
    password_reset: { subject: 'Reset your Chum password', action: 'reset your password' },
    email_change: {
      subject: 'Confirm your new Chum email',
      action: 'confirm this as the new email on your Chum account',
    },
    two_step: {
      subject: 'Your Chum sign-in code',
      action: 'finish signing in (two-step verification)',
    },
    // BE-5: user-service's Work email badge. Sent to a work address that is not
    // the account's sign-in email, so it must not read like a sign-in code.
    work_email: {
      subject: 'Confirm your work email on Chum',
      action: 'confirm this work email for the badge on your Chum card',
    },
  };
  const { subject, action } = MAIL_COPY[purpose] ?? {
    subject: 'Your Chum sign-in code',
    action: 'sign in',
  };
  const minutes = Math.round(ttlSeconds / 60);
  const validFor = ttlSeconds < 60 ? `${ttlSeconds} seconds` : `${minutes} minute(s)`;

  await sendMail({
    to,
    subject,
    text: `Your Chum code is ${code}\n\nUse it to ${action}. It expires in ${validFor}.\nIf you did not request this, ignore this email.`,
    html: `<p>Your Chum code is <strong style="font-size:20px;letter-spacing:4px">${code}</strong></p>
<p>Use it to ${action}. It expires in ${validFor}.</p>
<p>If you did not request this, ignore this email.</p>`,
  });

  // Development convenience: the code is already in the console output above via
  // the console driver, but with a real SMTP driver in a dev environment it is
  // not. Never do this in production.
  if (!isProduction && env.mail.driver !== 'console') {
    logger.warn(`[dev] OTP for ${to}: ${code}`);
  }
};
