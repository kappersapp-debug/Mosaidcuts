export const dynamic = 'force-dynamic'

import { verifyPortalAuth } from '@/lib/auth'
import { supabaseAdmin } from '@/lib/supabase'
import { NextRequest } from 'next/server'
import { transporter } from '@/lib/mailer'
import { cancelMailHtml, cancelMailText } from '@/app/api/bookings/cancel/route'

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const NL_DAYS = ['zondag','maandag','dinsdag','woensdag','donderdag','vrijdag','zaterdag']
const NL_MONTHS = ['januari','februari','maart','april','mei','juni','juli','augustus','september','oktober','november','december']

function formatDateNL(dateStr: string): string {
  const d = new Date(dateStr + 'T12:00:00')
  return `${NL_DAYS[d.getDay()]} ${d.getDate()} ${NL_MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

function generateCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = 'MSC'
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)]
  return code
}

export async function GET(request: NextRequest) {
  if (!(await verifyPortalAuth())) {
    return Response.json({ error: 'Niet ingelogd' }, { status: 401 })
  }

  const { searchParams } = new URL(request.url)
  const filter = searchParams.get('filter') ?? 'all'
  const search = searchParams.get('search') ?? ''
  const month = searchParams.get('month') // YYYY-MM for calendar

  const today = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Amsterdam' }).split(' ')[0]

  // Polling endpoint: return new bookings + cancellations since `since`
  const since = searchParams.get('since')
  if (since) {
    const [{ data: newBookings }, { data: cancellations }] = await Promise.all([
      supabaseAdmin.from('bookings').select('*').gt('created_at', since).order('created_at', { ascending: false }),
      supabaseAdmin.from('cancelled_bookings').select('*').gt('cancelled_at', since).order('cancelled_at', { ascending: false }),
    ])
    return Response.json({ bookings: newBookings ?? [], cancellations: cancellations ?? [] })
  }

  let query = supabaseAdmin.from('bookings').select('*').order('date', { ascending: true }).order('time', { ascending: true })

  if (filter === 'today') {
    query = query.eq('date', today)
  } else if (filter === 'upcoming') {
    query = query.gte('date', today).limit(50)
  } else if (filter === 'past') {
    query = query.lt('date', today)
  }

  if (month) {
    const [yr, mo] = month.split('-').map(Number)
    const lastDay = new Date(yr, mo, 0).getDate()
    const start = `${month}-01`
    const end = `${month}-${String(lastDay).padStart(2, '0')}`
    query = query.gte('date', start).lte('date', end)
  }

  if (search) {
    query = query.or(`name.ilike.%${search}%,email.ilike.%${search}%,code.ilike.%${search}%`)
  }

  const { data, error } = await query
  if (error) return Response.json({ error: 'Database fout' }, { status: 500 })

  return Response.json({ bookings: data })
}

export async function DELETE(request: Request) {
  if (!(await verifyPortalAuth())) {
    return Response.json({ error: 'Niet ingelogd' }, { status: 401 })
  }

  const { id } = await request.json()
  if (!id) return Response.json({ error: 'id vereist' }, { status: 400 })

  const { data: booking } = await supabaseAdmin
    .from('bookings').select('email, name, code, service, date, time').eq('id', id).single()

  if (booking) {
    await supabaseAdmin.from('cancelled_bookings').insert({
      code: booking.code, name: booking.name, service: booking.service,
      date: booking.date, time: booking.time, cancelled_by: 'portal',
    })
  }
  const { error } = await supabaseAdmin.from('bookings').delete().eq('id', id)
  if (error) return Response.json({ error: 'Fout bij verwijderen' }, { status: 500 })

  if (booking?.email) {
    try {
      await transporter.sendMail({
        from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
        to: booking.email,
        subject: `Uw afspraak is geannuleerd (${booking.code})`,
        text: cancelMailText(booking),
        html: cancelMailHtml(booking),
      })
    } catch { /* non-fatal */ }
  }

  return Response.json({ success: true })
}

export async function POST(request: Request) {
  if (!(await verifyPortalAuth())) {
    return Response.json({ error: 'Niet ingelogd' }, { status: 401 })
  }
  const { name, phone, email, service, price, duration, date, time, notes } = await request.json()
  if (!name || !service || !date || !time) {
    return Response.json({ error: 'Verplichte velden ontbreken' }, { status: 400 })
  }

  let code = generateCode()
  for (let i = 0; i < 10; i++) {
    const { data } = await supabaseAdmin.from('bookings').select('id').eq('code', code).single()
    if (!data) break
    if (i === 9) return Response.json({ error: 'Kon geen unieke code genereren' }, { status: 500 })
    code = generateCode()
  }

  const normalizedEmail = email ? email.toLowerCase() : ''

  const { error } = await supabaseAdmin.from('bookings').insert({
    code, name, phone: phone ?? '', email: normalizedEmail,
    service, price: price ?? 0, duration: duration ?? 30, date, time,
    notes: notes ?? '',
  })
  if (error) return Response.json({ error: 'Opslaan mislukt' }, { status: 500 })

  if (normalizedEmail) {
    const base = process.env.NEXT_PUBLIC_BASE_URL ?? 'http://localhost:3000'
    const cancelUrl = `${base}/?annuleer=${code}`
    const rescheduleUrl = `${base}/?verzet=${code}`
    try {
      await transporter.sendMail({
        from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
        to: normalizedEmail,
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
          `Prijs: EUR ${price ?? 0}`,
          '',
          `Afspraak verzetten: ${rescheduleUrl}`,
          `Afspraak annuleren: ${cancelUrl}`,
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
              <tr><td style="padding:8px 0;color:#6b7280;">Prijs</td><td style="padding:8px 0;text-align:right;font-weight:600;">&euro;${price ?? 0}</td></tr>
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
    } catch { /* non-fatal */ }
  }

  return Response.json({ success: true, code })
}

export async function PATCH(request: Request) {
  if (!(await verifyPortalAuth())) {
    return Response.json({ error: 'Niet ingelogd' }, { status: 401 })
  }
  const body = await request.json()
  const { id } = body
  if (!id) return Response.json({ error: 'id vereist' }, { status: 400 })

  // Quick no-show toggle — only id + no_show sent
  if ('no_show' in body && !body.name) {
    const { error } = await supabaseAdmin.from('bookings').update({ no_show: body.no_show }).eq('id', id)
    if (error) return Response.json({ error: 'Bijwerken mislukt' }, { status: 500 })
    return Response.json({ success: true })
  }

  const { name, phone, email, service, price, duration, date, time, notes } = body
  const normalizedEmail = email ? email.toLowerCase() : ''

  // Validate date/time against schedule and breaks
  if (date && time) {
    const { data: settingsRows } = await supabaseAdmin.from('settings').select('key, value')
    const settings: Record<string, string> = {}
    for (const row of settingsRows ?? []) settings[row.key] = row.value
    const dow = new Date(date + 'T12:00:00').getDay()
    const dur = duration ?? 30
    const [th, tm] = time.split(':').map(Number)
    const tStart = th * 60 + tm

    if (settings.blocked_dates) {
      try { if ((JSON.parse(settings.blocked_dates) as string[]).includes(date)) return Response.json({ error: 'Dit tijdslot is al bezet' }, { status: 409 }) } catch { /* skip */ }
    }
    let workStart = '09:00', workEnd = '17:00'
    if (settings.day_schedule) {
      try {
        const cfg = JSON.parse(settings.day_schedule)[String(dow)]
        if (!cfg?.open) return Response.json({ error: 'Dit tijdslot is al bezet' }, { status: 409 })
        workStart = cfg.start ?? '09:00'; workEnd = cfg.end ?? '17:00'
        const [wsh, wsm] = workStart.split(':').map(Number); const [weh, wem] = workEnd.split(':').map(Number)
        const workEndMins = weh === 0 && wem === 0 ? 1440 : weh * 60 + wem
        if (tStart < wsh * 60 + wsm || tStart + dur > workEndMins) return Response.json({ error: 'Dit tijdslot is al bezet' }, { status: 409 })
        const breaks: { start: string; end: string }[] = cfg.breaks ?? []
        for (const brk of breaks) {
          const [bs, bsm2] = brk.start.split(':').map(Number); const [be, bem2] = brk.end.split(':').map(Number)
          if ((bs * 60 + bsm2) < tStart + dur && tStart < (be * 60 + bem2)) return Response.json({ error: 'Dit tijdslot is al bezet' }, { status: 409 })
        }
      } catch { /* skip */ }
    }

    const { data: existing } = await supabaseAdmin.from('bookings').select('time, duration').eq('date', date).neq('id', id)
    const tEnd = tStart + dur
    for (const b of existing ?? []) {
      const [bh, bm] = b.time.split(':').map(Number)
      const bStart = bh * 60 + bm
      if (bStart < tEnd && tStart < bStart + b.duration) return Response.json({ error: 'Dit tijdslot is al bezet' }, { status: 409 })
    }
  }

  const { data: updated, error } = await supabaseAdmin.from('bookings').update({
    name, phone, email: normalizedEmail, service, price, duration, date, time,
    notes: notes ?? '',
  }).eq('id', id).select('code').single()
  if (error) return Response.json({ error: 'Bijwerken mislukt' }, { status: 500 })

  if (normalizedEmail && updated?.code) {
    const base = process.env.NEXT_PUBLIC_BASE_URL ?? 'http://localhost:3000'
    const cancelUrl = `${base}/?annuleer=${updated.code}`
    const rescheduleUrl = `${base}/?verzet=${updated.code}`
    try {
      await transporter.sendMail({
        from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
        to: normalizedEmail,
        subject: `Uw afspraak is bijgewerkt (${updated.code})`,
        text: [
          `Hallo ${name},`,
          '',
          'Uw afspraak bij MoSaidCuts Barbershop is bijgewerkt.',
          '',
          `Boekingscode: ${updated.code}`,
          `Dienst: ${service}`,
          `Datum: ${formatDateNL(date)}`,
          `Tijd: ${time}`,
          `Prijs: EUR ${price ?? 0}`,
          '',
          `Afspraak verzetten: ${rescheduleUrl}`,
          `Afspraak annuleren: ${cancelUrl}`,
          '',
          'Tot ziens,',
          'MoSaidCuts Barbershop',
        ].join('\n'),
        html: `
          <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2937;">
            <p style="font-size:16px;font-weight:600;margin:0 0 24px;">MoSaidCuts Barbershop</p>
            <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Hallo ${esc(name)},</p>
            <p style="font-size:15px;line-height:1.6;margin:0 0 20px;">Uw afspraak is bijgewerkt. Hieronder de actuele details.</p>
            <table style="width:100%;border-collapse:collapse;font-size:15px;margin:0 0 24px;">
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Boekingscode</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${updated.code}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Dienst</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${esc(service)}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Datum</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${formatDateNL(date)}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">Tijd</td><td style="padding:8px 0;text-align:right;font-weight:600;border-bottom:1px solid #e5e7eb;">${time}</td></tr>
              <tr><td style="padding:8px 0;color:#6b7280;">Prijs</td><td style="padding:8px 0;text-align:right;font-weight:600;">&euro;${price ?? 0}</td></tr>
            </table>
            <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:separate;margin:0 0 24px;">
              <tr><td style="padding:0 0 10px;"><a href="${rescheduleUrl}" style="display:block;font-size:15px;font-weight:600;text-align:center;text-decoration:none;padding:12px 20px;border-radius:8px;background:#1d4ed8;color:#ffffff;border:1px solid #1d4ed8;">Afspraak verzetten</a></td></tr>
              <tr><td><a href="${cancelUrl}" style="display:block;font-size:15px;font-weight:600;text-align:center;text-decoration:none;padding:12px 20px;border-radius:8px;background:#ffffff;color:#dc2626;border:1px solid #dc2626;">Afspraak annuleren</a></td></tr>
            </table>
            <p style="font-size:13px;line-height:1.6;color:#6b7280;margin:0;border-top:1px solid #e5e7eb;padding-top:16px;">
              U kunt ook boekingscode ${updated.code} gebruiken op onze website.
            </p>
          </div>
        `,
      })
    } catch { /* non-fatal */ }
  }

  return Response.json({ success: true })
}
