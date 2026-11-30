import type { CommandMetadata } from '@workspace/client-core/commands/metadata'
import { workbenchCommandMetadata } from '@workspace/client-core/commands/workbench'
import {
  selectItemMetadata,
  sidebarPanelMetadata,
  workspaceCommandMetadata,
} from '@workspace/client-core/commands/workspace'
import {
  ArticleIcon,
  ArrowClockwiseIcon,
  ArrowCounterClockwiseIcon,
  BracketsCurlyIcon,
  CardsIcon,
  ChatCircleIcon,
  CheckIcon,
  FilePlusIcon,
  FilesIcon,
  FolderPlusIcon,
  PlayIcon,
  ClockCounterClockwiseIcon,
  CommandIcon,
  ColumnsIcon,
  CrosshairIcon,
  DesktopIcon,
  DownloadSimpleIcon,
  FileMagnifyingGlassIcon,
  FloppyDiskBackIcon,
  FloppyDiskIcon,
  FolderOpenIcon,
  GaugeIcon,
  PlugsConnectedIcon,
  GitForkIcon,
  GitPullRequestIcon,
  GearSixIcon,
  GitDiffIcon,
  ImageIcon,
  MoonIcon,
  PaletteIcon,
  SwatchesIcon,
  SidebarSimpleIcon,
  SquareHalfBottomIcon,
  SquaresFourIcon,
  SunIcon,
  TerminalIcon,
  TextAaIcon,
  XIcon,
  type Icon,
} from '@phosphor-icons/react'
import { ITEM_POSITIONS } from '@/keymap/types'

