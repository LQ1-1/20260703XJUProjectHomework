import { createOceanSurfaceMaterial } from './OceanSurfaceMaterial'
import * as THREE from 'three'
import type {
  OceanSimulation,
  OceanSimulationOptions,
  OceanSurfaceSample,
  OceanWindState,
} from './OceanSimulation'

/*
 * Ported from /Users/zero/Documents/GithubItem/fft-ocean/fft-ocean.
 * Original project license: MIT, Copyright (c) 2014 Jeremy Bouny.
 */

type ComplexField = {
  re: Float32Array
  im: Float32Array
}

const GRAVITY = 9.81
const TWO_PI = Math.PI * 2
const CAPILLARY_WAVE_NUMBER = 370
const MINIMUM_PHASE_SPEED = 0.23
const MIN_WAVE_NUMBER = 0.000001

function positiveModulo(value: number, size: number): number {
  return ((value % size) + size) % size
}

function hashToUnit(seed: number): number {
  let x = Math.imul(seed ^ 0x6d2b79f5, 0x1b873593)
  x ^= x >>> 15
  x = Math.imul(x, 0x85ebca6b)
  x ^= x >>> 13
  return ((x >>> 0) + 0.5) / 4294967296
}

function reverseBits(value: number, bits: number): number {
  let reversed = 0
  for (let i = 0; i < bits; i += 1) {
    reversed = (reversed << 1) | (value & 1)
    value >>>= 1
  }
  return reversed
}

function createFftPlan(n: number) {
  const reversed = new Uint32Array(n)
  const cos = new Float32Array(n / 2)
  const sin = new Float32Array(n / 2)
  for (let i = 0; i < n; i += 1) reversed[i] = reverseBits(i, Math.log2(n))
  for (let i = 0; i < n / 2; i += 1) {
    cos[i] = Math.cos(TWO_PI * i / n)
    sin[i] = Math.sin(TWO_PI * i / n)
  }
  return { reversed, cos, sin }
}

function inverseFft1d(re: Float32Array, im: Float32Array, offset: number, stride: number, n: number, plan: ReturnType<typeof createFftPlan>): void {
  for (let i = 0; i < n; i += 1) {
    const j = plan.reversed[i]!
    if (j <= i) continue
    const ai = offset + i * stride
    const aj = offset + j * stride
    const tr = re[ai]!
    const ti = im[ai]!
    re[ai] = re[aj]!
    im[ai] = im[aj]!
    re[aj] = tr
    im[aj] = ti
  }

  for (let length = 2; length <= n; length *= 2) {
    const half = length / 2
    const twiddleStride = n / length
    for (let start = 0; start < n; start += length) {
      for (let j = 0; j < half; j += 1) {
        const wr = plan.cos[j * twiddleStride]!
        const wi = plan.sin[j * twiddleStride]!
        const evenIndex = offset + (start + j) * stride
        const oddIndex = offset + (start + j + half) * stride
        const oddRe = re[oddIndex]! * wr - im[oddIndex]! * wi
        const oddIm = re[oddIndex]! * wi + im[oddIndex]! * wr
        const evenRe = re[evenIndex]!
        const evenIm = im[evenIndex]!
        re[evenIndex] = evenRe + oddRe
        im[evenIndex] = evenIm + oddIm
        re[oddIndex] = evenRe - oddRe
        im[oddIndex] = evenIm - oddIm
      }
    }
  }
}

function inverseFft2d(field: ComplexField, n: number, plan: ReturnType<typeof createFftPlan>): void {
  for (let row = 0; row < n; row += 1) inverseFft1d(field.re, field.im, row * n, 1, n, plan)
  for (let col = 0; col < n; col += 1) inverseFft1d(field.re, field.im, col, n, n, plan)

  const scale = 1 / (n * n)
  for (let i = 0; i < field.re.length; i += 1) {
    field.re[i] = field.re[i]! * scale
    field.im[i] = field.im[i]! * scale
  }
}

function square(value: number): number {
  return value * value
}

function referenceOmega(k: number): number {
  return Math.sqrt(GRAVITY * k * (1 + square(k / CAPILLARY_WAVE_NUMBER)))
}

export class ReferenceFftOceanSimulation implements OceanSimulation {
  readonly size: number
  readonly resolution: number
  readonly mode = 'cpu' as const

  readonly material: THREE.ShaderMaterial

