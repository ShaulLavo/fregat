import type { ProviderEnvironmentVariable, ProviderInstanceConfig } from '@workspace/contracts'
import { Button } from '@workspace/ui/components/button'
import { ValueGrid, ValueGridRow } from '@workspace/ui/components/value-grid'
import { useState, type ReactNode } from 'react'

import { CopyButton } from '@/components/copy-button'
import { ProviderSecretEditor } from '@/features/settings/components/providers/provider-secret-editor'
import { useProviderSecret } from '@/features/settings/hooks/accounts/use-provider-secret'
import { useSettingsScope } from '@/features/settings/state/scope-store'
import {
  environmentVariableReference,
  environmentVariableState,
} from '@/features/settings/utils/accounts/provider-values'
import { clientErrorDescription, toClientError } from '@/lib/errors/client-error-taxonomy'

type CredentialError = {
  readonly action: 'clear' | 'set'
  readonly message: string
  readonly variableName: string
}

/**
 * The binary and every environment variable a provider starts with. A secret never has a copy
 * action for its value; the agent view offers the variable's reference instead.
 */
export function ProviderValues({
  agentView,
  disabled = false,
  instance,
}: {
  readonly agentView: boolean
  readonly disabled?: boolean
  readonly instance: ProviderInstanceConfig
}) {
  const scope = useSettingsScope()
  const canEditCredentials = !disabled && !agentView && scope === 'user'
  const { clearCredential, isPending, setCredential } = useProviderSecret(
    instance.providerInstanceId,
  )
  const [editingVariable, setEditingVariable] = useState<string | null>(null)
  const [credentialError, setCredentialError] = useState<CredentialError | null>(null)

  const declaredNames = new Set(instance.environment.map((variable) => variable.name))
  const activeEditing =
    canEditCredentials && editingVariable && declaredNames.has(editingVariable)
      ? editingVariable
      : null
  const activeError =
    canEditCredentials && credentialError && declaredNames.has(credentialError.variableName)
      ? credentialError
      : null
  const editingEntry = activeEditing
    ? instance.environment.find((variable) => variable.name === activeEditing)
    : undefined

  function openEditor(variableName: string) {
    setCredentialError(null)
    setEditingVariable(variableName)
  }

  function closeEditor() {
    setEditingVariable(null)
    setCredentialError(null)
  }

  async function handleSet(variableName: string, value: string) {
    setCredentialError(null)
    try {
      await setCredential(variableName, value)
      setEditingVariable(null)
    } catch (error) {
      setCredentialError({
        action: 'set',
        message: clientErrorDescription(toClientError(error)),
        variableName,
      })
    }
  }

  async function handleClear(variableName: string) {
    setCredentialError(null)
    try {
      await clearCredential(variableName)
      if (editingVariable === variableName) setEditingVariable(null)
    } catch (error) {
      setCredentialError({
        action: 'clear',
        message: clientErrorDescription(toClientError(error)),
        variableName,
      })
    }
  }

  const binary = instance.binaryPath
  return (
    <div className='flex flex-col gap-1.5'>
      <ValueGrid>
        <ValueGridRow
          action={binary === '' ? null : <CopyButton label='binary path' text={binary} />}
          label='Binary'
          title={binary === '' ? undefined : binary}
          value={binary === '' ? 'Resolved from PATH' : binary}
        />
        {instance.environment.map((variable) => {
          const reference = environmentVariableReference(variable)
          return (
            <ValueGridRow
              action={variableRowAction({
                agentView,
                canEditCredentials,
                isPending,
                onClear: () => void handleClear(variable.name),
                onEdit: () => openEditor(variable.name),
                reference,
                variable,
              })}
              key={variable.name}
              label={variable.name}
              title={variable.name}
              value={agentView ? reference : environmentVariableState(variable)}
            />
          )
        })}
      </ValueGrid>
      {activeEditing && editingEntry ? (
        <ProviderSecretEditor
          error={activeError?.variableName === activeEditing ? activeError.message : null}
          isPending={isPending}
          isSet={editingEntry.value !== ''}
          key={activeEditing}
          onCancel={closeEditor}
          onSubmit={(value) => void handleSet(activeEditing, value)}
          variableName={activeEditing}
        />
      ) : null}
      {activeError && activeError.variableName !== activeEditing ? (
        <div
          className='bg-destructive/10 flex items-center justify-between gap-2 rounded-md px-2 py-1.5'
          role='alert'
        >
          <span className='text-destructive min-w-0 text-xs'>{activeError.message}</span>
          <div className='flex shrink-0 items-center gap-1'>
            <Button
              disabled={isPending}
              onClick={() =>
                activeError.action === 'clear'
                  ? void handleClear(activeError.variableName)
                  : openEditor(activeError.variableName)
              }
              size='xs'
              variant='outline'
            >
              Retry
            </Button>
            <Button
              disabled={isPending}
              onClick={() => setCredentialError(null)}
              size='xs'
              variant='ghost'
            >
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function variableRowAction({
  agentView,
  canEditCredentials,
  isPending,
  onClear,
  onEdit,
  reference,
  variable,
}: {
  readonly agentView: boolean
  readonly canEditCredentials: boolean
  readonly isPending: boolean
  readonly onClear: () => void
  readonly onEdit: () => void
  readonly reference: string
  readonly variable: ProviderEnvironmentVariable
}): ReactNode {
  if (agentView) return <CopyButton label={reference} text={reference} />
  if (!canEditCredentials) return null

  const isSet = variable.value !== ''
  return (
    <div className='flex items-center gap-1'>
      <Button
        aria-label={isSet ? `Replace ${variable.name}` : `Set ${variable.name}`}
        disabled={isPending}
        onClick={onEdit}
        size='xs'
        variant='outline'
      >
        {isSet ? 'Replace' : 'Set'}
      </Button>
      {isSet ? (
        <Button
          aria-label={`Clear ${variable.name}`}
          disabled={isPending}
          onClick={onClear}
          size='xs'
          variant='ghost'
        >
          Clear
        </Button>
      ) : null}
    </div>
  )
}
