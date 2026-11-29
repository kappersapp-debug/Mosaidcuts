export const dynamic = 'force-dynamic'

import { verifyPortalAuth } from '@/lib/auth'
import { supabaseAdmin } from '@/lib/supabase'
import { transporter } from '@/lib/mailer'

function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const NL_DAYS = ['zondag','maandag','dinsdag','woensdag','donderdag','vrijdag','zaterdag']
const NL_MONTHS = ['januari','februari','maart','april','mei','juni','juli','augustus','september','oktober','november','december']
function formatDateNL(dateStr: string) {
  const d = new Date(dateStr + 'T12:00:00')
  return `${NL_DAYS[d.getDay()]} ${d.getDate()} ${NL_MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

function generateCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = 'MSC'
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)]
  return code
}

export async function GET() {
  if (!(await verifyPortalAuth())) {
    return Response.json({ error: 'Niet ingelogd' }, { status: 401 })
  }

  const today = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Amsterdam' }).split(' ')[0]

  // Auto-remove entries whose preferred date is more than 1 day in the past
  const yesterday = new Date(Date.now() - 86400000).toLocaleString('sv-SE', { timeZone: 'Europe/Amsterdam' }).split(' ')[0]
  await supabaseAdmin.from('waitlist').delete().lt('preferred_date', yesterday)

  const { data, error } = await supabaseAdmin
    .from('waitlist')
    .select('*')
    .order('preferred_date', { ascending: true })
    .order('id', { ascending: true })

  if (error) return Response.json({ error: 'Database fout' }, { status: 500 })
  return Response.json({ waitlist: data ?? [] })
}

export async function POST(request: Request) {
  if (!(await verifyPortalAuth())) {
    return Response.json({ error: 'Niet ingelogd' }, { status: 401 })
  }

  const { waitlist_id, date, time, service, price, duration } = await request.json()
  if (!waitlist_id || !date || !time || !service) {
    return Response.json({ error: 'Verplichte velden ontbreken' }, { status: 400 })
  }

  const { data: entry } = await supabaseAdmin
    .from('waitlist').select('*').eq('id', waitlist_id).single()
  if (!entry) return Response.json({ error: 'Wachtlijst entry niet gevonden' }, { status: 404 })

  // Check slot is still available
  const { data: existing } = await supabaseAdmin.from('bookings').select('time, duration').eq('date', date)
  const [th, tm] = time.split(':').map(Number)
  const tStart = th * 60 + tm
  const tEnd = tStart + (duration ?? 30)
  for (const b of existing ?? []) {
    const [bh, bm] = b.time.split(':').map(Number)
    const bStart = bh * 60 + bm
    const bEnd = bStart + b.duration
    if (bStart < tEnd && tStart < bEnd) {
      return Response.json({ error: 'Dit tijdslot is niet meer beschikbaar' }, { status: 409 })
    }
  }

  // Unique booking code
  let code = generateCode()
  for (let i = 0; i < 5; i++) {
    const { data } = await supabaseAdmin.from('bookings').select('id').eq('code', code).single()
    if (!data) break
    code = generateCode()
  }

  const normalizedEmail = entry.email ? entry.email.toLowerCase() : ''

  const { error: insertError } = await supabaseAdmin.from('bookings').insert({
    code,
    name: entry.name,
    phone: entry.phone ?? '',
    email: normalizedEmail,
    service,
    price: price ?? 0,
    duration: duration ?? 30,
    date,
    time,
    notes: entry.note ?? '',
  })
  if (insertError) return Response.json({ error: 'Opslaan mislukt' }, { status: 500 })

  // Delete from waitlist
  await supabaseAdmin.from('waitlist').delete().eq('id', waitlist_id)

  // Send confirmation email
  if (normalizedEmail) {
    const base = process.env.NEXT_PUBLIC_BASE_URL ?? 'http://localhost:3000'
    const cancelUrl = `${base}/?annuleer=${code}`
    const rescheduleUrl = `${base}/?verzet=${code}`
    try {
      await transporter.sendMail({
        from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
        to: normalizedEmail,
        subject: `U bent ingepland op ${formatDateNL(date)} om ${time}`,
        text: [
          `Hallo ${entry.name},`,
          '',
          'Goed nieuws: er is een plek vrijgekomen en u staat nu ingepland bij MoSaidCuts Barbershop.',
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
            <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Hallo ${esc(entry.name)},</p>
            <p style="font-size:15px;line-height:1.6;margin:0 0 20px;">Er is een plek vrijgekomen en u staat nu ingepland.</p>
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

export async function DELETE(request: Request) {
  if (!(await verifyPortalAuth())) {
    return Response.json({ error: 'Niet ingelogd' }, { status: 401 })
  }

  const { id } = await request.json()
  if (!id) return Response.json({ error: 'id vereist' }, { status: 400 })

  await supabaseAdmin.from('waitlist').delete().eq('id', id)
  return Response.json({ success: true })
}
