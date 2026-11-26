/**
 * OceanController — FFT 海洋管理
 *
 * 职责：
 * - 创建可见海洋 Mesh
 * - 每帧更新 FFT 海浪并跟随目标位置
 * - 提供任意世界坐标的波浪高度/法线采样值
 */
import * as THREE from 'three'
import type { Updatable } from '../engine/GameEngine'
import type { OceanSurfaceSample, OceanWindState } from './OceanSimulation'
import { ReferenceFftOceanSimulation } from './ReferenceFftOceanSimulation'

export interface OceanOptions {
  oceanSize: number
  wavePatchSize?: number
  waveHeightScale?: number
  oceanSegments: number
  sunDirection: THREE.Vector3
  renderer?: THREE.WebGLRenderer
}

export class OceanController implements Updatable {
  public readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>
  private _sampledWaterHeight = 0
  private readonly fallbackSample: OceanSurfaceSample = {
    height: 0,
    normal: new THREE.Vector3(0, 1, 0),
    displacement: new THREE.Vector2(),
  }
  private followTarget: THREE.Vector3 | undefined
  private readonly simulation: ReferenceFftOceanSimulation

  constructor(options: OceanOptions) {
    this.simulation = new ReferenceFftOceanSimulation({
      size: options.oceanSize,
      wavePatchSize: options.wavePatchSize ?? 450,
      resolution: 128,
      windSpeed: 11,
      windDirection: new THREE.Vector2(Math.sin(THREE.MathUtils.degToRad(20)), 1).normalize(),
      heightScale: options.waveHeightScale ?? 0.24,
      choppiness: 3.6,
      sampleHz: 30,
      renderer: options.renderer,
      sunDirection: options.sunDirection,
    })
    const geometry = new THREE.PlaneGeometry(
      options.oceanSize,
      options.oceanSize,
      options.oceanSegments,
      options.oceanSegments,
    )
    geometry.rotateX(-Math.PI / 2)
    // Concentrate vertices around the fleet while retaining the distant horizon.
    const positions = geometry.attributes.position!
    const radius = options.oceanSize * 0.5
    const spread = (value: number) => value * (0.10 + 0.90 * Math.abs(value / radius) ** 1.35)
    for (let i = 0; i < positions.count; i += 1) {
      positions.setX(i, spread(positions.getX(i)))
      positions.setZ(i, spread(positions.getZ(i)))
    }
    this.mesh = new THREE.Mesh(geometry, this.simulation.material)
    this.mesh.name = 'ReferenceFftOcean'
    this.mesh.frustumCulled = false
  }

  /** 当前跟随位置采样到的水面高度（世界 Y 坐标） */
  get sampledWaterHeight(): number {
    return this._sampledWaterHeight
  }

  get backendMode(): 'gpu' | 'cpu' {
    return this.simulation.mode
  }

  /** 设置采样位置（通常每帧设为潜艇位置） */
  follow(position: THREE.Vector3): void {
    this.followTarget = position.clone()
  }

  sampleSurfaceAt(x: number, z: number): OceanSurfaceSample {
    if (!this.simulation) return this.fallbackSample
    const sample = this.simulation.sampleSurfaceAt(x, z)
    this.fallbackSample.height = sample.height
    this.fallbackSample.normal.copy(sample.normal)
    this.fallbackSample.displacement.copy(sample.displacement)
    return this.fallbackSample
  }

  setWind(direction: THREE.Vector2, speed: number, transitionSeconds?: number): void {
    this.simulation.setWind?.(direction, speed, transitionSeconds)
  }

  getWindState(): OceanWindState {
    return this.simulation.getWindState?.() ?? {
      direction: new THREE.Vector2(0, 1),
      speed: 0,
      directionDegrees: 0,
      transitionProgress: 1,
    }
  }

  update(delta: number): void {
    this.simulation.update(delta)
    if (this.followTarget) {
      this._sampledWaterHeight = this.simulation.sampleSurfaceAt(this.followTarget.x, this.followTarget.z).height
      this.mesh.position.x = this.followTarget.x
      this.mesh.position.z = this.followTarget.z
    }

  }

  renderWaterViews(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    depthMeters: number,
    metersPerUnit: number,
    underwaterColor: THREE.Color,
  ): void {
    this.simulation.renderWaterViews(scene, camera, this.mesh, depthMeters, metersPerUnit, underwaterColor)
  }

  updateVisualState(options: Parameters<ReferenceFftOceanSimulation['updateVisualState']>[0]): void {
    this.simulation.updateVisualState(options)
  }

  dispose(): void {
    this.mesh.removeFromParent()
    this.mesh.geometry.dispose()
    this.simulation.dispose()
  }
}