  private readonly renderer: THREE.WebGLRenderer
  private readonly reflectionTarget: THREE.WebGLRenderTarget
  private readonly transmissionTarget: THREE.WebGLRenderTarget
  private readonly drawingSize = new THREE.Vector2()
  private readonly underwaterClipping = [new THREE.Plane(new THREE.Vector3(0, -1, 0), 0.25)]
  private readonly wavePatchSize: number
  private readonly reflectionCamera = new THREE.PerspectiveCamera()
  private readonly reflectionTextureMatrix = new THREE.Matrix4()
  private readonly reflectionClipping = [new THREE.Plane(new THREE.Vector3(0, 1, 0), 0.2)]
  private readonly simSize = 200
  private readonly wind = new THREE.Vector2(10, 10)
  private readonly transitionStartWind = new THREE.Vector2(10, 10)
  private readonly targetWind = new THREE.Vector2(10, 10)
  private readonly choppiness: number
  private readonly heightScale: number
  private readonly displacementScale: number
  private readonly count: number
  private readonly displacementTexture: THREE.DataTexture
  private readonly surfaceTexture: THREE.DataTexture
  private readonly displacementPixels: Uint16Array
  private readonly surfacePixels: Uint16Array
  private readonly fftPlan: ReturnType<typeof createFftPlan>
  private readonly h0Re: Float32Array
  private readonly oppositeIndex: Uint32Array
  private readonly phase: Float32Array
  private readonly omega: Float32Array
  private readonly waveNumberX: Float32Array
  private readonly waveNumberZ: Float32Array
  private readonly spectrum = {
    height: { re: new Float32Array(), im: new Float32Array() },
    displaceX: { re: new Float32Array(), im: new Float32Array() },
    displaceZ: { re: new Float32Array(), im: new Float32Array() },
  }
  private readonly height: Float32Array
  private readonly displacementX: Float32Array
  private readonly displacementZ: Float32Array
  private readonly normalX: Float32Array
  private readonly normalY: Float32Array
  private readonly normalZ: Float32Array
  private readonly reusableSample: OceanSurfaceSample = {
    height: 0,
    normal: new THREE.Vector3(0, 1, 0),
    displacement: new THREE.Vector2(),
  }
  private elapsedTime = 0
  private updateAccumulator = 0
  private readonly sampleInterval: number
  private spectrumDirty = false
  private windTransitionElapsed = 0
  private windTransitionDuration = 0

