import { supabaseAdmin } from '@/lib/supabase'
import { transporter } from '@/lib/mailer'
import { rateLimit } from '@/lib/rate-limit'

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function generateCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = 'MSC'
  for (let i = 0; i < 5; i++) {
    code += chars[Math.floor(Math.random() * chars.length)]
  }
  return code
}

const NL_DAYS = ['zondag', 'maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag']
const NL_MONTHS = ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december']

function formatDateNL(dateStr: string): string {
  const d = new Date(dateStr + 'T12:00:00')
  return `${NL_DAYS[d.getDay()]} ${d.getDate()} ${NL_MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

export async function POST(request: Request) {
  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
  if (!rateLimit(`booking:${ip}`, 10, 15 * 60 * 1000)) {
    return Response.json({ error: 'Te veel verzoeken. Probeer later opnieuw.' }, { status: 429 })
  }

  const body = await request.json()
  const { name, phone, email, service, price, duration, date, time } = body

  if (!name || !phone || !email || !service || !date || !time) {
    return Response.json({ error: 'Alle velden zijn vereist' }, { status: 400 })
  }
  if (name.length > 100 || phone.length > 30 || email.length > 254 || service.length > 100) {
    return Response.json({ error: 'Ongeldige invoer' }, { status: 400 })
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return Response.json({ error: 'Ongeldig e-mailadres' }, { status: 400 })
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return Response.json({ error: 'Ongeldige datum of tijd' }, { status: 400 })
  }
  const [tHour, tMin] = time.split(':').map(Number)
  if (tHour > 23 || tMin > 59) {
    return Response.json({ error: 'Ongeldige datum of tijd' }, { status: 400 })
  }

  // Validate against opening hours + blocked dates server-side
  const { data: settingsRows } = await supabaseAdmin.from('settings').select('key, value')
  const settings: Record<string, string> = {}
  for (const row of settingsRows ?? []) settings[row.key] = row.value

  const dow = new Date(date + 'T12:00:00').getDay()

  try {
    if (settings.blocked_dates) {
      const blocked: string[] = JSON.parse(settings.blocked_dates)
      if (blocked.includes(date)) return Response.json({ error: 'Dit tijdslot is niet meer beschikbaar' }, { status: 409 })
    }
  } catch { /* corrupt setting — skip block check */ }

  let workStart = '09:00'
  let workEnd = '17:00'
  try {
    if (settings.day_schedule) {
      const schedule: Record<string, { open: boolean; start: string; end: string }> = JSON.parse(settings.day_schedule)
      const cfg = schedule[String(dow)]
      if (!cfg || !cfg.open) return Response.json({ error: 'Dit tijdslot is niet meer beschikbaar' }, { status: 409 })
      workStart = cfg.start
      workEnd = cfg.end
    } else if (settings.availability) {
      const avail: Record<string, boolean> = JSON.parse(settings.availability)
      if (avail[String(dow)] === false) return Response.json({ error: 'Dit tijdslot is niet meer beschikbaar' }, { status: 409 })
      workStart = settings.work_start ?? '09:00'
      workEnd = settings.work_end ?? '17:00'
    }
  } catch { /* corrupt setting — use defaults */ }
  const [wsH, wsM] = workStart.split(':').map(Number)
  const [weH, weM] = workEnd.split(':').map(Number)
  const workStartMins = wsH * 60 + wsM
  const workEndMins = weH === 0 && weM === 0 ? 1440 : weH * 60 + weM
  const [th2, tm2] = time.split(':').map(Number)
  const tStartCheck = th2 * 60 + tm2
  if (tStartCheck < workStartMins || tStartCheck + duration > workEndMins) {
    return Response.json({ error: 'Dit tijdslot is niet meer beschikbaar' }, { status: 409 })
  }

  // Reject past time slots for today (correct for both CET UTC+1 and CEST UTC+2)
  const nowNlStr = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Amsterdam' })
  const todayServer = nowNlStr.split(' ')[0]
  if (date === todayServer) {
    const [, timePart] = nowNlStr.split(' ')
    const [nlH, nlM] = timePart.split(':').map(Number)
    const nowNlMins = nlH * 60 + nlM
    if (tStartCheck <= nowNlMins) {
      return Response.json({ error: 'Dit tijdslot is niet meer beschikbaar' }, { status: 409 })
    }
  }

  // Block banned emails
  if (email) {
    const { data: banned } = await supabaseAdmin.from('banned_emails').select('id').eq('email', email.toLowerCase()).single()
    if (banned) return Response.json({ error: 'Boeking niet mogelijk' }, { status: 403 })
  }

  // Check breaks
  try {
    const dayBreaks: { start: string; end: string }[] = settings.day_schedule
      ? (JSON.parse(settings.day_schedule)[String(dow)]?.breaks ?? [])
      : settings.breaks ? JSON.parse(settings.breaks) : []
    for (const brk of dayBreaks) {
      const [bsh, bsm] = brk.start.split(':').map(Number)
      const [beh, bem] = brk.end.split(':').map(Number)
      if ((bsh * 60 + bsm) < tStartCheck + duration && tStartCheck < (beh * 60 + bem)) {
        return Response.json({ error: 'Dit tijdslot is niet meer beschikbaar' }, { status: 409 })
      }
    }
  } catch { /* corrupt setting */ }

  // Check again if slot is still available
  const { data: existing } = await supabaseAdmin
    .from('bookings')
    .select('time, duration')
    .eq('date', date)

  const [th, tm] = time.split(':').map(Number)
  const tStart = th * 60 + tm
  const tEnd = tStart + duration

  for (const b of existing ?? []) {
    const [bh, bm] = b.time.split(':').map(Number)
    const bStart = bh * 60 + bm
    const bEnd = bStart + b.duration
    if (bStart < tEnd && tStart < bEnd) {
      return Response.json({ error: 'Dit tijdslot is niet meer beschikbaar' }, { status: 409 })
    }
  }

  // Generate unique booking code
  let code = generateCode()
  for (let attempt = 0; attempt < 10; attempt++) {
    const { data: exists } = await supabaseAdmin.from('bookings').select('id').eq('code', code).single()
    if (!exists) break
    if (attempt === 9) return Response.json({ error: 'Kon geen unieke code genereren' }, { status: 500 })
    code = generateCode()
  }

  const { error } = await supabaseAdmin.from('bookings').insert({
    code, name, phone,
    email: email.toLowerCase(),
    service, price, duration, date, time,
  })

  if (error) return Response.json({ error: 'Boeking kon niet worden opgeslagen' }, { status: 500 })

  // Send confirmation email via Gmail
  if (process.env.NODE_ENV === 'production' && !process.env.NEXT_PUBLIC_BASE_URL) {
    console.warn('[MoSaidCuts] NEXT_PUBLIC_BASE_URL is niet ingesteld in productie — annuleerlinks wijzen naar localhost')
  }
  const base = process.env.NEXT_PUBLIC_BASE_URL ?? 'http://localhost:3000'
  const cancelUrl = `${base}/?annuleer=${code}`
  const rescheduleUrl = `${base}/?verzet=${code}`

  try {
    await transporter.sendMail({
      from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
      to: email,
      subject: `Uw afspraak op ${formatDateNL(date)} om ${time}`,
      text: [
        `Hallo ${name},`,
        '',
        'Uw afspraak bij MoSaidCuts Barbershop is bevestigd.',
        '',
        `Boekingscode: ${code}`,
        `Dienst: ${service}`,
        `Datum: ${formatDateNL(date)}`,
        `Tijd: ${time}`,
        `Prijs: EUR ${price}`,
        '',
        `Afspraak verzetten: ${rescheduleUrl}`,
        `Afspraak annuleren: ${cancelUrl}`,
        '',
        `U kunt ook boekingscode ${code} gebruiken op onze website.`,
        '',
        'Tot ziens,',
        'MoSaidCuts Barbershop',
      ].join('\n'),
      html: `
        <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2937;">
          <p style="font-size:16px;font-weight:600;margin:0 0 24px;">MoSaidCuts Barbershop</p>
          <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Hallo ${esc(name)},</p>
          <p style="font-size:15px;line-height:1.6;margin:0 0 20px;">Uw afspraak is bevestigd. Hieronder vindt u de details.</p>
          <table style="width:100%;border-collapse:collapse;font-size:15px;margin:0 0 24px;">
            <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Boekingscode</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${code}</td></tr>
            <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Dienst</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${esc(service)}</td></tr>
            <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Datum</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${formatDateNL(date)}</td></tr>
            <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Tijd</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${time}</td></tr>
            <tr><td style="padding:8px 0;color:#6b7280;">Prijs</td><td style="padding:8px 0;text-align:right;font-weight:600;">&euro;${price}</td></tr>
          </table>
          <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:separate;margin:0 0 24px;">
            <tr><td style="padding:0 0 10px;"><a href="${rescheduleUrl}" style="display:block;font-size:15px;font-weight:600;text-align:center;text-decoration:none;padding:12px 20px;border-radius:8px;background:#1d4ed8;color:#ffffff;border:1px solid #1d4ed8;">Afspraak verzetten</a></td></tr>
            <tr><td><a href="${cancelUrl}" style="display:block;font-size:15px;font-weight:600;text-align:center;text-decoration:none;padding:12px 20px;border-radius:8px;background:#ffffff;color:#dc2626;border:1px solid #dc2626;">Afspraak annuleren</a></td></tr>
          </table>
          <p style="font-size:13px;line-height:1.6;color:#6b7280;margin:0;border-top:1px solid #e5e7eb;padding-top:16px;">
            U kunt ook boekingscode ${code} gebruiken op onze website.
          </p>
        </div>
      `,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[MoSaidCuts] Bevestigingsmail mislukt:', msg)
  }

  // Stuur melding naar kapper als instelling aan staat
  const { data: notifSetting } = await supabaseAdmin
    .from('settings').select('value').eq('key', 'notifications_new_booking').single()

  if (notifSetting?.value === 'true' && process.env.GMAIL_USER) {
    try {
      await transporter.sendMail({
        from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
        to: process.env.GMAIL_USER,
        subject: `Nieuwe afspraak: ${name} op ${date} om ${time}`,
        text: [
          'Nieuwe afspraak',
          '',
          `Naam: ${name}`,
          `Dienst: ${service}`,
          `Datum: ${formatDateNL(date)}`,
          `Tijd: ${time}`,
          `Telefoon: ${phone}`,
          `Code: ${code}`,
        ].join('\n'),
        html: `
          <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:440px;margin:0 auto;padding:24px;color:#1f2937;">
            <p style="font-size:16px;font-weight:600;margin:0 0 20px;">Nieuwe afspraak</p>
            <table style="width:100%;border-collapse:collapse;font-size:15px;">
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Naam</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${esc(name)}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Dienst</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${esc(service)}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Datum</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${formatDateNL(date)}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Tijd</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${time}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Telefoon</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${esc(phone)}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;">Code</td><td style="padding:8px 0;text-align:right;font-weight:600;">${code}</td></tr>
            </table>
          </div>
        `,
      })
    } catch { /* non-fatal */ }
  }

  return Response.json({ success: true, code, service, price, duration, date, time, name })
}
