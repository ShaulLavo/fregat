import type { QueryClient } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { pushDeviceId } from '@workspace/contracts'
import { http, HttpResponse } from 'msw'
import { toast } from 'sonner'
import { Toaster } from '@workspace/ui/components/sonner'

import { PushSection } from '@/features/settings/components/machines/push-section'
import { useSettingsProjection } from '@/lib/settings-owner/hooks/use-settings-projection'
import { SettingsPage } from '@/features/settings/components/page'
import { selectSettingsSearch } from '@/features/settings/state/search-store'
import {
  pushThisDeviceQueryOptions,
  subscribeThisDevice,
} from '@/features/settings/utils/accounts/push-browser'
import { pushDevicesQueryOptions } from '@/features/settings/utils/accounts/push-api'
import { pushErrors } from '@/features/settings/utils/accounts/push-errors'
import { settingsQueryKeys } from '@/features/settings/utils/query-keys'
import type { Client } from '@/lib/environments/client'
import { expect, test } from '../../../../test/fixtures'
import { installPushPlatform } from '../../../../test/factories/push-platform'
import { server as msw } from '../../../../test/msw/server'
import { renderWithProviders } from '../../../../test/render'

test.afterEach(() => {
  selectSettingsSearch('')
})

test('says why a browser without push cannot turn it on', async ({ client }) => {
  void client
  const rendered = renderWithProviders(<Section />)

  try {
    await waitForPushReady(rendered.queryClient)
    expect(await screen.findByText('This browser cannot receive push notifications')).toBeVisible()
    expect(await screen.findByText('No devices registered')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Turn on for this device' })).toBeNull()
  } finally {
    rendered.unmount()
  }
})

test('asks permission from the button, subscribes, and marks this device', async ({ client }) => {
  void client
  const platform = await installPushPlatform({ permission: 'default', holdSubscribe: true })
  const pushed: string[] = []
  msw.use(
    http.post('https://fcm.googleapis.com/*', ({ request }) => {
      pushed.push(request.headers.get('content-encoding') ?? '')
      return new HttpResponse(null, { status: 201 })
    }),
  )
  const rendered = renderWithProviders(<Section />)

  try {
    await waitForPushReady(rendered.queryClient)
    const turnOn = await screen.findByRole('button', { name: 'Turn on for this device' })
    expect(platform.Notification.requestPermission).not.toHaveBeenCalled()
    await userEvent.click(turnOn)

    expect(
      await screen.findByRole('status', { name: 'Turning on push notifications' }),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: /Turn on for this device/ })).toBeDisabled()
    expect(platform.Notification.requestPermission).toHaveBeenCalledOnce()
    platform.releaseSubscribe()

    const row = await findDeviceRow(await pushDeviceId(platform.endpoint))
    expect(within(row).getByText(/This device/)).toBeVisible()
    expect(await screen.findByText('This device receives push notifications.')).toBeVisible()
    expect(platform.serviceWorker.register).toHaveBeenCalledWith(
      expect.stringMatching(/^\/sw\.js\?label=/),
      {
        scope: '/',
        updateViaCache: 'none',
      },
    )

    await userEvent.click(within(row).getByRole('button', { name: 'Send test' }))
    expect(await within(row).findByText('Sent')).toBeVisible()
    expect(pushed).toEqual(['aes128gcm'])

    await userEvent.click(within(row).getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText('No devices registered')).toBeVisible()
    expect(platform.subscription()).toBeNull()
    expect(await screen.findByRole('button', { name: 'Turn on for this device' })).toBeVisible()
  } finally {
    rendered.unmount()
  }
})

test('drops an expired device from the list and says so', async ({ client }) => {
  void client
  const platform = await installPushPlatform({ permission: 'granted' })
  msw.use(http.post('https://fcm.googleapis.com/*', () => new HttpResponse(null, { status: 410 })))
  const rendered = renderWithProviders(
    <>
      <Section />
      <Toaster />
    </>,
  )

  try {
    await waitForPushReady(rendered.queryClient)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on for this device' }))
    const id = await pushDeviceId(platform.endpoint)
    const row = await findDeviceRow(id)
    await userEvent.click(within(row).getByRole('button', { name: 'Send test' }))

    expect(await screen.findByText('The push service no longer accepts this device')).toBeVisible()
    expect(screen.getByText('Turn push notifications on again on that device.')).toBeVisible()
    expect(await screen.findByText('No devices registered')).toBeVisible()
    expect(document.querySelector(`[data-push-device="${id}"]`)).toBeNull()

    // Turning it on again replaces the subscription the push service refused.
    await userEvent.click(screen.getByRole('button', { name: 'Turn on for this device' }))
    await findDeviceRow(id)
    expect(platform.pushManager.subscribe).toHaveBeenCalledTimes(2)
  } finally {
    toast.dismiss()
    rendered.unmount()
  }
})

