export const dynamic = 'force-dynamic'

import { supabaseAdmin } from '@/lib/supabase'
import { transporter } from '@/lib/mailer'
import { rateLimit } from '@/lib/rate-limit'
import crypto from 'crypto'

export async function POST(request: Request) {
  const { email } = await request.json()
  if (!email || typeof email !== 'string' || email.length > 254) {
    return Response.json({ error: 'email vereist' }, { status: 400 })
  }

  const lowerEmail = email.toLowerCase().trim()

  if (!rateLimit(`verify-send:${lowerEmail}`, 3, 10 * 60 * 1000)) {
    return Response.json({ error: 'Te veel pogingen, probeer het later opnieuw.' }, { status: 429 })
  }

  const { data: banned } = await supabaseAdmin
    .from('banned_emails').select('id').eq('email', lowerEmail).single()
  if (banned) return Response.json({ banned: true }, { status: 403 })

  const code = String(Math.floor(100000 + Math.random() * 900000))
  const codeHash = crypto.createHash('sha256').update(code).digest('hex')
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()

  await supabaseAdmin.from('verification_codes').delete().eq('email', lowerEmail)

  const { error } = await supabaseAdmin.from('verification_codes').insert({
    email: lowerEmail, code: codeHash, expires_at: expiresAt, used: false,
  })

  if (error) return Response.json({ error: 'Database fout' }, { status: 500 })

  try {
    await transporter.sendMail({
      from: `MoSaidCuts <${process.env.GMAIL_USER}>`,
      to: email,
      subject: `Bevestigingscode ${code} voor uw afspraak`,
      text: [
        'MoSaidCuts Barbershop',
        '',
        'Uw bevestigingscode is: ' + code,
        '',
        'Vul deze code in op de website om uw afspraak te bevestigen.',
        'De code is 10 minuten geldig.',
        '',
        'Heeft u geen afspraak aangevraagd? Dan kunt u dit bericht negeren.',
      ].join('\n'),
      html: `
        <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2937;">
          <p style="font-size:16px;font-weight:600;margin:0 0 24px;">MoSaidCuts Barbershop</p>
          <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Uw bevestigingscode is:</p>
          <p style="font-size:26px;font-weight:700;letter-spacing:4px;margin:0 0 16px;color:#111827;">${code}</p>
          <p style="font-size:15px;line-height:1.6;margin:0 0 16px;">Vul deze code in op de website om uw afspraak te bevestigen. De code is 10 minuten geldig.</p>
          <p style="font-size:13px;line-height:1.6;color:#6b7280;margin:24px 0 0;border-top:1px solid #e5e7eb;padding-top:16px;">
            Heeft u geen afspraak aangevraagd? Dan kunt u dit bericht negeren.
          </p>
        </div>
      `,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[MoSaidCuts] Mail fout:', msg)
  }

  return Response.json({ success: true, emailSent: true })
}
