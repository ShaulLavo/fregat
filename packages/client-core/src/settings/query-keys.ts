export const settingsKeys = {
  all: ['settings'] as const,
  documents: () => ['settings', 'document'] as const,
  document: (environmentId: string) => ['settings', 'document', environmentId] as const,
  recovery: (environmentId: string, generation: string) =>
    ['settings', 'recovery', environmentId, generation] as const,
}
