import { supabaseAdmin } from '@/lib/supabase'
import { transporter } from '@/lib/mailer'

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const attempts = new Map<string, { count: number; lockedUntil: number }>()

const NL_DAYS = ['zondag','maandag','dinsdag','woensdag','donderdag','vrijdag','zaterdag']
const NL_MONTHS = ['januari','februari','maart','april','mei','juni','juli','augustus','september','oktober','november','december']
function formatDateNL(dateStr: string) {
  const d = new Date(dateStr + 'T12:00:00')
  return `${NL_DAYS[d.getDay()]} ${d.getDate()} ${NL_MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

export async function POST(request: Request) {
  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
  const now = Date.now()
  const entry = attempts.get(ip) ?? { count: 0, lockedUntil: 0 }

  if (entry.lockedUntil > now) {
    return Response.json({ error: 'Te veel pogingen. Probeer later opnieuw.' }, { status: 429 })
  }

  const { name, phone, email, preferred_date, service, note } = await request.json()
  if (!name || !preferred_date) {
    return Response.json({ error: 'Naam en datum zijn vereist' }, { status: 400 })
  }
  if (String(name).length > 100 || String(note ?? '').length > 500) {
    return Response.json({ error: 'Invoer te lang' }, { status: 400 })
  }

  // Validate date is not blocked and day is open
  const { data: settingsRows } = await supabaseAdmin.from('settings').select('key, value')
  const settings: Record<string, string> = {}
  for (const row of settingsRows ?? []) settings[row.key] = row.value

  if (settings.blocked_dates) {
    const blocked: string[] = JSON.parse(settings.blocked_dates)
    if (blocked.includes(preferred_date)) {
      return Response.json({ error: 'Deze dag is niet beschikbaar' }, { status: 409 })
    }
  }

  const dow = new Date(preferred_date + 'T12:00:00').getDay()
  if (settings.day_schedule) {
    const schedule: Record<string, { open: boolean }> = JSON.parse(settings.day_schedule)
    if (!schedule[String(dow)]?.open) {
      return Response.json({ error: 'Deze dag is niet beschikbaar' }, { status: 409 })
    }
  } else if (settings.availability) {
    const avail: Record<string, boolean> = JSON.parse(settings.availability)
    if (avail[String(dow)] === false) {
      return Response.json({ error: 'Deze dag is niet beschikbaar' }, { status: 409 })
    }
  }

  entry.count += 1
  if (entry.count >= 10) {
    entry.lockedUntil = now + 15 * 60 * 1000
    entry.count = 0
  }
  attempts.set(ip, entry)

  const { error } = await supabaseAdmin.from('waitlist').insert({
    name, phone: phone ?? '', email: email ?? '',
    preferred_date, service: service ?? '', note: note ?? '',
  })

  if (error) return Response.json({ error: 'Opslaan mislukt' }, { status: 500 })

  attempts.delete(ip)

  // Confirmation email
  if (email) {
    try {
      await transporter.sendMail({
        from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
        to: email,
        subject: `U staat op de wachtlijst voor ${formatDateNL(preferred_date)}`,
        text: [
          `Hallo ${name},`,
          '',
          'Uw aanmelding voor de wachtlijst bij MoSaidCuts Barbershop is ontvangen.',
          '',
          `Voorkeursdatum: ${formatDateNL(preferred_date)}`,
          ...(service ? [`Dienst: ${service}`] : []),
          ...(note ? [`Notitie: ${note}`] : []),
          '',
          'Zodra er een plek vrijkomt wordt u ingepland en ontvangt u een bevestiging.',
          '',
          'MoSaidCuts Barbershop',
        ].join('\n'),
        html: `
          <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2937;">
            <p style="font-size:16px;font-weight:600;margin:0 0 24px;">MoSaidCuts Barbershop</p>
            <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Hallo ${esc(name)},</p>
            <p style="font-size:15px;line-height:1.6;margin:0 0 20px;">Uw aanmelding voor de wachtlijst is ontvangen.</p>
            <table style="width:100%;border-collapse:collapse;font-size:15px;margin:0 0 24px;">
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Voorkeursdatum</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${formatDateNL(preferred_date)}</td></tr>
              ${service ? `<tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Dienst</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${esc(service)}</td></tr>` : ''}
              ${note ? `<tr><td style="padding:8px 0;color:#6b7280;">Notitie</td><td style="padding:8px 0;text-align:right;font-weight:600;">${esc(note)}</td></tr>` : ''}
            </table>
            <p style="font-size:13px;line-height:1.6;color:#6b7280;margin:0;border-top:1px solid #e5e7eb;padding-top:16px;">
              Zodra er een plek vrijkomt wordt u ingepland en ontvangt u een bevestiging.
            </p>
          </div>
        `,
      })
    } catch { /* non-fatal */ }
  }

  return Response.json({ success: true })
}
