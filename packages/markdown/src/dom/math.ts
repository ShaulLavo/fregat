export type KatexRenderOptions = {
  readonly displayMode?: boolean
  readonly output?: 'html' | 'mathml' | 'htmlAndMathml'
  readonly throwOnError?: boolean
  readonly strict?: boolean | 'ignore' | 'warn' | 'error'
  readonly trust?: boolean
}

export type KatexRenderer = {
  readonly render: (tex: string, element: HTMLElement, options?: KatexRenderOptions) => void
}

/**
 * Renders TeX directly into a detached or live DOM host via KaTeX's MathML DOM API
 * with `trust: false`, rejecting unsafe TeX HTML/link commands without `innerHTML`.
 */
export function renderMathInto(
  katex: KatexRenderer,
  value: string,
  host: HTMLElement,
  displayMode: boolean,
): void {
  katex.render(value, host, {
    displayMode,
    output: 'mathml',
    throwOnError: false,
    strict: 'ignore',
    trust: false,
  })
}
