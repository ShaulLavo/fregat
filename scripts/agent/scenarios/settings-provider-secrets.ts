import { ok, strictEqual } from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'

import { platformHomePath } from '../../../apps/server/src/home'
import { selectors } from '../selectors'
import type { Scenario } from './index'

const INSTANCE_ID = 'codex-secrets-demo'
const VARIABLE_NAME = 'CODEX_API_KEY'
const RAW_REJECTED_SECRET = 'sk-raw-rejected-browser'
const FIRST_SECRET = 'sk-browser-scenario-first'
const SECOND_SECRET = 'sk-browser-scenario-second'

export const settingsProviderSecrets: Scenario = {
  name: 'settings-provider-secrets',
  description:
    'Declares a provider variable in user settings, rejects raw credential entry in settings.json, and sets, replaces, and clears the secret through the dedicated Settings › Providers control.',
  requiresIsolatedServer: true,
  async run(page, { step, server }) {
    ok(server, 'settings-provider-secrets uses this run’s isolated API')
    const settingsFile = platformHomePath('settings.json')
    const secretsFile = platformHomePath('secrets.json')
    const originalSettings = await readFile(settingsFile, 'utf8').catch(() => '{}\n')
    const declaredDoc = `${JSON.stringify(
      {
        'providers.instances': [
          {
            driverKind: 'codex',
            displayLabel: 'Codex Secrets Demo',
            enabled: false,
            environment: [{ name: VARIABLE_NAME, value: '' }],
            providerInstanceId: INSTANCE_ID,
          },
        ],
      },
      null,
      2,
    )}\n`

    try {
      await writeFile(settingsFile, declaredDoc, 'utf8')
      await page.keyboard.press('Control+,')
      await selectors.settingsSearch(page).waitFor({ timeout: 10_000 })

      // Attempt to save a literal credential in the raw user settings.json tab -> rejected cleanly.
      await selectors.settingsScopeTab(page, 'User').click()
      await selectors.settingsJsonView(page).click()
      await selectors.editorRows(page).filter({ hasText: VARIABLE_NAME }).waitFor({
        timeout: 15_000,
      })
      await selectors.settingsEditableViewport(page).click()
      await page.keyboard.press('Control+a')
      await page.keyboard.insertText(
        declaredDoc.replace('"value": ""', `"value": "${RAW_REJECTED_SECRET}"`),
      )
      await page.keyboard.press('Control+s')

      const rejectedToast = selectors.toast(page, 'Save failed')
      await rejectedToast.waitFor({ timeout: 10_000 })
      const toastText = await rejectedToast.innerText()
      ok(
        toastText.includes('Provider credentials cannot be saved in settings'),
        `expected credential rejection message: ${toastText}`,
      )
      ok(
        toastText.includes('Settings › Providers'),
        `expected credential control hint: ${toastText}`,
      )
      const secretsAfterRawSave = await readFile(secretsFile, 'utf8').catch(() => '{}')
      const parsedSecretsAfterRawSave = JSON.parse(secretsAfterRawSave) as Record<string, unknown>
      ok(
        !Object.keys(parsedSecretsAfterRawSave).some((key) => key.startsWith('providers.env.')),
        `rejected raw save must not write provider secrets: ${secretsAfterRawSave}`,
      )
      ok(
        !secretsAfterRawSave.includes(RAW_REJECTED_SECRET),
        'rejected raw save must not store the submitted credential',
      )
      strictEqual(await readFile(settingsFile, 'utf8'), declaredDoc)
      await step('raw-credential-rejected')

      // Undo the rejected edit and switch back to the Settings form.
      await page.keyboard.press('Control+z')
      await selectors.settingsFormView(page).click()
      await selectors.settingsSearch(page).fill('providers')

      const row = selectors.settingsProviderRow(page, INSTANCE_ID)
      await row.waitFor({ timeout: 10_000 })
      await row.getByText('Not set', { exact: true }).waitFor({ timeout: 10_000 })
      await step('declared-unset')

      // Set the credential via the transient password input.
      await selectors.providerSecretButton(row, `Set ${VARIABLE_NAME}`).click()
      const setInput = selectors.providerSecretInput(row, `Set ${VARIABLE_NAME} credential`)
      await setInput.waitFor({ timeout: 5_000 })
      strictEqual(await setInput.getAttribute('type'), 'password')
      await setInput.fill(FIRST_SECRET)
      await step('set-form-open')
      await selectors.providerSecretButton(row, 'Save').click()

      await row.getByText('Set', { exact: true }).waitFor({ timeout: 10_000 })
      await setInput.waitFor({ state: 'hidden', timeout: 5_000 })
      ok(existsSync(secretsFile), 'secrets.json created on credential set')
      strictEqual((await stat(secretsFile)).mode & 0o777, 0o600)
      const settingsText = await readFile(settingsFile, 'utf8')
      ok(!settingsText.includes(FIRST_SECRET), 'settings.json never stores the credential')
      const secretsText = await readFile(secretsFile, 'utf8')
      ok(secretsText.includes(FIRST_SECRET), 'secrets.json stores the credential')
      await step('credential-set')

      // Replace the credential.
      await selectors.providerSecretButton(row, `Replace ${VARIABLE_NAME}`).click()
      const replaceInput = selectors.providerSecretInput(row, `Replace ${VARIABLE_NAME} credential`)
      await replaceInput.fill(SECOND_SECRET)
      await selectors.providerSecretButton(row, 'Save').click()
      await replaceInput.waitFor({ state: 'hidden', timeout: 5_000 })
      const replacedSecrets = await readFile(secretsFile, 'utf8')
      ok(replacedSecrets.includes(SECOND_SECRET), 'secrets.json holds the replacement')
      ok(!replacedSecrets.includes(FIRST_SECRET), 'previous credential replaced')
      await step('credential-replaced')

      // Agent view exposes only $VARIABLE_NAME with a copy button, never credential edit buttons.
      await selectors.providerEnvironmentTab(page, 'Agent view').click()
      await row.getByText(`$${VARIABLE_NAME}`, { exact: true }).waitFor({ timeout: 5_000 })
      strictEqual(await selectors.providerSecretButton(row, `Replace ${VARIABLE_NAME}`).count(), 0)
      await step('agent-view')

      // Return to Values view and clear the credential.
      await selectors.providerEnvironmentTab(page, 'Values').click()
      await selectors.providerSecretButton(row, `Clear ${VARIABLE_NAME}`).click()
      await row.getByText('Not set', { exact: true }).waitFor({ timeout: 10_000 })
      const clearedSecrets = await readFile(secretsFile, 'utf8')
      ok(!clearedSecrets.includes(SECOND_SECRET), 'credential removed from secrets.json')
      await step('credential-cleared')
    } finally {
      await writeFile(settingsFile, originalSettings, 'utf8')
    }
  },
}
