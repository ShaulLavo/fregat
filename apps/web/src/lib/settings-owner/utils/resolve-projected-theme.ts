import { resolveThemeSettings, type ColorMode } from '@workspace/contracts'
import type { SettingsProjection } from '@workspace/client-core/settings/projection'

const resolvedByMode: Record<ColorMode, WeakMap<SettingsProjection, SettingsProjection>> = {
  dark: new WeakMap(),
  light: new WeakMap(),
}

/** Caches theme-resolved projections per color mode so every row shares one reference. */
export function resolveProjectedTheme(
  projection: SettingsProjection,
  systemMode: ColorMode,
): SettingsProjection {
  const cache = resolvedByMode[systemMode]
  const cached = cache.get(projection)
  if (cached) return cached

  const resolvedValues = resolveThemeSettings(projection.values, systemMode, projection.layers)
  const resolved =
    resolvedValues === projection.values ? projection : { ...projection, values: resolvedValues }
  cache.set(projection, resolved)
  return resolved
}
