import { supabaseAdmin } from '@/lib/supabase'
import { transporter } from '@/lib/mailer'
import { rateLimit } from '@/lib/rate-limit'

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const NL_DAYS = ['zondag','maandag','dinsdag','woensdag','donderdag','vrijdag','zaterdag']
const NL_MONTHS = ['januari','februari','maart','april','mei','juni','juli','augustus','september','oktober','november','december']
function formatDateNL(ds: string) {
  const d = new Date(ds + 'T12:00:00')
  return `${NL_DAYS[d.getDay()]} ${d.getDate()} ${NL_MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

export async function POST(request: Request) {
  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
  if (!rateLimit(`reschedule:${ip}`, 5, 15 * 60 * 1000)) {
    return Response.json({ error: 'Te veel pogingen. Probeer later opnieuw.' }, { status: 429 })
  }

  const { code, email, date, time } = await request.json()
  if (!code || !email || !date || !time) {
    return Response.json({ error: 'Verplichte velden ontbreken' }, { status: 400 })
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return Response.json({ error: 'Ongeldige datum of tijd' }, { status: 400 })
  }
  const [tHour, tMin] = time.split(':').map(Number)
  if (tHour > 23 || tMin > 59) {
    return Response.json({ error: 'Ongeldige datum of tijd' }, { status: 400 })
  }

  const { data: booking } = await supabaseAdmin
    .from('bookings')
    .select('id, email, name, service, price, duration, date, time, code')
    .eq('code', code.toUpperCase())
    .single()

  if (!booking || booking.email.toLowerCase() !== email.toLowerCase().trim()) {
    return Response.json({ error: 'Boeking niet gevonden' }, { status: 404 })
  }

  const today = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Amsterdam' }).split(' ')[0]
  if (date < today) {
    return Response.json({ error: 'Datum is in het verleden' }, { status: 409 })
  }
  if (date === booking.date && time === booking.time) {
    return Response.json({ error: 'Dit is al uw huidige afspraak' }, { status: 409 })
  }

  // Validate day is open + not blocked
  const { data: settingsRows } = await supabaseAdmin.from('settings').select('key, value')
  const settings: Record<string, string> = {}
  for (const row of settingsRows ?? []) settings[row.key] = row.value

  const dow = new Date(date + 'T12:00:00').getDay()
  if (settings.blocked_dates) {
    const blocked: string[] = JSON.parse(settings.blocked_dates)
    if (blocked.includes(date)) return Response.json({ error: 'Dit tijdslot is niet beschikbaar' }, { status: 409 })
  }
  let workStart = '09:00', workEnd = '17:00'
  if (settings.day_schedule) {
    const sched: Record<string, { open: boolean; start: string; end: string }> = JSON.parse(settings.day_schedule)
    const cfg = sched[String(dow)]
    if (!cfg?.open) return Response.json({ error: 'Dit tijdslot is niet beschikbaar' }, { status: 409 })
    workStart = cfg.start ?? '09:00'; workEnd = cfg.end ?? '17:00'
  } else if (settings.availability) {
    const avail: Record<string, boolean> = JSON.parse(settings.availability)
    if (avail[String(dow)] === false) return Response.json({ error: 'Dit tijdslot is niet beschikbaar' }, { status: 409 })
    workStart = settings.work_start ?? '09:00'; workEnd = settings.work_end ?? '17:00'
  }
  const [wsH, wsM] = workStart.split(':').map(Number)
  const [weH, weM] = workEnd.split(':').map(Number)
  const [tH, tM] = time.split(':').map(Number)
  const tMins = tH * 60 + tM
  const workEndMins = weH === 0 && weM === 0 ? 1440 : weH * 60 + weM
  if (tMins < wsH * 60 + wsM || tMins + booking.duration > workEndMins) {
    return Response.json({ error: 'Dit tijdslot is niet beschikbaar' }, { status: 409 })
  }

  // Check breaks
  const dayBreaks: { start: string; end: string }[] = settings.day_schedule
    ? (JSON.parse(settings.day_schedule)[String(dow)]?.breaks ?? [])
    : settings.breaks ? JSON.parse(settings.breaks) : []
  for (const brk of dayBreaks) {
    const [bsh, bsm] = brk.start.split(':').map(Number)
    const [beh, bem] = brk.end.split(':').map(Number)
    if ((bsh * 60 + bsm) < tMins + booking.duration && tMins < (beh * 60 + bem)) {
      return Response.json({ error: 'Dit tijdslot is niet beschikbaar' }, { status: 409 })
    }
  }

  // Check new slot is free (exclude current booking)
  const { data: existing } = await supabaseAdmin
    .from('bookings').select('time, duration').eq('date', date).neq('id', booking.id)

  const [th, tm] = time.split(':').map(Number)
  const tStart = th * 60 + tm
  const tEnd = tStart + booking.duration

  for (const b of existing ?? []) {
    const [bh, bm] = b.time.split(':').map(Number)
    const bStart = bh * 60 + bm
    if (bStart < tEnd && tStart < bStart + b.duration) {
      return Response.json({ error: 'Dit tijdslot is niet meer beschikbaar' }, { status: 409 })
    }
  }

  const { error } = await supabaseAdmin
    .from('bookings').update({ date, time }).eq('id', booking.id)
  if (error) return Response.json({ error: 'Bijwerken mislukt' }, { status: 500 })

  const base = process.env.NEXT_PUBLIC_BASE_URL ?? 'http://localhost:3000'
  const cancelUrl = `${base}/?annuleer=${booking.code}`
  const rescheduleUrl = `${base}/?verzet=${booking.code}`
  try {
    await transporter.sendMail({
      from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
      to: booking.email,
      subject: `Uw afspraak is verzet naar ${formatDateNL(date)} om ${time}`,
      text: [
        `Hallo ${booking.name},`,
        '',
        'Uw afspraak bij MoSaidCuts Barbershop is verzet.',
        '',
        `Boekingscode: ${booking.code}`,
        `Dienst: ${booking.service}`,
        `Nieuwe datum: ${formatDateNL(date)}`,
        `Nieuwe tijd: ${time}`,
        `Prijs: EUR ${booking.price}`,
        '',
        `Nogmaals verzetten: ${rescheduleUrl}`,
        `Afspraak annuleren: ${cancelUrl}`,
        '',
        'Tot ziens,',
        'MoSaidCuts Barbershop',
      ].join('\n'),
      html: `
        <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2937;">
          <p style="font-size:16px;font-weight:600;margin:0 0 24px;">MoSaidCuts Barbershop</p>
          <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Hallo ${esc(booking.name)},</p>
          <p style="font-size:15px;line-height:1.6;margin:0 0 20px;">Uw afspraak is verzet. Hieronder de nieuwe details.</p>
          <table style="width:100%;border-collapse:collapse;font-size:15px;margin:0 0 24px;">
            <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Boekingscode</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${booking.code}</td></tr>
            <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Dienst</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${esc(booking.service)}</td></tr>
            <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Nieuwe datum</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${formatDateNL(date)}</td></tr>
            <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Nieuwe tijd</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${time}</td></tr>
            <tr><td style="padding:8px 0;color:#6b7280;">Prijs</td><td style="padding:8px 0;text-align:right;font-weight:600;">&euro;${booking.price}</td></tr>
          </table>
          <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:separate;margin:0 0 24px;">
            <tr><td style="padding:0 0 10px;"><a href="${rescheduleUrl}" style="display:block;font-size:15px;font-weight:600;text-align:center;text-decoration:none;padding:12px 20px;border-radius:8px;background:#1d4ed8;color:#ffffff;border:1px solid #1d4ed8;">Nogmaals verzetten</a></td></tr>
            <tr><td><a href="${cancelUrl}" style="display:block;font-size:15px;font-weight:600;text-align:center;text-decoration:none;padding:12px 20px;border-radius:8px;background:#ffffff;color:#dc2626;border:1px solid #dc2626;">Afspraak annuleren</a></td></tr>
          </table>
          <p style="font-size:13px;line-height:1.6;color:#6b7280;margin:0;border-top:1px solid #e5e7eb;padding-top:16px;">
            U kunt ook boekingscode ${booking.code} gebruiken op onze website.
          </p>
        </div>
      `,
    })
  } catch { /* non-fatal */ }

  return Response.json({ success: true, date, time })
}