test('holds the session notice switch beside the devices it sends to', async ({ client }) => {
  void client
  const rendered = renderWithProviders(<Section />)

  try {
    const section = await screen.findByRole('region', { name: 'Push notifications' })
    const toggle = await within(section).findByRole('switch', {
      name: 'Push session notifications',
    })
    expect(toggle).not.toBeChecked()
    await userEvent.click(toggle)
    await waitFor(async () => {
      const { data } = await client.settings.get()
      expect(data?.values['chat.pushNotifications']).toBe(true)
    })
    expect(toggle).toBeChecked()
  } finally {
    rendered.unmount()
  }
})

test('names the site setting when notifications are blocked', async ({ client }) => {
  void client
  await installPushPlatform({ permission: 'denied' })
  const rendered = renderWithProviders(<Section />)

  try {
    await waitForPushReady(rendered.queryClient)
    expect(await screen.findByText('Notifications are blocked for this site')).toBeVisible()
    expect(screen.getByText(/Allow notifications for this site/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Turn on for this device' })).toBeNull()
  } finally {
    rendered.unmount()
  }
})

test('leaves a page another service worker controls alone', async ({ client }) => {
  void client
  const platform = await installPushPlatform({
    controllerScript: `${location.origin}/mockServiceWorker.js`,
  })
  const rendered = renderWithProviders(<Section />)

  try {
    expect(await screen.findAllByText(pushErrors.SCOPE_TAKEN.message)).toHaveLength(1)
    const devices = rendered.queryClient.getQueryState(settingsQueryKeys.pushDevices)
    expect(devices?.dataUpdatedAt ?? 0).toBe(0)
    expect(devices?.fetchStatus ?? 'idle').toBe('idle')
    expect(screen.queryByRole('button', { name: 'Turn on for this device' })).toBeNull()
    expect(screen.queryByText('Push devices could not be loaded')).toBeNull()
    expect(screen.queryByText('No devices registered')).toBeNull()
    expect(platform.serviceWorker.register).not.toHaveBeenCalled()
    expect(platform.Notification.requestPermission).not.toHaveBeenCalled()
  } finally {
    rendered.unmount()
  }
})

test('says how to answer a prompt closed without an answer', async ({ client }) => {
  void client
  const platform = await installPushPlatform({ permission: 'default', answer: 'default' })
  const rendered = renderWithProviders(<Section />)

  try {
    await waitForPushReady(rendered.queryClient)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on for this device' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(pushErrors.PERMISSION_DISMISSED.message)
    expect(alert).toHaveTextContent(pushErrors.PERMISSION_DISMISSED.fix)
    expect(screen.getByRole('button', { name: 'Turn on for this device' })).toBeEnabled()
    expect(platform.pushManager.subscribe).not.toHaveBeenCalled()
  } finally {
    rendered.unmount()
  }
})

test('switches to the blocked state when the prompt is denied', async ({ client }) => {
  void client
  await installPushPlatform({ permission: 'default', answer: 'denied' })
  const rendered = renderWithProviders(<Section />)

  try {
    await waitForPushReady(rendered.queryClient)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on for this device' }))

    expect(await screen.findByText(pushErrors.PERMISSION_DENIED.message)).toBeVisible()
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Turn on for this device' })).toBeNull(),
    )
  } finally {
    rendered.unmount()
  }
})

test('shows why the browser could not subscribe', async ({ client }) => {
  void client
  await installPushPlatform({ permission: 'granted', subscribeError: 'AbortError' })
  const rendered = renderWithProviders(<Section />)

  try {
    await waitForPushReady(rendered.queryClient)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on for this device' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(pushErrors.SUBSCRIBE_FAILED.message)
    expect(alert).toHaveTextContent(pushErrors.SUBSCRIBE_FAILED.fix)
    expect(document.querySelector('[data-push-device]')).toBeNull()
  } finally {
    rendered.unmount()
  }
})

test('reuses a subscription the server lists under its key', async ({ client }) => {
  const endpoint = 'https://fcm.googleapis.com/kept'
  const platform = await installPushPlatform({
    permission: 'granted',
    existing: { endpoint, applicationServerKey: await serverKey(client) },
  })
  const registered = await client.push.devices.post({
    label: 'Kept',
    subscription:
      platform.existing!.toJSON() as import('@workspace/contracts').PushSubscriptionInput,
  })
  expect(registered.error).toBeNull()
  const listed = (await client.push.devices.get()).data!

  await subscribeThisDevice(
    listed.publicKey,
    listed.devices.map((device) => device.id),
  )
  expect(platform.pushManager.subscribe).not.toHaveBeenCalled()
  expect(platform.existing?.unsubscribe).not.toHaveBeenCalled()
})

test('replaces a subscription the server does not list', async ({ client }) => {
  const endpoint = 'https://fcm.googleapis.com/unlisted'
  const platform = await installPushPlatform({
    permission: 'granted',
    existing: { endpoint, applicationServerKey: await serverKey(client) },
  })
  const rendered = renderWithProviders(<Section />)

  try {
    await waitForPushReady(rendered.queryClient)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on for this device' }))

    const row = await findDeviceRow(await pushDeviceId(platform.endpoint))
    expect(within(row).getByText(/This device/)).toBeVisible()
    expect(platform.existing?.unsubscribe).toHaveBeenCalledOnce()
    expect(platform.pushManager.subscribe).toHaveBeenCalledOnce()
  } finally {
    rendered.unmount()
  }
})

test('replaces a subscription made with an older server key', async ({ client }) => {
  void client
  const old = 'https://fcm.googleapis.com/old'
  const fresh = 'https://fcm.googleapis.com/fresh'
  const olderKey = new Uint8Array(65).fill(9)
  const platform = await installPushPlatform({
    permission: 'granted',
    endpoint: fresh,
    existing: { endpoint: old, applicationServerKey: olderKey },
  })
  const rendered = renderWithProviders(<Section />)

  try {
    await waitForPushReady(rendered.queryClient)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on for this device' }))

    const row = await findDeviceRow(await pushDeviceId(fresh))
    expect(within(row).getByText(/This device/)).toBeVisible()
    expect(platform.existing?.unsubscribe).toHaveBeenCalledOnce()
    expect(platform.pushManager.subscribe).toHaveBeenCalledOnce()
    expect(document.querySelector(`[data-push-device="${await pushDeviceId(old)}"]`)).toBeNull()
  } finally {
    rendered.unmount()
  }
})

test('offers registration again when a listed endpoint belongs to an older VAPID key', async ({
  client,
}) => {
  const old = 'https://fcm.googleapis.com/retained-older-key'
  const platform = await installPushPlatform({
    permission: 'granted',
    existing: { endpoint: old, applicationServerKey: new Uint8Array(65).fill(9) },
  })
  const registered = await client.push.devices.post({
    label: 'Before key rotation',
    subscription:
      platform.existing!.toJSON() as import('@workspace/contracts').PushSubscriptionInput,
  })
  expect(registered.error).toBeNull()
  const rendered = renderWithProviders(<Section />)
  try {
    await waitForPushReady(rendered.queryClient)
    expect(await screen.findByRole('button', { name: 'Turn on for this device' })).toBeVisible()
    expect(screen.queryByText('This device receives push notifications.')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Turn on for this device' }))
    expect(await screen.findByText('This device receives push notifications.')).toBeVisible()
    expect(platform.existing!.unsubscribe).toHaveBeenCalledOnce()
  } finally {
    rendered.unmount()
  }
})

test('settings search reaches the push section by its own words', async ({ client }) => {
  void client
  const rendered = renderWithProviders(<SettingsPage />)

  try {
    const search = await screen.findByRole('textbox', { name: 'Search settings' })
    fireEvent.change(search, { target: { value: 'push devices' } })
    expect(await screen.findByRole('heading', { name: 'Push notifications' })).toBeVisible()
  } finally {
    rendered.unmount()
  }
})

test('the page shows the push switch once, inside the push section', async ({ client }) => {
  void client
  const rendered = renderWithProviders(<SettingsPage />)

  try {
    const search = await screen.findByRole('textbox', { name: 'Search settings' })
    fireEvent.change(search, { target: { value: 'push session' } })
    const section = await screen.findByRole('region', { name: 'Push notifications' })
    expect(
      await within(section).findByRole('switch', { name: 'Push session notifications' }),
    ).toBeVisible()
    expect(screen.getAllByRole('switch', { name: 'Push session notifications' })).toHaveLength(1)
  } finally {
    rendered.unmount()
  }
})

async function waitForPushReady(queryClient: QueryClient) {
  await act(async () => {
    await queryClient.query(pushThisDeviceQueryOptions())
    await queryClient.query(pushDevicesQueryOptions())
  })
}

async function findDeviceRow(id: string) {
  await waitFor(() => expect(document.querySelector(`[data-push-device="${id}"]`)).not.toBeNull())
  return document.querySelector<HTMLElement>(`[data-push-device="${id}"]`) as HTMLElement
}

async function serverKey(client: Client) {
  const { data } = await client.push.devices.get()
  expect(data?.publicKey).toBeTruthy()
  return new Uint8Array(Buffer.from(data?.publicKey ?? '', 'base64url'))
}

/** The section as the page renders it, over the page's settings projection. */
function Section() {
  const snapshot = useSettingsProjection()
  return snapshot ? <PushSection snapshot={snapshot} /> : null
}
