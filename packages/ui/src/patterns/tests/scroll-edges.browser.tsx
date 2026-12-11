import '@workspace/ui/globals.css'
import { afterEach, expect, it } from 'vitest'
import { commands } from 'vitest/browser'
import { mount } from '../../../test/render'

declare module 'vitest/browser' {
  interface BrowserCommands {
    rowPointer(selector: string, pressed: boolean): Promise<void>
  }
}

const CLEAR = 'rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)'
const cleanups: Array<() => void> = []
afterEach(async () => {
  await commands.rowPointer('body', false)
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function Scroller({
  rows,
  className = '',
}: {
  readonly rows: number
  readonly className?: string
}) {
  return (
    <div id='scroller' className={`scroll-fade h-40 w-60 overflow-y-auto ${className}`}>
      {Array.from({ length: rows }, (_, index) => (
        <div className='h-6' key={index}>
          Row {index}
        </div>
      ))}
    </div>
  )
}

function render(rows: number, className?: string) {
  const mounted = mount(<Scroller rows={rows} className={className} />)
  cleanups.push(mounted.unmount)
  return mounted.container.querySelector<HTMLElement>('#scroller')!
}

async function frames() {
  for (let index = 0; index < 3; index += 1)
    await new Promise((resolve) => requestAnimationFrame(resolve))
}

function fade(element: HTMLElement) {
  const style = getComputedStyle(element)
  return {
    top: style.getPropertyValue('--scroll-fade-top'),
    bottom: style.getPropertyValue('--scroll-fade-bottom'),
  }
}

// Flaked once under load: bottom read '0.25px' at the end, i.e. scrollTop 1px short of the
// timeline's end (24px over 96px). ~385 runs, 28 cores pegged and fractional boxes did not reproduce it.
it('fades only the edge content lies past', async () => {
  const scroller = render(100)
  await frames()
  expect(fade(scroller)).toEqual({ top: '0px', bottom: '24px' })

  scroller.scrollTop = 600
  await frames()
  expect(fade(scroller)).toEqual({ top: '24px', bottom: '24px' })

  scroller.scrollTop = scroller.scrollHeight
  await frames()
  expect(fade(scroller)).toEqual({ top: '24px', bottom: '0px' })
})

it('leaves a list that fits crisp', async () => {
  const scroller = render(3)
  await frames()
  expect(fade(scroller)).toEqual({ top: '0px', bottom: '0px' })
})

it.each([
  ['96px', 96],
  ['600px', 600],
  ['the end', Number.MAX_SAFE_INTEGER],
])('drops both fades once a list scrolled to %s shrinks to fit', async (_, offset) => {
  const scroller = render(100)
  scroller.scrollTop = offset
  await frames()
  expect(fade(scroller).top).toBe('24px')

  while (scroller.childElementCount > 3) scroller.lastElementChild!.remove()
  await frames()
  expect(fade(scroller)).toEqual({ top: '0px', bottom: '0px' })
})

it('shows the thin thumb only while the pointer is inside', async () => {
  const scroller = render(100)
  expect(getComputedStyle(scroller).scrollbarWidth).toBe('thin')
  expect(getComputedStyle(scroller).scrollbarColor).toBe(CLEAR)

  await commands.rowPointer('#scroller', false)
  expect(getComputedStyle(scroller).scrollbarColor).not.toBe(CLEAR)
})

it('keeps a pinned view thumbless under the pointer', async () => {
  const scroller = render(100, 'scroll-pinned')
  await commands.rowPointer('#scroller', false)
  expect(getComputedStyle(scroller).scrollbarColor).toBe(CLEAR)
  expect(getComputedStyle(scroller).scrollbarWidth).toBe('thin')
})
