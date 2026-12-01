export { prefixFragmentHref } from './sanitize-schema'

/**
 * Presentation the pipeline owns. Applied during DOM emission and after
 * sanitization on surviving raw HTML elements; interactive slots receive
 * these as `className` and may merge or replace them.
 */
export const MARKDOWN_CLASS_NAMES: Readonly<Record<string, string>> = {
  a: 'wrap-anywhere font-medium text-primary underline',
  blockquote: 'my-4 border-l-4 border-muted-foreground/30 pl-4 text-muted-foreground italic',
  code: 'rounded-md bg-muted px-1.5 py-0.5 font-mono text-sm',
  h1: 'mt-6 mb-2 font-semibold text-3xl',
  h2: 'mt-6 mb-2 font-semibold text-2xl',
  h3: 'mt-6 mb-2 font-semibold text-xl',
  h4: 'mt-6 mb-2 font-semibold text-lg',
  h5: 'mt-6 mb-2 font-semibold text-base',
  h6: 'mt-6 mb-2 font-semibold text-sm',
  hr: 'my-6 h-px border-0 bg-muted',
  img: 'my-4 max-w-full rounded-lg',
  li: 'py-1 [&>p]:inline',
  ol: 'list-inside list-decimal whitespace-normal [li_&]:pl-6',
  pre: 'my-4 overflow-x-auto rounded-md bg-background p-4 text-sm',
  strong: 'font-semibold',
  sub: 'text-sm',
  sup: 'text-sm',
  table: 'w-full',
  tbody: '[&>tr:nth-child(even)]:bg-muted/40',
  td: 'px-4 py-2 text-sm',
  th: 'whitespace-nowrap px-4 py-2 text-left font-semibold text-sm',
  thead: 'bg-muted/80',
  ul: 'list-inside list-disc whitespace-normal [li_&]:pl-6',
}

export const MARKDOWN_TABLE_WRAPPER_CLASS_NAME = 'my-4 overflow-x-auto rounded-md bg-background'
