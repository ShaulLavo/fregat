import type { ChatWorkLogEntry } from '@/features/chat/utils/work-log'
import { isWorkLogToolEntry } from '@/features/chat/utils/tool-label'

export function activityGroupSummary(activities: readonly ChatWorkLogEntry[]) {
  const tools = activities.filter((activity) => !activity.plan && isWorkLogToolEntry(activity))
  const commands = tools.filter(
    (activity) => activity.command || activity.itemType === 'command_execution',
  ).length
  const edits = tools.filter(
    (activity) => activity.itemType === 'file_change' || activity.tool?.kind === 'edit',
  )
  const files = new Set(edits.flatMap((activity) => activity.changedFiles)).size || edits.length
  const reads = tools.filter((activity) => activity.tool?.kind === 'read').length
  const searches = tools.filter((activity) => activity.tool?.kind === 'search').length
  const others = tools.length - commands - edits.length - reads - searches
  const parts: string[] = []
  if (commands > 0) parts.push(`Ran ${commands} ${commands === 1 ? 'command' : 'commands'}`)
  if (files > 0) parts.push(`Changed ${files} ${files === 1 ? 'file' : 'files'}`)
  if (reads > 0) parts.push(`Read ${reads} ${reads === 1 ? 'file' : 'files'}`)
  if (searches > 0) parts.push(`Searched ${searches} ${searches === 1 ? 'time' : 'times'}`)
  if (others > 0) parts.push(`Used ${others} ${others === 1 ? 'tool' : 'tools'}`)
  if (parts.length === 0) return `${activities.length} steps`

  return parts.join(' · ')
}
