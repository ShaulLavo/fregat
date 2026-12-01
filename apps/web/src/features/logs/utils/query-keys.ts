// Consumed across features/logs/*; knip mis-reports this self-referential object const as unused.
export const logsKeys = {
  all: ['logs'] as const,
  panelModule: ['logs', 'panel-module'] as const,
}
