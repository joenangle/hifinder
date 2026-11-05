import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import AdminPage from '../page'

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { isAdmin: true }, status: 'authenticated' }),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/admin/ComponentsTable', () => ({ default: () => null }))
vi.mock('@/components/admin/ComponentForm', () => ({ default: () => null }))
vi.mock('@/components/admin/FlaggedListingsTab', () => ({ default: () => null }))

const LIST = '/api/admin/component-candidates?'

const row = (status: string) => ({
  id: 'c1',
  brand: 'FiiO',
  model: 'FT1',
  category: 'cans',
  status,
  listing_count: 2,
  quality_score: 50,
  review_evidence: { pipeline_version: 'v1', stage: 'ai', gate: { status, failed: [] } },
})

const listBody = (url: string) => {
  const status = new URL(url, 'http://x').searchParams.get('status')
  return {
    candidates: status === 'pending' ? [] : [row('approved')],
    summary: { total: 1, byStatus: { pending: 0, approved: 1, rejected: 0, needs_research: 0, merged: 0 }, avgQualityScore: 50 },
  }
}

let fetchMock: ReturnType<typeof vi.fn>
let detailStatus: string
const listCalls = () =>
  fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith(LIST))

const openTab = async () => {
  render(<AdminPage />)
  fireEvent.click(await screen.findByRole('button', { name: /Component Candidates/ }))
  return screen.findByLabelText('Status')
}

beforeEach(() => {
  detailStatus = 'approved'
  fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith(LIST)) return new Response(JSON.stringify(listBody(url)))
    if (url.startsWith('/api/admin/flagged-listings')) {
      return new Response(JSON.stringify({ summary: { totalPending: 0 } }))
    }
    if (url === '/api/admin/component-candidates/c1') {
      return new Response(JSON.stringify({ candidate: row(detailStatus), triggeringListings: [] }))
    }
    return new Response('[]')
  })
  vi.stubGlobal('fetch', fetchMock)
})

describe('admin candidates status selector', () => {
  it('lists pending by default', async () => {
    const select = await openTab()
    expect((select as HTMLSelectElement).value).toBe('pending')
    expect(listCalls()).toEqual([`${LIST}status=pending&sortBy=listing_count&sortOrder=desc`])
    expect(screen.getByText('No pending candidates')).toBeInTheDocument()
  })

  it.each(['approved', 'merged', 'rejected', 'needs_research', 'all'])('fetches status %s and shows its evidence', async (value) => {
    fireEvent.change(await openTab(), { target: { value } })
    await waitFor(() => expect(listCalls()).toContain(`${LIST}status=${value}&sortBy=listing_count&sortOrder=desc`))
    expect(await screen.findByText(/Review gate: approved/)).toBeInTheDocument()
  })

  it('uses the selected status when an action refreshes the list', async () => {
    vi.stubGlobal('confirm', () => true)
    vi.stubGlobal('alert', () => undefined)
    detailStatus = 'needs_research'
    fireEvent.change(await openTab(), { target: { value: 'needs_research' } })
    fireEvent.click(await screen.findByText('FiiO FT1'))
    const reject = await screen.findByRole('button', { name: /Reject/ })
    fetchMock.mockClear()
    fireEvent.click(reject)
    await waitFor(() => expect(listCalls()).toEqual([`${LIST}status=needs_research&sortBy=listing_count&sortOrder=desc`]))
  })

  it.each(['approved', 'merged'])('hides approve and reject on a %s row', async (value) => {
    detailStatus = value
    fireEvent.change(await openTab(), { target: { value } })
    fireEvent.click(await screen.findByText('FiiO FT1'))
    await screen.findByText('Category') // the details panel has rendered
    expect(screen.queryByRole('button', { name: /Reject/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()
  })
})
