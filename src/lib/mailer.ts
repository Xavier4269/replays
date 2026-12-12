import nodemailer, { type Transporter } from 'nodemailer';
import { config, smtpEnabled } from '../config.ts';
import { all, run, setting } from '../db/index.ts';
import { sqlNow } from './format.ts';

let transporter: Transporter | null = null;
function transport(): Transporter | null {
  if (!smtpEnabled()) return null;
  transporter ??= nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    requireTLS: !config.smtp.secure,
  });
  return transporter;
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim().slice(0, 250);

export function signature(): string {
  return `\n\n--\n${setting('org_name')}\n${config.baseUrl}`;
}

/** Met un e-mail en file d'attente (envoyé à la fin de la requête et par la tâche planifiée). */
export async function queueEmail(m: { to: string; subject: string; text: string; kind?: string; userId?: number | null }): Promise<void> {
  await run(
    'INSERT INTO email_outbox (to_email, subject, body_text, kind, user_id) VALUES (?, ?, ?, ?, ?)',
    m.to.trim().toLowerCase(), oneLine(m.subject), m.text + signature(), m.kind ?? 'system', m.userId ?? null,
  );
}

type OutRow = { id: number; to_email: string; subject: string; body_text: string; attempts: number };

let busy = false;
/** Envoie les e-mails en file (par lots de 50). Sans SMTP, ils sont marqués « journalisés ». */
export async function processOutbox(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    let lastId = 0;
    for (let batch = 0; batch < 20; batch++) {
      const rows = await all<OutRow>("SELECT id, to_email, subject, body_text, attempts FROM email_outbox WHERE status = 'queued' AND id > ? ORDER BY id LIMIT 50", lastId);
      if (!rows.length) break;
      lastId = rows[rows.length - 1].id;
      const t = transport();
      for (const r of rows) {
        // Réservation atomique : deux instances n'envoient jamais le même e-mail
        const claimed = await run("UPDATE email_outbox SET attempts = attempts + 1 WHERE id = ? AND status = 'queued' AND attempts = ?", r.id, r.attempts);
        if (!claimed.changes) continue;
        if (!t) {
          await run("UPDATE email_outbox SET status = 'logged', sent_at = ? WHERE id = ?", sqlNow(), r.id);
          continue;
        }
        try {
          await t.sendMail({ from: config.mailFrom, to: r.to_email, subject: r.subject, text: r.body_text, replyTo: setting('org_email') || undefined });
          await run("UPDATE email_outbox SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?", sqlNow(), r.id);
        } catch (err) {
          const failed = r.attempts + 1 >= 5;
          await run('UPDATE email_outbox SET error = ?, status = ? WHERE id = ?', String((err as Error).message).slice(0, 500), failed ? 'failed' : 'queued', r.id);
        }
      }
    }
  } finally {
    busy = false;
  }
}
