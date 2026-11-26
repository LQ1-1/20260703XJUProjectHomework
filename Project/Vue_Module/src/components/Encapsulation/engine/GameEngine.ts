/**
 * GameEngine — 管理 Three.js 核心基础设施
 *
 * 职责：
 * - 创建 Scene / Camera / Renderer / Controls
 * - 管理灯光、雾、背景色
 * - 运行动画循环，调度所有 Updatable 对象
 * - 处理窗口大小调整
 * - 管理水下视觉效果（背景色、雾密度、灯光强度随深度变化）
 */
import * as THREE from 'three'
import type { OceanController } from '../ocean/OceanController'
import { UnderwaterParticles } from '../ocean/UnderwaterParticles'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import {
  SURFACE_BACKGROUND,
  SUBMERGED_BACKGROUND,
  DEEP_BACKGROUND,
  SCENE_TO_METERS,
  UNDERWATER_WAKE_LAYER,
} from '../constant/sceneUnits'

export interface Updatable {
  update(delta: number, time: number): void
}

export interface AtmosphereOptions {
  surfaceBackground?: THREE.Color
  submergedBackground?: THREE.Color
  fogColor?: THREE.Color
  fogDensityMultiplier?: number
  hemisphereIntensityMultiplier?: number
  keyLightIntensityMultiplier?: number
  rimLightIntensityMultiplier?: number
  toneMappingExposure?: number
  environmentMap?: THREE.Texture | null
}

export interface GameEngineOptions {
  container: HTMLElement
  cameraFov?: number
  cameraNear?: number
  cameraFar?: number
  metersPerUnit?: number
  surfaceBackground?: THREE.Color
  deepBackground?: THREE.Color
  sunOffset?: THREE.Vector3
  sunModelScale?: number
}

const DEFAULT_OPTIONS: Required<Omit<GameEngineOptions, 'container'>> = {
  cameraFov: 42,
  cameraNear: 0.05,
  cameraFar: 1200,
  metersPerUnit: SCENE_TO_METERS,
  surfaceBackground: SURFACE_BACKGROUND,
  deepBackground: DEEP_BACKGROUND,
  sunOffset: new THREE.Vector3(-180, 115, -220),
  sunModelScale: 52,
}

const UNDERWATER_FILL = new THREE.Color(0x75cbd1)
const UNDERWATER_SUN = new THREE.Color(0xa3f0e8)

export class GameEngine {
  public readonly scene: THREE.Scene
  public readonly camera: THREE.PerspectiveCamera
  public readonly renderer: THREE.WebGLRenderer
  public readonly controls: OrbitControls

  private updatables = new Set<Updatable>()
  private animationFrame = 0
  private previousFrameTime = 0
  private resizeObserver: ResizeObserver | undefined

  private hemisphereLight!: THREE.HemisphereLight
  private keyLight!: THREE.DirectionalLight
  private keyLightTarget!: THREE.Object3D
  private rimLight!: THREE.DirectionalLight
  private sunModel: THREE.Object3D | undefined

  private ocean: OceanController | undefined
  private readonly underwaterParticles: UnderwaterParticles
  private readonly metersPerUnit: number
  private signedCameraDepth = 0
  get cameraWaterDepthMeters(): number {
    return this.signedCameraDepth
  }

  private cameraDepthMeters = 0
  private readonly underwaterColor = SUBMERGED_BACKGROUND.clone()
  private readonly sunOffset: THREE.Vector3
  private readonly sunModelScale: number

  private hasSunModel = false
  private atmosphere: Required<Omit<AtmosphereOptions, 'environmentMap'>> & {
    environmentMap: THREE.Texture | null
  } = {
    surfaceBackground: SURFACE_BACKGROUND.clone(),
    submergedBackground: SUBMERGED_BACKGROUND.clone(),
    fogColor: SURFACE_BACKGROUND.clone(),
    fogDensityMultiplier: 1,
    hemisphereIntensityMultiplier: 1,
    keyLightIntensityMultiplier: 1,
    rimLightIntensityMultiplier: 1,
    toneMappingExposure: 1.28,
    environmentMap: null,
  }

