import { NextResponse } from 'next/server'
import { invalidateRecommendationCache } from '@/lib/cache-recommendations'
import { requireAdmin } from '@/lib/auth'
import { supabaseServer } from '@/lib/supabase-server'
import { insertComponentFromCandidate } from '@/lib/candidate-review/insert-component'

/**
 * POST /api/admin/component-candidates/[id]/approve
 * Approve candidate and insert into components table
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Protect endpoint
    const session = await requireAdmin()
    if (!session) {
      return NextResponse.json(
        { error: 'Unauthorized - Admin access only' },
        { status: 401 }
      )
    }

    const { id } = await params

    // Get candidate
    const { data: candidate, error: fetchError } = await supabaseServer
      .from('new_component_candidates')
      .select('*')
      .eq('id', id)
      .single()

    if (fetchError) throw fetchError

    if (!candidate) {
      return NextResponse.json(
        { error: 'Candidate not found' },
        { status: 404 }
      )
    }

    // Check if already approved
    if (candidate.status === 'approved') {
      return NextResponse.json(
        { error: 'Candidate already approved' },
        { status: 400 }
      )
    }

    // Validate required fields
    if (!candidate.brand || !candidate.model || !candidate.category) {
      return NextResponse.json(
        { error: 'Missing required fields: brand, model, or category' },
        { status: 400 }
      )
    }

    // Insert into components table
    const newComponentData = await insertComponentFromCandidate(supabaseServer, candidate)

    // Update candidate status
    const { error: updateError } = await supabaseServer
      .from('new_component_candidates')
      .update({
        status: 'approved',
        reviewed_at: new Date().toISOString(),
        reviewed_by: session.user.email
      })
      .eq('id', id)

    if (updateError) throw updateError

    invalidateRecommendationCache()

    // TODO: Update any trigger listings to point to new component
    // This would require storing the original listing IDs, which we might want to add later

    return NextResponse.json({
      success: true,
      component: newComponentData,
      message: `Successfully approved and created: ${newComponentData.brand} ${newComponentData.name}`
    })

  } catch (error) {
    console.error('Error approving component candidate:', error)

    // Check for duplicate error
    if (error && typeof error === 'object' && 'code' in error) {
      const pgError = error as { code: string; message: string }
      if (pgError.code === '23505') {
        return NextResponse.json(
          { error: 'Component already exists in database' },
          { status: 409 }
        )
      }
    }

    return NextResponse.json(
      { error: 'Failed to approve component candidate' },
      { status: 500 }
    )
  }
}
