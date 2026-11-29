import nodemailer from 'nodemailer'

const gmailTransporter = nodemailer.createTransport({
  service: 'gmail',
  pool: true,
  maxConnections: 3,
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
})

interface MailOptions {
  to: string
  subject: string
  html: string
  /** Platte-tekstversie. Sterk aanbevolen: mails zonder text-alternatief
   *  krijgen een hogere spamscore bij Gmail, Outlook en anderen. */
  text?: string
}

/** Simpele HTML → tekst fallback voor het geval er geen `text` is meegegeven. */
function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h1|h2|h3|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map(l => l.trim())
    .join('\n')
    .trim()
}

export async function sendMail({ to, subject, html, text }: MailOptions): Promise<void> {
  const plainText = text ?? htmlToText(html)
  const sender = process.env.GMAIL_USER

  if (process.env.BREVO_API_KEY) {
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'api-key': process.env.BREVO_API_KEY,
        },
        body: JSON.stringify({
          sender: { name: 'MoSaidCuts', email: sender },
          replyTo: { name: 'MoSaidCuts', email: sender },
          to: [{ email: to }],
          subject,
          htmlContent: html,
          textContent: plainText,
        }),
      })
      if (res.ok) return
      console.warn('[MoSaidCuts] Brevo fout:', res.status, await res.text())
    } catch (err) {
      console.warn('[MoSaidCuts] Brevo niet bereikbaar, Gmail fallback:', err instanceof Error ? err.message : err)
    }
  }

  // Fallback: Gmail SMTP — authenticeert correct voor @gmail.com afzenders
  // (SPF + DKIM van Google), wat de kans op spam sterk verkleint.
  await gmailTransporter.sendMail({
    from: `MoSaidCuts <${sender}>`,
    replyTo: sender,
    to,
    subject,
    text: plainText,
    html,
  })
}

// Legacy export — routes gebruiken dit voor fire-and-forget calls
export const transporter = {
  sendMail: (opts: { from?: string; to: string; subject: string; html: string; text?: string }) =>
    sendMail({ to: opts.to, subject: opts.subject, html: opts.html, text: opts.text }),
}