  constructor(private options: GameEngineOptions) {
    const opts = { ...DEFAULT_OPTIONS, ...options }

    // 场景
    this.scene = new THREE.Scene()
    this.scene.background = opts.surfaceBackground.clone()
    this.scene.fog = new THREE.FogExp2(opts.surfaceBackground, 0.0008)
    this.metersPerUnit = opts.metersPerUnit
    this.underwaterParticles = new UnderwaterParticles(this.scene, this.metersPerUnit)

    // 相机
    this.camera = new THREE.PerspectiveCamera(
      opts.cameraFov,
      1,
      opts.cameraNear,
      opts.cameraFar,
    )
    this.camera.position.set(25, 11, 27)

    // 渲染器
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1.28
    options.container.appendChild(this.renderer.domElement)

    // OrbitControls
    this.controls = new OrbitControls(this.camera, this.renderer.domElement)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.055
    this.controls.autoRotate = true
    this.controls.autoRotateSpeed = 0.45
    this.controls.enablePan = false
    this.controls.minDistance = 7
    this.controls.maxDistance = 70
    this.controls.maxPolarAngle = Math.PI * 0.73
    this.controls.target.set(0, 0.2, 0)
    this.controls.addEventListener('start', () => {
      this.controls.autoRotate = false
    })

    // 灯光
    this.hemisphereLight = new THREE.HemisphereLight(0xdff5ff, 0x24465c, 3.4)
    this.scene.add(this.hemisphereLight)

    this.keyLight = new THREE.DirectionalLight(0xfff1d6, 6.2)
    this.keyLight.position.copy(opts.sunOffset)
    this.keyLightTarget = new THREE.Object3D()
    this.scene.add(this.keyLightTarget)
    this.keyLight.target = this.keyLightTarget
    this.scene.add(this.keyLight)

    this.rimLight = new THREE.DirectionalLight(0x8bd3ff, 2.6)
    this.rimLight.position.set(14, 8, -18)
    this.scene.add(this.rimLight)

    // 太阳相关参数
    this.sunOffset = opts.sunOffset.clone()
    this.sunModelScale = opts.sunModelScale

    // 窗口大小调整
    const resize = () => {
      const width = Math.max(options.container.clientWidth, 1)
      const height = Math.max(options.container.clientHeight, 1)
      this.renderer.setSize(width, height, false)
      this.camera.aspect = width / height
      this.camera.updateProjectionMatrix()
    }
    this.resizeObserver = new ResizeObserver(resize)
    this.resizeObserver.observe(options.container)
    resize()

    // 启动渲染循环
    this.startLoop()
  }

  /** 添加 Sun 模型，并使其跟随指定目标 (通常为潜艇) */
  addSunModel(sunModel: THREE.Object3D): void {
    this.sunModel = sunModel
    this.sunModel.scale.setScalar(this.sunModelScale)
    this.scene.add(this.sunModel)
    this.hasSunModel = true
  }

  /** 更新太阳和方向光的位置，使其始终围绕跟随目标 */
  updateSunAndLight(followTarget: THREE.Vector3): void {
    if (!this.hasSunModel) return
    const sunPosition = followTarget.clone().add(this.sunOffset)
    this.sunModel?.position.copy(sunPosition)
    this.keyLight.position.copy(sunPosition)
    this.keyLightTarget.position.copy(followTarget)
  }

  updateAtmosphere(options: AtmosphereOptions): void {
    if (options.surfaceBackground) this.atmosphere.surfaceBackground.copy(options.surfaceBackground)
    if (options.submergedBackground) this.atmosphere.submergedBackground.copy(options.submergedBackground)
    if (options.fogColor) this.atmosphere.fogColor.copy(options.fogColor)
    if (options.fogDensityMultiplier !== undefined) {
      this.atmosphere.fogDensityMultiplier = options.fogDensityMultiplier
    }
    if (options.hemisphereIntensityMultiplier !== undefined) {
      this.atmosphere.hemisphereIntensityMultiplier = options.hemisphereIntensityMultiplier
    }
    if (options.keyLightIntensityMultiplier !== undefined) {
      this.atmosphere.keyLightIntensityMultiplier = options.keyLightIntensityMultiplier
    }
    if (options.rimLightIntensityMultiplier !== undefined) {
      this.atmosphere.rimLightIntensityMultiplier = options.rimLightIntensityMultiplier
    }
    if (options.toneMappingExposure !== undefined) {
      this.atmosphere.toneMappingExposure = options.toneMappingExposure
      this.renderer.toneMappingExposure = options.toneMappingExposure
    }
    if (options.environmentMap !== undefined) {
      this.atmosphere.environmentMap = options.environmentMap
      this.scene.environment = options.environmentMap
      this.scene.background = options.environmentMap ?? this.atmosphere.surfaceBackground
    }

    if (this.scene.fog instanceof THREE.FogExp2) {
      this.scene.fog.color.copy(this.atmosphere.fogColor)
      this.scene.fog.density = 0.0008 * this.atmosphere.fogDensityMultiplier
    }
    this.hemisphereLight.intensity = 3.4 * this.atmosphere.hemisphereIntensityMultiplier
    this.keyLight.intensity = 6.2 * this.atmosphere.keyLightIntensityMultiplier
    this.rimLight.intensity = 2.6 * this.atmosphere.rimLightIntensityMultiplier
  }

