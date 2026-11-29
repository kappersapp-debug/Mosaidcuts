export const dynamic = 'force-dynamic'

import { verifyPortalAuth } from '@/lib/auth'
import { supabaseAdmin } from '@/lib/supabase'
import { transporter } from '@/lib/mailer'

const NL_DAYS = ['zondag','maandag','dinsdag','woensdag','donderdag','vrijdag','zaterdag']
const NL_MONTHS = ['januari','februari','maart','april','mei','juni','juli','augustus','september','oktober','november','december']
function formatDateNL(dateStr: string) {
  const d = new Date(dateStr + 'T12:00:00')
  return `${NL_DAYS[d.getDay()]} ${d.getDate()} ${NL_MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

export async function GET() {
  if (!(await verifyPortalAuth())) {
    return Response.json({ error: 'Niet ingelogd' }, { status: 401 })
  }

  const { data } = await supabaseAdmin
    .from('banned_emails')
    .select('*')
    .order('banned_at', { ascending: false })

  return Response.json({ banned: data ?? [] })
}

export async function POST(request: Request) {
  if (!(await verifyPortalAuth())) {
    return Response.json({ error: 'Niet ingelogd' }, { status: 401 })
  }

  const { email, reason } = await request.json()
  if (!email) return Response.json({ error: 'email vereist' }, { status: 400 })

  const lowerEmail = email.toLowerCase()
  const today = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Amsterdam' }).split(' ')[0]

  const { error } = await supabaseAdmin.from('banned_emails').upsert({
    email: lowerEmail,
    reason: reason ?? '',
    banned_at: new Date().toISOString(),
  }, { onConflict: 'email' })

  if (error) return Response.json({ error: 'Fout bij bannen' }, { status: 500 })

  // Cancel all future bookings for this email
  const { data: bookings } = await supabaseAdmin
    .from('bookings')
    .select('id, code, name, service, date, time')
    .eq('email', lowerEmail)
    .gte('date', today)

  if (bookings && bookings.length > 0) {
    await supabaseAdmin.from('bookings').delete().eq('email', lowerEmail).gte('date', today)

    // Notify per cancelled booking (fire and forget)
    for (const b of bookings) {
      transporter.sendMail({
        from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
        to: lowerEmail,
        subject: `Uw afspraak is geannuleerd (${b.code})`,
        text: [
          'Uw afspraak bij MoSaidCuts Barbershop is geannuleerd.',
          '',
          `Code: ${b.code}`,
          `Dienst: ${b.service}`,
          `Datum: ${formatDateNL(b.date)}`,
          `Tijd: ${b.time}`,
          '',
          'MoSaidCuts Barbershop',
        ].join('\n'),
        html: `
          <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2937;">
            <p style="font-size:16px;font-weight:600;margin:0 0 24px;">MoSaidCuts Barbershop</p>
            <p style="font-size:15px;line-height:1.6;margin:0 0 20px;">Uw afspraak is geannuleerd.</p>
            <table style="width:100%;border-collapse:collapse;font-size:15px;">
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Code</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${b.code}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Dienst</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${b.service}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Datum</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${formatDateNL(b.date)}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;">Tijd</td><td style="padding:8px 0;text-align:right;font-weight:600;">${b.time}</td></tr>
            </table>
          </div>
        `,
      }).catch(() => {})
    }
  }

  return Response.json({ success: true, cancelledBookings: bookings?.length ?? 0 })
}

export async function DELETE(request: Request) {
  if (!(await verifyPortalAuth())) {
    return Response.json({ error: 'Niet ingelogd' }, { status: 401 })
  }

  const { email } = await request.json()
  if (!email) return Response.json({ error: 'email vereist' }, { status: 400 })

  await supabaseAdmin.from('banned_emails').delete().eq('email', email.toLowerCase())
  return Response.json({ success: true })
}
