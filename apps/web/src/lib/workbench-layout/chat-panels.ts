export type ChatModeToolTab =
  | 'editor'
  | 'files'
  | 'git'
  | 'logs'
  | 'problems'
  | 'search'
  | 'terminal'

export type ChatModePanels = {
  readonly activeToolTab: ChatModeToolTab
  readonly sessionRailOpen: boolean
  readonly toolPaneOpen: boolean
}