  /** 注册需要每帧调用的对象 */
  addUpdatable(updatable: Updatable): void {
    this.updatables.add(updatable)
  }

  /** 移除已注册的对象 */
  removeUpdatable(updatable: Updatable): void {
    this.updatables.delete(updatable)
  }

  surfaceHeightAt(x: number, z: number): number {
    return this.ocean?.sampleSurfaceAt(x, z).height ?? 0
  }

  setOcean(ocean: OceanController): void {
    this.ocean = ocean
  }

  private updateWaterAppearance(delta: number, cameraDepth: number): void {
    const fog = this.scene.fog
    if (!(fog instanceof THREE.FogExp2)) return

    const underwater = cameraDepth > 0
    this.cameraDepthMeters = underwater ? THREE.MathUtils.damp(this.cameraDepthMeters, cameraDepth, 10, delta) : 0
    const depth = this.cameraDepthMeters
    const deep = THREE.MathUtils.smoothstep(depth, 8, 100)
    const daylight = Math.exp(-depth * 0.027)
    const atmosphere = this.atmosphere
    this.underwaterColor.copy(atmosphere.submergedBackground).lerp(DEEP_BACKGROUND, deep)
    // A submerged eye always sees water scatter, even a few centimeters below a wave.
    fog.color.copy(underwater ? this.underwaterColor : atmosphere.fogColor)
    fog.density = underwater
      ? THREE.MathUtils.lerp(0.012, 0.043, deep) * this.metersPerUnit
      : 0.0008 * atmosphere.fogDensityMultiplier

    this.hemisphereLight.color.setHex(0xdff5ff)
    this.keyLight.color.setHex(0xfff1d6)
    if (underwater) {
      this.hemisphereLight.color.copy(UNDERWATER_FILL)
      this.keyLight.color.copy(UNDERWATER_SUN)
    }
    this.hemisphereLight.intensity = THREE.MathUtils.lerp(0.27, 3.4, daylight) * atmosphere.hemisphereIntensityMultiplier
    this.keyLight.intensity = THREE.MathUtils.lerp(0.08, 6.2, daylight) * atmosphere.keyLightIntensityMultiplier
    this.rimLight.intensity = THREE.MathUtils.lerp(0.38, 2.6, daylight) * atmosphere.rimLightIntensityMultiplier
    const submerged = THREE.MathUtils.smoothstep(depth, 0, 1.4)
    this.underwaterParticles.update(this.camera.position, delta, submerged * daylight, atmosphere.keyLightIntensityMultiplier)

    // The sky stays available to the refraction pass. The main underwater view uses water in-scatter.
    this.scene.background = atmosphere.environmentMap ?? atmosphere.surfaceBackground
  }

  private startLoop(): void {
    const render = (time = 0) => {
      this.animationFrame = requestAnimationFrame(render)
      const delta =
        this.previousFrameTime === 0
          ? 0
          : Math.min((time - this.previousFrameTime) / 1000, 0.1)
      this.previousFrameTime = time

      // 调度所有注册对象
      for (const updatable of this.updatables) {
        updatable.update(delta, time)
      }

      if (this.controls.enabled) this.controls.update()
      // Keep underside foam out of the reflection and refraction captures.
      this.camera.layers.disable(UNDERWATER_WAKE_LAYER)
      if (this.ocean) {
        const { x, y, z } = this.camera.position
        const cameraDepth = (this.ocean.sampleSurfaceAt(x, z).height - y) * this.metersPerUnit
        this.signedCameraDepth = cameraDepth
        this.updateWaterAppearance(delta, cameraDepth)
        this.ocean.renderWaterViews(this.scene, this.camera, cameraDepth, this.metersPerUnit, this.underwaterColor)
        if (cameraDepth > 0) {
          this.camera.layers.enable(UNDERWATER_WAKE_LAYER)
          if (this.scene.fog instanceof THREE.FogExp2) this.scene.background = this.scene.fog.color
        }
      }
      this.renderer.render(this.scene, this.camera)
    }
    render()
  }

  /** 彻底清理引擎，释放所有 GPU 资源 */
  dispose(): void {
    cancelAnimationFrame(this.animationFrame)
    this.resizeObserver?.disconnect()
    this.controls.dispose()
    this.underwaterParticles.dispose()
    this.renderer.dispose()
    this.renderer.domElement.remove()
  }
}
