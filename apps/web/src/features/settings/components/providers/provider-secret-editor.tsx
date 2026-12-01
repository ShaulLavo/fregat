import { Button } from '@workspace/ui/components/button'
import { Input } from '@workspace/ui/components/input'
import { useId, useState, type FormEvent } from 'react'

/** Transient password input for setting or replacing one declared provider credential. */
export function ProviderSecretEditor({
  error,
  isPending,
  isSet,
  onCancel,
  onSubmit,
  variableName,
}: {
  readonly error: string | null
  readonly isPending: boolean
  readonly isSet: boolean
  readonly onCancel: () => void
  readonly onSubmit: (value: string) => void
  readonly variableName: string
}) {
  const inputId = useId()
  const [draft, setDraft] = useState('')

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (draft === '' || isPending) return
    const value = draft
    setDraft('')
    onSubmit(value)
  }

  function handleCancel() {
    setDraft('')
    onCancel()
  }

  return (
    <form className='bg-background flex flex-col gap-1.5 rounded-md p-2' onSubmit={handleSubmit}>
      <label className='text-muted-foreground font-mono text-xs' htmlFor={inputId}>
        {isSet ? `Replace ${variableName} credential` : `Set ${variableName} credential`}
      </label>
      <div className='flex items-center gap-1.5'>
        <Input
          autoComplete='off'
          className='min-w-0 flex-1'
          disabled={isPending}
          id={inputId}
          name={variableName}
          onChange={(event) => setDraft(event.target.value)}
          placeholder='Enter credential'
          type='password'
          value={draft}
        />
        <Button disabled={isPending || draft === ''} size='xs' type='submit'>
          {isPending ? 'Saving…' : 'Save'}
        </Button>
        <Button disabled={isPending} onClick={handleCancel} size='xs' type='button' variant='ghost'>
          Cancel
        </Button>
      </div>
      {error ? (
        <p className='text-destructive text-xs' role='alert'>
          {error}
        </p>
      ) : null}
    </form>
  )
}
