import { describe, it, expect } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import ProductPicture from './ProductPicture'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const img = () => screen.getByTestId('product-picture').querySelector('img')
const icon = () => screen.getByTestId('product-picture').querySelector('svg')

describe('ProductPicture', () => {
  it('shows our own copy, and no icon', () => {
    render(<ProductPicture id={A} />)
    expect(img()).toHaveAttribute('src', `/api/pictures/${A}`)
    expect(icon()).toBeNull()
  })

  it.each([null, undefined])('an item without one gets the tile (%s)', id => {
    render(<ProductPicture id={id} />)
    expect(img()).toBeNull()
    expect(icon()).toBeInTheDocument()
  })

  it("one that doesn't load gives way to the tile, and a new one is tried", () => {
    const { rerender } = render(<ProductPicture id={A} />)
    fireEvent.error(img()!)
    expect(img()).toBeNull()
    expect(icon()).toBeInTheDocument()
    rerender(<ProductPicture id={A} />)
    expect(img()).toBeNull()
    rerender(<ProductPicture id={B} />)
    expect(img()).toHaveAttribute('src', `/api/pictures/${B}`)
  })

  it('takes the same room with a picture and without', () => {
    const { rerender } = render(<ProductPicture id={A} />)
    const withOne = screen.getByTestId('product-picture').className
    rerender(<ProductPicture id={null} />)
    expect(screen.getByTestId('product-picture').className).toBe(withOne)
  })
})
