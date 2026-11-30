export type NavigationResult =
  | { readonly status: 'applied' }
  | { readonly status: 'unavailable'; readonly reason: string }
  | { readonly status: 'superseded' }
