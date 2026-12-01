// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { DashCard, DeltaChip, Headline } from './DashCard'

describe('DashCard skin', () => {
  it('shows the label as a card title and tints the icon tile from the accent', () => {
    const { container } = render(
      <DashCard label="Revenue" icon={<span>i</span>} accent="var(--tms-chart-5)" testId="rev">
        <Headline value="$1,000" delta="+$10" deltaDir="up" caption="vs last month" />
      </DashCard>,
    )
    expect(screen.getByText('Revenue').className).toContain('dash-card-label')
    expect(screen.getByText('$1,000').className).toContain('dash-headline')
    const card = container.querySelector('[data-testid="rev"]') as HTMLElement
    expect(card.style.getPropertyValue('--dash-accent')).toBe('var(--tms-chart-5)')
    expect(container.querySelector('.dash-card-icon')).not.toBeNull()
  })

  it('leaves the accent unset so the icon tile falls back to the primary blue', () => {
    const { container } = render(<DashCard label="Vendor bills" icon={<span>i</span>} testId="v"><div /></DashCard>)
    const card = container.querySelector('[data-testid="v"]') as HTMLElement
    expect(card.style.getPropertyValue('--dash-accent')).toBe('')
  })

  it('draws the delta as a tinted pill with the arrow for its direction', () => {
    render(<><DeltaChip delta="+5" dir="up" /><DeltaChip delta="−3" dir="down" /><DeltaChip delta="0" dir="neutral" /></>)
    expect(screen.getByText(/\+5/).textContent).toContain('▲')
    expect(screen.getByText(/−3/).textContent).toContain('▼')
    expect(screen.getByText('0').className).toContain('dash-delta')
  })
})
