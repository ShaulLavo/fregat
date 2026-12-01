import { useSettingValue } from '@/hooks/use-setting-value'
import { logsFilterDefaults } from '@/features/logs/utils/filter-params'
import { useRouteSelection } from '@/lib/navigation/route-selection'

export function useLogsFilters() {
  const filters = useRouteSelection((state) => state.logs)
  const slowMs = useSettingValue('logs.slowThresholdMs')
  const timeRange = useSettingValue('logs.defaultTimeRange')
  return filters ?? logsFilterDefaults(slowMs, timeRange)
}
