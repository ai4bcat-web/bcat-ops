// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Donut } from './Donut'
import { ringSegmentPath } from './donutMath'

describe('ringSegmentPath', () => {
  it('draws a quarter ring from 12 o\'clock to 3 o\'clock', () => {
    expect(ringSegmentPath(0, 0.25, 56, 37)).toBe('M 60.000 4.000 A 56 56 0 0 1 116.000 60.000 L 97.000 60.000 A 37 37 0 0 0 60.000 23.000 Z')
  })
})

describe('Donut', () => {
  it('draws one segment per slice with a value and shows the centre text', () => {
    const { container } = render(
      <Donut label="Status" slices={[{ key: 'a', value: 3, color: 'red' }, { key: 'b', value: 0, color: 'blue' }, { key: 'c', value: 1, color: 'green' }]}>
        <span>4</span>
      </Donut>,
    )
    expect(screen.getByRole('img', { name: 'Status' })).toBeTruthy()
    expect(container.querySelectorAll('svg path')).toHaveLength(2)
    expect(container.querySelector('.dash-donut-center')?.textContent).toBe('4')
  })

  it('draws a plain grey ring when no slice has a value', () => {
    const { container } = render(<Donut label="Empty" slices={[{ key: 'a', value: 0, color: 'red' }]} />)
    expect(container.querySelectorAll('svg path')).toHaveLength(1)
    expect(container.querySelector('path')?.getAttribute('fill')).toBe('var(--tms-chart-9)')
  })
})
