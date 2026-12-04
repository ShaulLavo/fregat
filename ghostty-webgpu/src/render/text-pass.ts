import type { AtlasGpuTextures } from './atlas/gpu-textures.js'
import type { RowInstanceUpdate } from './instances/types.js'
import { CELL_INSTANCE_BYTES, GLYPH_INSTANCE_BYTES } from './instances/layout.js'
import { cellShader } from './shaders/cell.wgsl.js'
import { glyphShader } from './shaders/glyph.wgsl.js'

export interface TextPassMetrics {
  draws: number
  submittedFrames: number
  uploadedBytes: number
  uploadOperations: number
}

export interface WebGpuTextPassOptions {
  device: GPUDevice
  format: GPUTextureFormat
  height: number
  instanceCount: number
  width: number
}

export interface TextPassCopy {
  buffer: GPUBuffer
  bytesPerRow: number
  size: GPUExtent3DStrict
  texture: GPUTexture
}

interface PipelineResources {
  cellBindGroup: GPUBindGroup
  cellPipeline: GPURenderPipeline
  glyphPipeline: GPURenderPipeline
}

function blendState(): GPUBlendState {
  return {
    alpha: { dstFactor: 'one-minus-src-alpha', srcFactor: 'one' },
    color: { dstFactor: 'one-minus-src-alpha', srcFactor: 'one' },
  }
}

export class WebGpuTextPass {
  private readonly cellBuffer: GPUBuffer
  private readonly device: GPUDevice
  private readonly glyphBuffer: GPUBuffer
  private glyphBindGroupCreationCountValue = 0
  private glyphBindGroup?: GPUBindGroup
  private readonly instanceCount: number
  readonly metrics: TextPassMetrics = {
    draws: 0,
    submittedFrames: 0,
    uploadedBytes: 0,
    uploadOperations: 0,
  }
  private readonly resources: PipelineResources
  private readonly sampler: GPUSampler
  private readonly viewportBuffer: GPUBuffer

  constructor(options: WebGpuTextPassOptions) {
    this.device = options.device
    this.instanceCount = options.instanceCount
    this.cellBuffer = this.createStorageBuffer(options.instanceCount * CELL_INSTANCE_BYTES)
    this.glyphBuffer = this.createStorageBuffer(options.instanceCount * GLYPH_INSTANCE_BYTES)
    this.viewportBuffer = options.device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.UNIFORM,
    })
    this.sampler = options.device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
    options.device.queue.writeBuffer(
      this.viewportBuffer,
      0,
      new Float32Array([options.width, options.height, 0, 0]),
    )
    this.resources = this.createPipelines(options.format)
  }

  syncAtlas(textures: AtlasGpuTextures): void {
    this.glyphBindGroup = this.device.createBindGroup({
      entries: [
        { binding: 0, resource: { buffer: this.glyphBuffer } },
        { binding: 1, resource: { buffer: this.viewportBuffer } },
        { binding: 2, resource: this.sampler },
        { binding: 3, resource: textures.view('grayscale') },
        { binding: 4, resource: textures.view('color') },
      ],
      layout: this.resources.glyphPipeline.getBindGroupLayout(0),
    })
    this.glyphBindGroupCreationCountValue += 1
  }

  get glyphBindGroupCreationCount(): number {
    return this.glyphBindGroupCreationCountValue
  }

  uploadFrame(
    data: { cellData: Float32Array; glyphData: Float32Array },
    updates: readonly RowInstanceUpdate[],
  ): number {
    if (updates.length === 0) return 0
    const operationsBefore = this.metrics.uploadOperations
    this.writeRanges(this.cellBuffer, data.cellData, updates, 'cell')
    this.writeRanges(this.glyphBuffer, data.glyphData, updates, 'glyph')
    return this.metrics.uploadOperations - operationsBefore
  }

  submit(view: GPUTextureView, copy?: TextPassCopy): void {
    if (!this.glyphBindGroup) throw new Error('Atlas textures must be synchronized before drawing')
    const encoder = this.device.createCommandEncoder()
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          clearValue: { a: 0, b: 0, g: 0, r: 0 },
          loadOp: 'clear',
          storeOp: 'store',
          view,
        },
      ],
    })
    pass.setPipeline(this.resources.cellPipeline)
    pass.setBindGroup(0, this.resources.cellBindGroup)
    pass.draw(6, this.instanceCount)
    pass.setPipeline(this.resources.glyphPipeline)
    pass.setBindGroup(0, this.glyphBindGroup)
    pass.draw(6, this.instanceCount)
    pass.end()
    if (copy) {
      encoder.copyTextureToBuffer(
        { texture: copy.texture },
        { buffer: copy.buffer, bytesPerRow: copy.bytesPerRow },
        copy.size,
      )
    }
    this.device.queue.submit([encoder.finish()])
    this.metrics.draws += 2
    this.metrics.submittedFrames += 1
  }

  destroy(): void {
    this.cellBuffer.destroy()
    this.glyphBuffer.destroy()
    this.viewportBuffer.destroy()
  }

  private createPipelines(format: GPUTextureFormat): PipelineResources {
    const cellPipeline = this.device.createRenderPipeline({
      fragment: {
        entryPoint: 'fragmentMain',
        module: this.device.createShaderModule({ code: cellShader }),
        targets: [{ blend: blendState(), format }],
      },
      layout: 'auto',
      primitive: { topology: 'triangle-list' },
      vertex: {
        entryPoint: 'vertexMain',
        module: this.device.createShaderModule({ code: cellShader }),
      },
    })
    const glyphPipeline = this.device.createRenderPipeline({
      fragment: {
        entryPoint: 'fragmentMain',
        module: this.device.createShaderModule({ code: glyphShader }),
        targets: [{ blend: blendState(), format }],
      },
      layout: 'auto',
      primitive: { topology: 'triangle-list' },
      vertex: {
        entryPoint: 'vertexMain',
        module: this.device.createShaderModule({ code: glyphShader }),
      },
    })
    const cellBindGroup = this.device.createBindGroup({
      entries: [
        { binding: 0, resource: { buffer: this.cellBuffer } },
        { binding: 1, resource: { buffer: this.viewportBuffer } },
      ],
      layout: cellPipeline.getBindGroupLayout(0),
    })
    return { cellBindGroup, cellPipeline, glyphPipeline }
  }

  private createStorageBuffer(size: number): GPUBuffer {
    return this.device.createBuffer({
      size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE,
    })
  }

  private writeRanges(
    buffer: GPUBuffer,
    data: Float32Array,
    updates: readonly RowInstanceUpdate[],
    kind: 'cell' | 'glyph',
  ): void {
    let byteOffset = 0
    let byteLength = 0
    for (const update of updates) {
      const range = update[kind]
      if (range.byteLength === 0) continue
      // Exact adjacency joins valid persistent records without uploading any gap bytes.
      if (byteLength > 0 && byteOffset + byteLength === range.byteOffset) {
        byteLength += range.byteLength
        continue
      }
      this.writeRange(buffer, data, byteOffset, byteLength)
      byteOffset = range.byteOffset
      byteLength = range.byteLength
    }
    this.writeRange(buffer, data, byteOffset, byteLength)
  }

  private writeRange(
    buffer: GPUBuffer,
    data: Float32Array,
    byteOffset: number,
    byteLength: number,
  ): void {
    if (byteLength === 0) return
    this.device.queue.writeBuffer(
      buffer,
      byteOffset,
      data.buffer,
      data.byteOffset + byteOffset,
      byteLength,
    )
    this.metrics.uploadedBytes += byteLength
    this.metrics.uploadOperations += 1
  }
}