  constructor(options: OceanSimulationOptions) {
    if (!options.renderer) {
      throw new Error('ReferenceFftOceanSimulation requires a WebGLRenderer.')
    }
    this.renderer = options.renderer
    this.size = options.size
    this.choppiness = options.choppiness
    this.heightScale = 40_000 * options.heightScale
    this.resolution = options.resolution
    this.sampleInterval = 1 / options.sampleHz
    this.fftPlan = createFftPlan(this.resolution)
    this.wind.copy(options.windDirection.clone().normalize().multiplyScalar(options.windSpeed))
    this.transitionStartWind.copy(this.wind)
    this.targetWind.copy(this.wind)
    this.wavePatchSize = options.wavePatchSize ?? this.size
    this.displacementScale = this.wavePatchSize / this.simSize
    this.count = this.resolution * this.resolution
    this.h0Re = new Float32Array(this.count)
    this.oppositeIndex = new Uint32Array(this.count)
    this.phase = new Float32Array(this.count)
    this.omega = new Float32Array(this.count)
    this.waveNumberX = new Float32Array(this.count)
    this.waveNumberZ = new Float32Array(this.count)
    this.spectrum.height = { re: new Float32Array(this.count), im: new Float32Array(this.count) }
    this.spectrum.displaceX = { re: new Float32Array(this.count), im: new Float32Array(this.count) }
    this.spectrum.displaceZ = { re: new Float32Array(this.count), im: new Float32Array(this.count) }
    this.height = new Float32Array(this.count)
    this.displacementX = new Float32Array(this.count)
    this.displacementZ = new Float32Array(this.count)
    this.normalX = new Float32Array(this.count)
    this.normalY = new Float32Array(this.count)
    this.normalZ = new Float32Array(this.count)

    this.displacementPixels = new Uint16Array(this.count * 4)
    this.surfacePixels = new Uint16Array(this.count * 4)
    this.displacementTexture = this.createSurfaceTexture(this.displacementPixels)
    this.surfaceTexture = this.createSurfaceTexture(this.surfacePixels)
    this.reflectionTarget = new THREE.WebGLRenderTarget(640, 360, {
      type: THREE.HalfFloatType,
    })
    this.transmissionTarget = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
    })
    this.material = createOceanSurfaceMaterial({
      displacement: this.displacementTexture,
      surface: this.surfaceTexture,
      reflection: this.reflectionTarget.texture,
      transmission: this.transmissionTarget.texture,
      transmissionDepth: this.transmissionTarget.depthTexture!,
      reflectionMatrix: this.reflectionTextureMatrix,
      patchSize: this.wavePatchSize,
      resolution: this.resolution,
      sunDirection: options.sunDirection ?? new THREE.Vector3(-1, 1, 1),
    })

    const n = this.resolution
    for (let z = 0; z < n; z += 1) {
      for (let x = 0; x < n; x += 1) {
        const i = z * n + x
        this.oppositeIndex[i] = ((n - z) % n) * n + (n - x) % n
        this.phase[i] = hashToUnit(i * 747796405 + 2891336453) * TWO_PI
      }
    }
    this.initializeSpectrum()
    this.rebuildSurface()
  }

  update(delta: number): boolean {
    this.elapsedTime += delta
    this.material.uniforms.uTime!.value = this.elapsedTime
    this.updateAccumulator += delta
    if (!this.spectrumDirty && this.updateAccumulator < this.sampleInterval) return false

    const waveDelta = this.updateAccumulator
    this.updateAccumulator = 0
    this.updateWindTransition(waveDelta)
    if (this.spectrumDirty) this.initializeSpectrum()
    this.advancePhases(waveDelta)
    this.rebuildSurface()
    return true
  }

  renderWaterViews(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    oceanMesh: THREE.Object3D,
    depthMeters: number,
    metersPerUnit: number,
    underwaterColor: THREE.Color,
  ): void {
    if (!oceanMesh.visible) return
    const underwater = depthMeters > 0
    const uniforms = this.material.uniforms
    uniforms.uHasReflection!.value = !underwater && camera.position.y > 0.1
    uniforms.uCameraNear!.value = camera.near
    uniforms.uCameraFar!.value = camera.far
    uniforms.uMetersPerUnit!.value = metersPerUnit
    uniforms.uCameraDepth!.value = Math.max(depthMeters, 0)
    ;(uniforms.uUnderwaterColor!.value as THREE.Color).copy(underwaterColor)

    this.renderer.getDrawingBufferSize(this.drawingSize)
    const scale = Math.min(0.5, 860 / Math.max(this.drawingSize.x, this.drawingSize.y))
    this.transmissionTarget.setSize(
      Math.max(1, Math.floor(this.drawingSize.x * scale)),
      Math.max(1, Math.floor(this.drawingSize.y * scale)),
    )

    const previousTarget = this.renderer.getRenderTarget()
    const previousClipping = this.renderer.clippingPlanes
    const previousXrEnabled = this.renderer.xr.enabled
    const previousShadowAutoUpdate = this.renderer.shadowMap.autoUpdate
    const previousFog = scene.fog
    try {
      oceanMesh.visible = false
      scene.fog = null
      this.renderer.xr.enabled = false
      this.renderer.shadowMap.autoUpdate = false
      if (uniforms.uHasReflection!.value) {
        this.updateReflectionCamera(camera)
        this.renderer.clippingPlanes = this.reflectionClipping
        this.renderer.setRenderTarget(this.reflectionTarget)
        this.renderer.render(scene, this.reflectionCamera)
      }
      // Capture the opposite medium through the water without applying the viewer's fog twice.
      this.renderer.clippingPlanes = underwater ? this.reflectionClipping : this.underwaterClipping
      this.renderer.setRenderTarget(this.transmissionTarget)
      this.renderer.render(scene, camera)
    } finally {
      scene.fog = previousFog
      this.renderer.setRenderTarget(previousTarget)
      this.renderer.clippingPlanes = previousClipping
      this.renderer.xr.enabled = previousXrEnabled
      this.renderer.shadowMap.autoUpdate = previousShadowAutoUpdate
      oceanMesh.visible = true
    }
  }

  sampleSurfaceAt(x: number, z: number): OceanSurfaceSample {
    // Invert horizontal displacement so the sample is at the deformed world's XZ.
    const worldX = x
    const worldZ = z
    for (let i = 0; i < 4; i += 1) {
      const dx = this.sampleGrid(this.displacementX, x, z)
      const dz = this.sampleGrid(this.displacementZ, x, z)
      x = worldX - dx
      z = worldZ - dz
    }
    this.reusableSample.height = this.sampleGrid(this.height, x, z)
    this.reusableSample.normal
      .set(
        this.sampleGrid(this.normalX, x, z),
        this.sampleGrid(this.normalY, x, z),
        this.sampleGrid(this.normalZ, x, z),
      )
      .normalize()
    this.reusableSample.displacement.set(
      this.sampleGrid(this.displacementX, x, z),
      this.sampleGrid(this.displacementZ, x, z),
    )
    return this.reusableSample
  }

  setWind(direction: THREE.Vector2, speed: number, transitionSeconds = 90): void {
    const nextDirection = direction.lengthSq() > 0 ? direction.clone().normalize() : new THREE.Vector2(0, 1)
    this.transitionStartWind.copy(this.wind)
    this.targetWind.copy(nextDirection.multiplyScalar(Math.max(speed, 0.1)))
    this.windTransitionElapsed = 0
    this.windTransitionDuration = Math.max(transitionSeconds, 0)
    if (this.windTransitionDuration === 0) {
      this.wind.copy(this.targetWind)
      this.spectrumDirty = true
    }
  }

  getWindState(): OceanWindState {
    const speed = this.wind.length()
    const direction = speed > 0 ? this.wind.clone().normalize() : new THREE.Vector2(0, 1)
    const directionDegrees = THREE.MathUtils.euclideanModulo(
      THREE.MathUtils.radToDeg(Math.atan2(direction.x, direction.y)),
      360,
    )
    const transitionProgress = this.windTransitionDuration > 0
      ? THREE.MathUtils.clamp(this.windTransitionElapsed / this.windTransitionDuration, 0, 1)
      : 1
    return {
      direction,
      speed,
      directionDegrees,
      transitionProgress,
    }
  }

  dispose(): void {
    this.displacementTexture.dispose()
    this.surfaceTexture.dispose()
    this.reflectionTarget.dispose()
    this.transmissionTarget.dispose()
    this.material.dispose()
  }

  private createSurfaceTexture(data: Uint16Array): THREE.DataTexture {
    const texture = new THREE.DataTexture(data, this.resolution, this.resolution, THREE.RGBAFormat, THREE.HalfFloatType)
    texture.minFilter = THREE.LinearFilter
    texture.magFilter = THREE.LinearFilter
    texture.wrapS = THREE.RepeatWrapping
    texture.wrapT = THREE.RepeatWrapping
    return texture
  }

  updateVisualState(options: {
    oceanColor?: THREE.Color
    skyColor?: THREE.Color
    sunlight?: number
    foaminess?: number
    sunDirection?: THREE.Vector3
  }): void {
    if (options.oceanColor) {
      ;(this.material.uniforms.uOceanColor?.value as THREE.Color | undefined)?.copy(options.oceanColor)
    }
    if (options.skyColor) {
      ;(this.material.uniforms.uSkyColor?.value as THREE.Color | undefined)?.copy(options.skyColor)
    }
    if (options.sunlight !== undefined) this.material.uniforms.uSunlight!.value = options.sunlight
    if (options.foaminess !== undefined) this.material.uniforms.uFoaminess!.value = options.foaminess
    if (options.sunDirection) {
      ;(this.material.uniforms.uSunDirection?.value as THREE.Vector3 | undefined)
        ?.copy(options.sunDirection)
        .normalize()
    }
  }

  private updateReflectionCamera(camera: THREE.PerspectiveCamera): void {
    camera.updateMatrixWorld()
    this.reflectionCamera.copy(camera)
    this.reflectionCamera.position.y *= -1
    this.reflectionCamera.up.set(camera.up.x, -camera.up.y, camera.up.z)
    const lookDirection = new THREE.Vector3()
    camera.getWorldDirection(lookDirection)
    lookDirection.y *= -1
    this.reflectionCamera.lookAt(this.reflectionCamera.position.clone().add(lookDirection))
    this.reflectionCamera.updateMatrixWorld()
    this.reflectionCamera.matrixWorldInverse.copy(this.reflectionCamera.matrixWorld).invert()

    this.reflectionTextureMatrix.set(
      0.5, 0.0, 0.0, 0.5,
      0.0, 0.5, 0.0, 0.5,
      0.0, 0.0, 0.5, 0.5,
      0.0, 0.0, 0.0, 1.0,
    )
    this.reflectionTextureMatrix.multiply(this.reflectionCamera.projectionMatrix)
    this.reflectionTextureMatrix.multiply(this.reflectionCamera.matrixWorldInverse)
  }

  private updateWindTransition(delta: number): void {
    if (this.windTransitionElapsed >= this.windTransitionDuration) return
    this.windTransitionElapsed = Math.min(
      this.windTransitionElapsed + delta,
      this.windTransitionDuration,
    )
    const progress = THREE.MathUtils.smoothstep(
      this.windTransitionElapsed / this.windTransitionDuration,
      0,
      1,
    )
    this.wind.lerpVectors(this.transitionStartWind, this.targetWind, progress)
    this.spectrumDirty = true
  }

  private initializeSpectrum(): void {
    this.spectrumDirty = false
    const windDirection = this.wind.clone().normalize()
    const n = this.resolution
    for (let y = 0; y < n; y += 1) {
      const frequencyY = y < n / 2 ? y : y - n
      const kz = TWO_PI * frequencyY / this.simSize
      for (let x = 0; x < n; x += 1) {
        const frequencyX = x < n / 2 ? x : x - n
        const kx = TWO_PI * frequencyX / this.simSize
        const index = y * n + x
        const k = Math.hypot(kx, kz)
        const amplitude = this.referenceSpectrumAmplitude(kx, kz, windDirection)
        this.waveNumberX[index] = kx
        this.waveNumberZ[index] = kz
        this.omega[index] = referenceOmega(Math.max(k, MIN_WAVE_NUMBER))
        this.h0Re[index] = amplitude
      }
    }
  }

  private advancePhases(delta: number): void {
    for (let i = 0; i < this.phase.length; i += 1) {
      this.phase[i] = (this.phase[i]! + this.omega[i]! * delta) % TWO_PI
    }
  }

  private rebuildSurface(): void {
    const height = this.spectrum.height
    const displaceX = this.spectrum.displaceX
    const displaceZ = this.spectrum.displaceZ

    for (let i = 0; i < this.count; i += 1) {
      const phase = this.phase[i]!
      const opposite = this.oppositeIndex[i]!
      const oppositePhase = this.phase[opposite]!
      const amplitude = this.h0Re[i]!
      const oppositeAmplitude = this.h0Re[opposite]!
      const hRe = amplitude * Math.cos(phase) + oppositeAmplitude * Math.cos(oppositePhase)
      const hIm = amplitude * Math.sin(phase) - oppositeAmplitude * Math.sin(oppositePhase)
      const kx = this.waveNumberX[i]!
      const kz = this.waveNumberZ[i]!
      const kLength = Math.max(Math.hypot(kx, kz), MIN_WAVE_NUMBER)

      height.re[i] = hRe
      height.im[i] = hIm
      displaceX.re[i] = hIm * (kx / kLength) * this.choppiness
      displaceX.im[i] = -hRe * (kx / kLength) * this.choppiness
      displaceZ.re[i] = hIm * (kz / kLength) * this.choppiness
      displaceZ.im[i] = -hRe * (kz / kLength) * this.choppiness
    }

    inverseFft2d(height, this.resolution, this.fftPlan)
    inverseFft2d(displaceX, this.resolution, this.fftPlan)
    inverseFft2d(displaceZ, this.resolution, this.fftPlan)

    const scale = this.displacementScale * (this.count / (256 * 256))
    for (let i = 0; i < this.count; i += 1) {
      this.height[i] = height.re[i]! * scale
      this.displacementX[i] = displaceX.re[i]! * scale
      this.displacementZ[i] = displaceZ.re[i]! * scale
    }
    this.updateSurfaceTextures()
  }

  private referenceSpectrumAmplitude(kx: number, kz: number, windDirection: THREE.Vector2): number {
    const k = Math.hypot(kx, kz)
    if (k < MIN_WAVE_NUMBER) return 0
    const windLength = this.wind.length()
    const kp = GRAVITY * square(0.84 / windLength)
    const c = referenceOmega(k) / k
    const cp = referenceOmega(kp) / kp
    const lpm = Math.exp(-1.25 * square(kp / k))
    const sigma = 0.08 * (1 + 4 * Math.pow(0.84, -3))
    const gammaPeak = Math.exp(-square(Math.sqrt(k / kp) - 1) / (2 * square(sigma)))
    const jp = Math.pow(1.7, gammaPeak)
    const fp = lpm * jp * Math.exp((-0.84 / Math.sqrt(10)) * (Math.sqrt(k / kp) - 1))
    const alphap = 0.006 * Math.sqrt(0.84)
    const bl = 0.5 * alphap * (cp / c) * fp
    const z0 = 0.000037 * square(windLength) / GRAVITY * Math.pow(windLength / cp, 0.9)
    const uStar = 0.41 * windLength / Math.log(10 / Math.max(z0, 1e-7))
    const alpham =
      0.01 *
      (uStar < MINIMUM_PHASE_SPEED
        ? 1 + Math.log(Math.max(uStar / MINIMUM_PHASE_SPEED, 1e-7))
        : 1 + 3 * Math.log(uStar / MINIMUM_PHASE_SPEED))
    const fm = Math.exp(-0.25 * square(k / CAPILLARY_WAVE_NUMBER - 1))
    const bh = 0.5 * alpham * (MINIMUM_PHASE_SPEED / c) * fm * lpm
    const a0 = Math.log(2) / 4
    const am = 0.13 * uStar / MINIMUM_PHASE_SPEED
    const delta = Math.tanh(a0 + 4 * Math.pow(c / cp, 2.5) + am * Math.pow(MINIMUM_PHASE_SPEED / c, 2.5))
    const cosPhi = (kx * windDirection.x + kz * windDirection.y) / k
    const spectralDensity = (1 / TWO_PI) * Math.pow(k, -4) * (bl + bh) * (1 + delta * (2 * cosPhi * cosPhi - 1))
    const dk = TWO_PI / this.simSize
    return Math.sqrt(Math.max(spectralDensity, 0) / 2) * dk * this.heightScale
  }

  private updateSurfaceTextures(): void {
    const n = this.resolution
    const span = 2 * this.wavePatchSize / n
    const tangentX = new THREE.Vector3()
    const tangentZ = new THREE.Vector3()
    const normal = new THREE.Vector3()
    const half = THREE.DataUtils.toHalfFloat
    for (let z = 0; z < n; z += 1) {
      for (let x = 0; x < n; x += 1) {
        const i = z * n + x
        const right = z * n + (x + 1) % n
        const left = z * n + (x + n - 1) % n
        const bottom = ((z + 1) % n) * n + x
        const top = ((z + n - 1) % n) * n + x
        tangentX.set(
          span + this.displacementX[right]! - this.displacementX[left]!,
          this.height[right]! - this.height[left]!,
          this.displacementZ[right]! - this.displacementZ[left]!,
        )
        tangentZ.set(
          this.displacementX[bottom]! - this.displacementX[top]!,
          this.height[bottom]! - this.height[top]!,
          span + this.displacementZ[bottom]! - this.displacementZ[top]!,
        )
        normal.crossVectors(tangentZ, tangentX)
        const compression = Math.max(0, 1 - normal.y / (span * span))
        normal.normalize()
        this.normalX[i] = normal.x
        this.normalY[i] = normal.y
        this.normalZ[i] = normal.z
        const pixel = i * 4
        this.displacementPixels[pixel] = half(this.displacementX[i]!)
        this.displacementPixels[pixel + 1] = half(this.height[i]!)
        this.displacementPixels[pixel + 2] = half(this.displacementZ[i]!)
        this.surfacePixels[pixel] = half(normal.x)
        this.surfacePixels[pixel + 1] = half(normal.y)
        this.surfacePixels[pixel + 2] = half(normal.z)
        this.surfacePixels[pixel + 3] = half(compression)
      }
    }
    this.displacementTexture.needsUpdate = true
    this.surfaceTexture.needsUpdate = true
  }

  private sampleGrid(field: Float32Array, x: number, z: number): number {
    const n = this.resolution
    const cellSize = this.wavePatchSize / n
    const u = positiveModulo(x + this.wavePatchSize / 2, this.wavePatchSize) / cellSize
    const v = positiveModulo(z + this.wavePatchSize / 2, this.wavePatchSize) / cellSize
    const x0 = Math.floor(u) % n
    const z0 = Math.floor(v) % n
    const x1 = (x0 + 1) % n
    const z1 = (z0 + 1) % n
    const tx = u - Math.floor(u)
    const tz = v - Math.floor(v)
    const a = field[z0 * n + x0]!
    const b = field[z0 * n + x1]!
    const c = field[z1 * n + x0]!
    const d = field[z1 * n + x1]!
    return THREE.MathUtils.lerp(THREE.MathUtils.lerp(a, b, tx), THREE.MathUtils.lerp(c, d, tx), tz)
  }
}
