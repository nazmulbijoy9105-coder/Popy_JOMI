import { createHmac, timingSafeEqual } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'

export const runtime = 'nodejs'

const bodySchema = z.object({ propertyId: z.string().min(1).max(128) })

function verifyServiceSignature(rawBody: string, timestamp: string | null, signature: string | null) {
  const secret = process.env.POPY_NLC_BRIDGE_SECRET
  if (!secret || secret.length < 32 || !timestamp || !signature) return false
  const seconds = Number(timestamp)
  if (!Number.isInteger(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest()
  let supplied: Buffer
  try { supplied = Buffer.from(signature, 'hex') } catch { return false }
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  if (!verifyServiceSignature(rawBody, req.headers.get('x-popy-timestamp'), req.headers.get('x-popy-signature'))) {
    return NextResponse.json({ status: 'UNAUTHORIZED', error: 'Invalid service authentication' }, { status: 401 })
  }

  try {
    const { propertyId } = bodySchema.parse(JSON.parse(rawBody))
    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: {
        id: true, title: true, location: true, area: true, district: true,
        division: true, type: true, source: true, sourceUrl: true,
        isVerified: true, legalStatus: true, createdAt: true, updatedAt: true,
      },
    })
    if (!property) return NextResponse.json({ status: 'NOT_FOUND' }, { status: 404 })

    // Current POPY schema stores listings, not authoritative deed/khatian/registry records.
    // Never infer title, ownership, registration or mutation from listing fields.
    return NextResponse.json({
      status: 'PROPERTY_RECORD_FOUND',
      property,
      grounding: {
        listingRecord: 'FOUND',
        deedRegistration: 'NOT_AVAILABLE',
        registeredOwner: 'NOT_AVAILABLE',
        khatianChain: 'NOT_AVAILABLE',
        mutationRecord: 'NOT_AVAILABLE',
        authoritativeOwnershipConclusion: false,
      },
      limitations: ['A property listing is not proof of title, registration, ownership, mutation or absence of encumbrances.'],
    })
  } catch (error) {
    if (error instanceof z.ZodError) return NextResponse.json({ error: error.flatten() }, { status: 400 })
    return NextResponse.json({ error: 'Property grounding lookup failed' }, { status: 500 })
  }
}
