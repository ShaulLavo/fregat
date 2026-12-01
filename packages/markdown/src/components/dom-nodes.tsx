import { useLayoutEffect, useRef, type ReactNode } from 'react'

/**
 * Attaches pre-built plain DOM child nodes inside a React island (such as a link
 * component) without requiring the island to expose a DOM ref.
 */
export function DomNodes({ nodes }: { readonly nodes: readonly ChildNode[] }) {
  const ref = useRef<HTMLSpanElement | null>(null)

  useLayoutEffect(() => {
    const host = ref.current
    if (!host) return
    host.replaceChildren(...nodes)
    return () => {
      for (const node of nodes) {
        if (node.parentNode === host) node.remove()
      }
    }
  }, [nodes])

  return <span className='contents' data-md-children='' ref={ref} />
}

/**
 * Renders plain-text children directly as a React string to avoid an extra
 * wrapper span and layout effect, falling back to `DomNodes` for rich DOM.
 */
export function renderDomNodes(nodes: readonly ChildNode[]): ReactNode {
  if (nodes.length === 0) return null
  if (nodes.length === 1 && nodes[0]?.nodeType === 3) {
    return nodes[0].nodeValue ?? ''
  }
  return <DomNodes nodes={nodes} />
}
