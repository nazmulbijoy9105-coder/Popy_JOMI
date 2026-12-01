import { createHmac } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { getTokenFromHeader, verifyToken } from '@/lib/auth'

export const runtime = 'nodejs'

const schema = z.object({
  propertyId: z.string().min(1).max(128),
  prediction: z.record(z.string(), z.unknown()).default({}),
  predictionSchemaVersion: z.string().max(32).default('1.0'),
})

export async function POST(req: NextRequest) {
  try {
    const token = getTokenFromHeader(req.headers.get('authorization'))
    const payload = token ? verifyToken(token) : null
    if (!payload) return NextResponse.json({ error: 'Authentication required' }, { status: 401 })

    const user = await prisma.user.findUnique({ where: { id: payload.userId }, select: { id: true } })
    if (!user) return NextResponse.json({ error: 'User session is no longer valid' }, { status: 401 })

    const data = schema.parse(await req.json())
    const property = await prisma.property.findUnique({ where: { id: data.propertyId }, select: { id: true } })
    if (!property) return NextResponse.json({ error: 'Property not found' }, { status: 404 })

    const evaluateUrl = process.env.NLC_LAND_DOCS_EVALUATE_URL
    const secret = process.env.POPY_NLC_BRIDGE_SECRET
    if (!evaluateUrl || !secret || secret.length < 32) {
      return NextResponse.json({ error: 'Land evidence evaluation bridge is not configured' }, { status: 503 })
    }

    const body = JSON.stringify({
      property_id: data.propertyId,
      prediction: data.prediction,
      prediction_schema_version: data.predictionSchemaVersion,
    })
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
    const response = await fetch(evaluateUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-popy-timestamp': timestamp,
        'x-popy-signature': signature,
      },
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) {
      console.error('NLC evaluation bridge returned', response.status)
      return NextResponse.json({ error: 'Land evidence evaluation service unavailable' }, { status: 502 })
    }
    const assessment = await response.json()

    const saved = await prisma.legalCheck.create({
      data: {
        propertyId: property.id,
        userId: user.id,
        riskScore: typeof assessment.composite_score === 'number' ? Math.round(assessment.composite_score) : null,
        riskLevel: typeof assessment.risk_band === 'string' ? assessment.risk_band : 'NOT_EVALUATED',
        checksPassed: [],
        checksFailed: [],
        warnings: Array.isArray(assessment.limitations) ? assessment.limitations : [],
        reportData: assessment,
      },
    })

    // Never update Property.legalStatus or riskScore from a NOT_EVALUATED response.
    if (assessment.status === 'EVALUATED' && typeof assessment.composite_score === 'number') {
      await prisma.property.update({
        where: { id: property.id },
        data: {
          riskScore: assessment.risk_band === 'GREEN' ? 'low' : assessment.risk_band === 'YELLOW' ? 'medium' : 'high',
          legalStatus: assessment.risk_band === 'RED' || assessment.risk_band === 'BLACK' ? 'disputed' : 'pending',
        },
      })
    }

    return NextResponse.json({ success: true, legalCheckId: saved.id, data: assessment })
  } catch (err: unknown) {
    if (err instanceof z.ZodError) return NextResponse.json({ error: err.flatten() }, { status: 400 })
    console.error('Legal check bridge error:', err)
    return NextResponse.json({ error: 'Legal check failed' }, { status: 500 })
  }
}
