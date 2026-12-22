// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ChangeReasonDialog } from './ChangeReasonDialog'

describe('ChangeReasonDialog', () => {
  it('needs five characters before it saves, then hands the trimmed reason back', () => {
    const onAnswer = vi.fn()
    render(<ChangeReasonDialog open onAnswer={onAnswer} />)
    const save = screen.getByTestId('change-reason-save') as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.change(screen.getByTestId('change-reason-input'), { target: { value: '  abc ' } })
    expect(save.disabled).toBe(true)
    fireEvent.change(screen.getByTestId('change-reason-input'), { target: { value: '  abc def  ' } })
    fireEvent.click(save)
    expect(onAnswer).toHaveBeenCalledWith('abc def')
  })

  it('answers null on Cancel', () => {
    const onAnswer = vi.fn()
    render(<ChangeReasonDialog open onAnswer={onAnswer} />)
    fireEvent.click(screen.getByTestId('change-reason-cancel'))
    expect(onAnswer).toHaveBeenCalledWith(null)
  })
})
