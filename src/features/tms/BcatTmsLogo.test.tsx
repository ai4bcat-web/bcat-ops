// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { BcatTmsLogo } from './BcatTmsLogo'

describe('BcatTmsLogo', () => {
  it('is one labelled image-like unit: the BCAT mark and the word TMS', () => {
    const { container } = render(<BcatTmsLogo />)
    expect(screen.getByRole('img', { name: 'BCAT TMS' })).toBeTruthy()
    expect(container.querySelector('.tms-brand-mark img')).toBeTruthy()
    expect(container.querySelector('.tms-brand-tms')?.textContent).toBe('TMS')
  })
})
