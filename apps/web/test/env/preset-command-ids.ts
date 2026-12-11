import { registeredPresetCommandIds } from '../../scripts/generate-preset-runtime'

const ordered = Array.from(registeredPresetCommandIds())
ordered.sort()
console.log(JSON.stringify(ordered))
