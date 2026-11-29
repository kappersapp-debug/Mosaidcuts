import { supabaseAdmin } from '@/lib/supabase'
import { transporter } from '@/lib/mailer'

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const NL_DAYS = ['zondag','maandag','dinsdag','woensdag','donderdag','vrijdag','zaterdag']
const NL_MONTHS = ['januari','februari','maart','april','mei','juni','juli','augustus','september','oktober','november','december']
function fmtDate(ds: string) {
  const d = new Date(ds + 'T12:00:00')
  return `${NL_DAYS[d.getDay()]} ${d.getDate()} ${NL_MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

type CancelledBooking = { name: string; code: string; service: string; date: string; time: string }

export function cancelMailHtml(b: CancelledBooking) {
  return `
    <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2937;">
      <p style="font-size:16px;font-weight:600;margin:0 0 24px;">MoSaidCuts Barbershop</p>
      <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Hallo ${esc(b.name)},</p>
      <p style="font-size:15px;line-height:1.6;margin:0 0 20px;">Uw afspraak is geannuleerd. Hieronder de details van de geannuleerde afspraak.</p>
      <table style="width:100%;border-collapse:collapse;font-size:15px;margin:0 0 24px;">
        <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Code</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${b.code}</td></tr>
        <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Dienst</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${esc(b.service)}</td></tr>
        <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Datum</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${fmtDate(b.date)}</td></tr>
        <tr><td style="padding:8px 0;color:#6b7280;">Tijd</td><td style="padding:8px 0;text-align:right;font-weight:600;">${b.time}</td></tr>
      </table>
      <p style="font-size:13px;line-height:1.6;color:#6b7280;margin:0;border-top:1px solid #e5e7eb;padding-top:16px;">
        Wilt u een nieuwe afspraak maken? Ga naar onze website.
      </p>
    </div>
  `
}

export function cancelMailText(b: CancelledBooking) {
  return [
    `Hallo ${b.name},`,
    '',
    'Uw afspraak bij MoSaidCuts Barbershop is geannuleerd.',
    '',
    `Code: ${b.code}`,
    `Dienst: ${b.service}`,
    `Datum: ${fmtDate(b.date)}`,
    `Tijd: ${b.time}`,
    '',
    'Wilt u een nieuwe afspraak maken? Ga naar onze website.',
    '',
    'MoSaidCuts Barbershop',
  ].join('\n')
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const code = searchParams.get('code')?.toUpperCase()
  if (!code) return Response.json({ status: 'not_found' })

  const { data: active } = await supabaseAdmin
    .from('bookings').select('id, name, service, price, duration, date, time').eq('code', code).single()
  if (active) return Response.json({ status: 'active', name: active.name, service: active.service, price: active.price, duration: active.duration, date: active.date, time: active.time })

  const { data: cancelled } = await supabaseAdmin
    .from('cancelled_bookings').select('code').eq('code', code).single()
  if (cancelled) return Response.json({ status: 'cancelled' })

  return Response.json({ status: 'not_found' })
}

const attempts = new Map<string, { count: number; lockedUntil: number }>()

export async function POST(request: Request) {
  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
  const now = Date.now()
  const entry = attempts.get(ip) ?? { count: 0, lockedUntil: 0 }

  if (entry.lockedUntil > now) {
    return Response.json({ error: 'Te veel pogingen. Probeer later opnieuw.' }, { status: 429 })
  }

  const { code, email } = await request.json()
  if (!code || !email) return Response.json({ error: 'Code en e-mail zijn vereist' }, { status: 400 })

  const { data: booking } = await supabaseAdmin
    .from('bookings')
    .select('id, email, name, service, date, time, code')
    .eq('code', code.toUpperCase())
    .single()

  if (!booking || booking.email.toLowerCase() !== email.toLowerCase().trim()) {
    entry.count += 1
    if (entry.count >= 5) {
      entry.lockedUntil = now + 15 * 60 * 1000
      entry.count = 0
    }
    attempts.set(ip, entry)
    return Response.json({ error: 'Boeking niet gevonden' }, { status: 404 })
  }

  attempts.delete(ip)
  await supabaseAdmin.from('cancelled_bookings').insert({
    code: booking.code, name: booking.name, service: booking.service,
    date: booking.date, time: booking.time, cancelled_by: 'customer',
  })
  await supabaseAdmin.from('bookings').delete().eq('id', booking.id)

  try {
    await transporter.sendMail({
      from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
      to: booking.email,
      subject: `Uw afspraak van ${fmtDate(booking.date)} is geannuleerd`,
      text: cancelMailText(booking),
      html: cancelMailHtml(booking),
    })
  } catch (err) { console.warn('[MoSaidCuts] Cancel mail failed:', err) }

  return Response.json({ success: true })
}
