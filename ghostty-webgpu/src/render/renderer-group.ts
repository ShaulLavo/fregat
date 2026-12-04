import { createGhosttyError } from '../core/error.js'
import {
  WebGpuTerminalRenderer,
  WebGpuUnavailableError,
  type WebGpuTerminalRendererOptions,
} from './renderer.js'

export interface WebGpuRendererGroupOptions {
  deviceFactory?: () => Promise<GPUDevice>
}

export interface PreparedRendererDevice {
  schedule(): void
  install(): void
  destroy(): void
}

export interface RendererGroupMember {
  prepareDevice(device: GPUDevice): PreparedRendererDevice
  reportDeviceFailure(cause: unknown): void
  dispose(): void
}

async function defaultDeviceFactory(): Promise<GPUDevice> {
  if (!navigator.gpu) throw new WebGpuUnavailableError('api', 'WebGPU is unavailable')
  let adapter: GPUAdapter | null
  try {
    adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
  } catch (cause) {
    throw new WebGpuUnavailableError('adapter', 'WebGPU adapter request failed', { cause })
  }
  if (!adapter) throw new WebGpuUnavailableError('adapter', 'WebGPU requestAdapter returned null')
  try {
    return await adapter.requestDevice()
  } catch (cause) {
    throw new WebGpuUnavailableError('adapter', 'WebGPU device request failed', { cause })
  }
}

async function destroyAfterSubmittedWork(device: GPUDevice): Promise<void> {
  try {
    await device.queue.onSubmittedWorkDone()
  } catch {}
  device.destroy()
}

/** Owns one device generation; member renderers own their canvas and GPU resources. */
export class WebGpuRendererGroup {
  private readonly deviceFactory: () => Promise<GPUDevice>
  private readonly members = new Set<RendererGroupMember>()
  private device?: GPUDevice
  private generation = 0
  private state: 'empty' | 'active' | 'recovering' | 'failed' | 'closed' = 'empty'
  private operation?: Promise<void>
  private failure?: unknown
  private attached = false

  constructor(options: WebGpuRendererGroupOptions = {}) {
    this.deviceFactory = options.deviceFactory ?? defaultDeviceFactory
  }

  get available(): boolean {
    return this.state === 'active'
  }

  async createRenderer(options: WebGpuTerminalRendererOptions): Promise<WebGpuTerminalRenderer> {
    return WebGpuTerminalRenderer.createInGroup(options, this)
  }

  async acquireDevice(): Promise<GPUDevice> {
    this.requireOpen()
    if (this.state === 'empty') this.beginAcquisition()
    if (this.operation) await this.operation
    this.requireOpen()
    if (this.state !== 'active' || !this.device) throw this.failure
    return this.device
  }

  attach(member: RendererGroupMember, device: GPUDevice): void {
    this.requireOpen()
    if (!this.available || this.device !== device)
      throw createGhosttyError(
        'renderer device',
        'Device generation changed during renderer creation',
      )
    this.members.add(member)
    this.attached = true
  }

  detach(member: RendererGroupMember): void {
    this.members.delete(member)
  }

  /** One explicit attempt; failed recovery stays unavailable until the next request. */
  restore(): Promise<void> {
    if (this.state === 'closed') return Promise.resolve()
    if (this.operation) return this.operation
    return this.beginAcquisition()
  }

  dispose(): void {
    if (this.state === 'closed') return
    const healthy = this.available && this.attached
    this.state = 'closed'
    this.generation += 1
    const device = this.device
    this.device = undefined
    for (const member of this.members) member.dispose()
    this.members.clear()
    if (!device) return
    // Keep the final healthy queue alive through its submitted work, outside the frame path.
    if (healthy) void destroyAfterSubmittedWork(device)
    if (!healthy) device.destroy()
  }

  private requireOpen(): void {
    if (this.state !== 'closed') return
    throw createGhosttyError('renderer device', 'Renderer group has been disposed')
  }

  private beginAcquisition(): Promise<void> {
    this.state = 'recovering'
    const generation = this.generation
    // Publish ownership before a supplied factory can throw or reenter through error reporting.
    const operation = Promise.resolve().then(() => this.acquireGeneration(generation))
    this.operation = operation
    void operation.then(() => {
      if (this.operation === operation) this.operation = undefined
    })
    return operation
  }

  private async acquireGeneration(generation: number): Promise<void> {
    if (this.isStale(generation)) return
    const previous = this.device
    let replacement: GPUDevice | undefined
    const prepared = new Map<RendererGroupMember, PreparedRendererDevice>()
    let committed = false
    try {
      replacement = await this.deviceFactory()
      if (replacement === previous)
        throw createGhosttyError('renderer device', 'Device recovery requires a fresh device')
      if (this.isStale(generation)) return
      let lost = false
      const nextGeneration = generation + 1
      void replacement.lost.then(
        () => {
          lost = true
          if (this.isStale(nextGeneration) || !this.available) return
          void this.restore()
        },
        () => {},
      )
      // Already-settled loss must fail this attempt before resources or ownership are published.
      await Promise.resolve()
      if (this.isStale(generation)) return
      if (lost) throw createGhosttyError('renderer device', 'Device was lost during acquisition')
      for (const member of this.members) {
        const resources = member.prepareDevice(replacement)
        prepared.set(member, resources)
        if (this.isStale(generation)) return
      }
      // Supplied clocks can throw or close the owner; run them before callback-free installation.
      for (const [member, resources] of prepared) {
        if (!this.members.has(member)) continue
        resources.schedule()
        if (this.isStale(generation)) return
      }
      await Promise.resolve()
      if (this.isStale(generation)) return
      if (lost) throw createGhosttyError('renderer device', 'Device was lost during acquisition')
      for (const [member, resources] of prepared) {
        if (!this.members.has(member)) {
          resources.destroy()
          prepared.delete(member)
          continue
        }
        resources.install()
      }
      this.device = replacement
      this.generation = nextGeneration
      this.failure = undefined
      this.operation = undefined
      this.state = 'active'
      committed = true
      previous?.destroy()
    } catch (cause) {
      if (this.isStale(generation)) return
      this.failure = cause
      this.operation = undefined
      this.state = 'failed'
      for (const member of this.members) {
        try {
          member.reportDeviceFailure(cause)
        } catch {}
      }
    } finally {
      if (!committed) {
        this.destroyPrepared(prepared)
        if (replacement && replacement !== previous) replacement.destroy()
      }
    }
  }

  private destroyPrepared(
    prepared: ReadonlyMap<RendererGroupMember, PreparedRendererDevice>,
  ): void {
    for (const resources of prepared.values()) resources.destroy()
  }

  private isStale(generation: number): boolean {
    return this.state === 'closed' || generation !== this.generation
  }
}
