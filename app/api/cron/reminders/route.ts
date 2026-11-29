import { supabaseAdmin } from '@/lib/supabase'
import { transporter } from '@/lib/mailer'

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const NL_DAYS = ['zondag','maandag','dinsdag','woensdag','donderdag','vrijdag','zaterdag']
const NL_MONTHS = ['januari','februari','maart','april','mei','juni','juli','augustus','september','oktober','november','december']

function formatDateNL(dateStr: string): string {
  const d = new Date(dateStr + 'T12:00:00')
  return `${NL_DAYS[d.getDay()]} ${d.getDate()} ${NL_MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization')
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Tomorrow's date (UTC — cron runs at 07:00 UTC = 09:00 NL time, so UTC+1 day = NL+1 day)
  const tomorrow = new Date()
  tomorrow.setDate(tomorrow.getDate() + 1)
  const tomorrowStr = tomorrow.toISOString().split('T')[0]

  const { data: bookings } = await supabaseAdmin
    .from('bookings')
    .select('*')
    .eq('date', tomorrowStr)

  if (!bookings || bookings.length === 0) {
    return Response.json({ sent: 0 })
  }

  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL ?? 'http://localhost:3000'
  let sent = 0

  for (const booking of bookings) {
    if (!booking.email) continue
    const cancelUrl = `${baseUrl}/?annuleer=${booking.code}`
    try {
      await transporter.sendMail({
        from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
        to: booking.email,
        subject: `Herinnering: uw afspraak morgen om ${booking.time}`,
        text: [
          `Hallo ${booking.name},`,
          '',
          'Dit is een herinnering voor uw afspraak morgen bij MoSaidCuts Barbershop.',
          '',
          `Boekingscode: ${booking.code}`,
          `Dienst: ${booking.service}`,
          `Datum: ${formatDateNL(booking.date)}`,
          `Tijd: ${booking.time}`,
          `Prijs: EUR ${booking.price}`,
          '',
          `Kunt u niet komen? Annuleer via: ${cancelUrl}`,
          '',
          'Tot morgen,',
          'MoSaidCuts Barbershop',
        ].join('\n'),
        html: `
          <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2937;">
            <p style="font-size:16px;font-weight:600;margin:0 0 24px;">MoSaidCuts Barbershop</p>
            <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Hallo ${esc(booking.name)},</p>
            <p style="font-size:15px;line-height:1.6;margin:0 0 20px;">Dit is een herinnering voor uw afspraak morgen.</p>
            <table style="width:100%;border-collapse:collapse;font-size:15px;margin:0 0 24px;">
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Boekingscode</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${booking.code}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Dienst</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${esc(booking.service)}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Datum</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${formatDateNL(booking.date)}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Tijd</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${booking.time}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;">Prijs</td><td style="padding:8px 0;text-align:right;font-weight:600;">&euro;${booking.price}</td></tr>
            </table>
            <p style="font-size:15px;line-height:1.6;margin:0 0 12px;">Kunt u niet komen?</p>
            <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:separate;margin:0 0 24px;">
              <tr><td><a href="${cancelUrl}" style="display:block;font-size:15px;font-weight:600;text-align:center;text-decoration:none;padding:12px 20px;border-radius:8px;background:#ffffff;color:#dc2626;border:1px solid #dc2626;">Afspraak annuleren</a></td></tr>
            </table>
            <p style="font-size:13px;line-height:1.6;color:#6b7280;margin:0;border-top:1px solid #e5e7eb;padding-top:16px;">Tot morgen bij MoSaidCuts.</p>
          </div>
        `,
      })
      sent++
    } catch { /* non-fatal — log maar stop niet */ }
  }

  return Response.json({ sent, date: tomorrowStr })
}