export const baseWorkspaceCommands = [
  workspaceCommandMetadata['workspace.fixDiagnostic'],
  workspaceCommandMetadata['workspace.toggleCheckpointChange'],
  {
    ...workspaceCommandMetadata['workspace.undoWorkspaceEdit'],
    icon: ArrowCounterClockwiseIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.redoWorkspaceEdit'],
    icon: ArrowClockwiseIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.undoSessionAction'],
    icon: ArrowCounterClockwiseIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.redoSessionAction'],
    icon: ArrowClockwiseIcon,
  },
  {
    ...workspaceCommandMetadata['fileTree.undo'],
    icon: ArrowCounterClockwiseIcon,
  },
  {
    ...workspaceCommandMetadata['fileTree.redo'],
    icon: ArrowClockwiseIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showQuickAccess'],
    icon: FileMagnifyingGlassIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showCommandPalette'],
    icon: CommandIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.selectAppColors'],
    icon: PaletteIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.selectThemeBundle'],
    icon: SwatchesIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.openThemeStudio'],
    icon: PaletteIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.selectWallpaper'],
    icon: ImageIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.runProjectScript'],
    icon: PlayIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.switchSession'],
    icon: ChatCircleIcon,
  },
  {
    ...workbenchCommandMetadata['workspace.goToLine'],
    undoCategory: 'view-only',
    keepsPaletteOpen: true,
    when: ['fileBackedTab'],
    icon: CrosshairIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showUnicodeSettings'],
    icon: GearSixIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showFontSettings'],
    icon: GearSixIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showWatchSettings'],
    icon: GearSixIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.cloneRepository'],
    icon: GitForkIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.startPullRequestSession'],
    icon: GitPullRequestIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showUsage'],
    icon: GaugeIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showMcpServers'],
    icon: PlugsConnectedIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showTransparencySettings'],
    icon: GearSixIcon,
  },
  {
    ...workbenchCommandMetadata['fileTree.newFile'],
    undoCategory: 'file-operation',
    when: ['workspaceOpen', 'workspaceMutable'],
    icon: FilePlusIcon,
  },
  {
    ...workbenchCommandMetadata['fileTree.newFolder'],
    undoCategory: 'file-operation',
    when: ['workspaceOpen', 'workspaceMutable'],
    icon: FolderPlusIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showSettings'],
    icon: GearSixIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.openFilePicker'],
    icon: FolderOpenIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.openSearchEditor'],
    icon: FileMagnifyingGlassIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.quickOpenPreviousEditor'],
    icon: ClockCounterClockwiseIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.quickOpenView'],
    icon: SquaresFourIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.gotoSymbol'],
    icon: BracketsCurlyIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showAllEditors'],
    icon: CardsIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.saveFile'],
    icon: FloppyDiskIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.saveAllFiles'],
    icon: FloppyDiskBackIcon,
  },
  workspaceCommandMetadata['workspace.compareWithSaved'],
  {
    ...workspaceCommandMetadata['workspace.showHistory'],
    icon: ClockCounterClockwiseIcon,
  },
  workspaceCommandMetadata['workspace.historyBack'],
  workspaceCommandMetadata['workspace.historyForward'],
  workspaceCommandMetadata['workspace.openFileAtHead'],
  {
    ...workspaceCommandMetadata['workspace.revertFile'],
    icon: ArrowCounterClockwiseIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.reopenClosedEditor'],
    icon: ArrowClockwiseIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.addSelectionToChat'],
    icon: ChatCircleIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.showSpellingSuggestions'],
    icon: TextAaIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.toggleMarkdownRenderedPane'],
    icon: ColumnsIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.cycleMarkdownView'],
    icon: ArticleIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.addFileToChat'],
    icon: ChatCircleIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.toggleSidebarVisibility'],
    icon: SidebarSimpleIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.togglePanel'],
    icon: SquareHalfBottomIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.splitEditorRight'],
    icon: FilesIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.splitEditorDown'],
    icon: FilesIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.moveTabToGroup'],
    icon: FilesIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.focusFirstEditorGroup'],
    icon: CrosshairIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.focusSecondEditorGroup'],
    icon: CrosshairIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.focusThirdEditorGroup'],
    icon: CrosshairIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.focusEditor'],
    icon: CrosshairIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.focusFileTree'],
    icon: CrosshairIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.findInFileTree'],
    icon: FileMagnifyingGlassIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.revealActiveFileInTree'],
    icon: CrosshairIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.focusGit'],
    icon: CrosshairIcon,
  },
  workspaceCommandMetadata['workspace.copyAddress'],
  workspaceCommandMetadata['workspace.navigateBack'],
  workspaceCommandMetadata['workspace.navigateForward'],
  workspaceCommandMetadata['workspace.revealChat'],
  workspaceCommandMetadata['workspace.revealTerminal'],
  {
    ...workspaceCommandMetadata['workspace.newTerminal'],
    icon: TerminalIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.killTerminal'],
    icon: XIcon,
  },
  workspaceCommandMetadata['workspace.focusNextTerminal'],
  workspaceCommandMetadata['workspace.focusPreviousTerminal'],
  {
    ...workspaceCommandMetadata['workspace.closeCurrentTab'],
    icon: XIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.newChat'],
    icon: ChatCircleIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.acceptCommitMessage'],
    icon: CheckIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.discardCommitMessage'],
    icon: XIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.toggleDiffViewMode'],
    icon: GitDiffIcon,
  },
  workspaceCommandMetadata['workspace.toggleUiMode'],
  workspaceCommandMetadata['workspace.showChatMode'],
  workspaceCommandMetadata['workspace.showWorkbenchMode'],
  {
    ...workspaceCommandMetadata['workspace.selectColorMode'],
    icon: PaletteIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.selectColorTheme'],
    icon: PaletteIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.setDarkTheme'],
    icon: MoonIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.setLightTheme'],
    icon: SunIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.setSystemTheme'],
    icon: DesktopIcon,
  },
  {
    ...workspaceCommandMetadata['wallpaper.next'],
    icon: ImageIcon,
  },
  {
    ...workspaceCommandMetadata['workspace.toggleWallpaper'],
    icon: ImageIcon,
  },
  workspaceCommandMetadata['workspace.newSession'],
  {
    ...workspaceCommandMetadata['workspace.exportTranscript'],
    icon: DownloadSimpleIcon,
  },
  workspaceCommandMetadata['workspace.nextItem'],
  workspaceCommandMetadata['workspace.previousItem'],
  workspaceCommandMetadata['workspace.toggleSessionRail'],
] satisfies readonly (CommandMetadata & { readonly icon?: Icon })[]

export const positionedWorkspaceCommands = ITEM_POSITIONS.map((position) => ({
  position,
  item: selectItemMetadata(position),
  panel: sidebarPanelMetadata(position),
}))
type PositionedCommands = (typeof positionedWorkspaceCommands)[number]
type WorkspaceCommand =
  | (typeof baseWorkspaceCommands)[number]
  | PositionedCommands['item' | 'panel']
const baseCommands: readonly WorkspaceCommand[] = baseWorkspaceCommands

export const workspaceCommands = baseCommands.concat(
  positionedWorkspaceCommands.map(({ item }) => item),
  positionedWorkspaceCommands.map(({ panel }) => panel),
)
