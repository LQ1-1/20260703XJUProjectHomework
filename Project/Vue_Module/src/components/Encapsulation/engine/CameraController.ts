/**
 * CameraController — 相机模式管理
 *
 * 职责：
 * - 第三人称跟随（offset 模式，固定在潜艇后方上方）
 * - OrbitControls 启用/禁用切换
 * - 瞄准视角时委托给 AimingViewController
 * - 保存/恢复相机状态
 */
import * as THREE from 'three'
import type { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { SubmarineController } from '../uboat/SubmarineController'
import { AimingViewController } from '../aimingsight/AimingViewController'

export interface CameraControllerOptions {
  defaultOffset?: THREE.Vector3
  defaultTargetHeight?: number
}

export class CameraController {
  private camera: THREE.PerspectiveCamera
  private controls: OrbitControls
  private aimingView: AimingViewController

  /** 上一帧潜艇位置，用于计算相机位移增量 */
  private previousSubmarinePosition = new THREE.Vector3()
  private smoothedFollowTarget = new THREE.Vector3()
  private hasSmoothedFollowTarget = false
  private diveCameraOffset = 0
  private diveZoom = 1
  private readonly orbitOffset = new THREE.Vector3()
  private readonly surfaceMinDistance: number
  private readonly surfaceMaxDistance: number

  private readonly defaultOffset: THREE.Vector3
  private readonly defaultTargetHeight: number

  constructor(
    camera: THREE.PerspectiveCamera,
    controls: OrbitControls,
    options: CameraControllerOptions = {},
  ) {
    this.camera = camera
    this.controls = controls
    this.surfaceMinDistance = controls.minDistance
    this.surfaceMaxDistance = controls.maxDistance
    this.aimingView = new AimingViewController()
    this.defaultOffset = options.defaultOffset?.clone() ?? new THREE.Vector3(25, 11, 27)
    this.defaultTargetHeight = options.defaultTargetHeight ?? 0.2
  }

  get isAiming(): boolean {
    return this.aimingView.isActive
  }

  get aimingMode() {
    return this.aimingView.mode
  }

  get aimViewController(): AimingViewController {
    return this.aimingView
  }

  /** 初始化相机位置（水面第三人称视角） */
  initDefaultPosition(target: THREE.Vector3): void {
    this.camera.position.set(
      target.x + this.defaultOffset.x,
      target.y + this.defaultOffset.y,
      target.z + this.defaultOffset.z,
    )
    this.controls.target.set(target.x, target.y + this.defaultTargetHeight, target.z)
    this.previousSubmarinePosition.copy(target)
    this.smoothedFollowTarget.copy(target)
    this.hasSmoothedFollowTarget = true
    this.diveCameraOffset = 0
    this.diveZoom = 1
    this.controls.minDistance = this.surfaceMinDistance
    this.controls.maxDistance = this.surfaceMaxDistance
  }

  /** 每帧更新：相机跟随潜艇位移增量 */
  update(submarine: SubmarineController, deltaSeconds = 1 / 60): void {
    if (this.aimingView.isActive) {
      // 瞄准模式：检查深度有效性，更新瞄准相机
      const notice = this.aimingView.updateValidity(submarine)
      if (!notice) {
        this.aimingView.updateCamera(this.camera, submarine)
        this.controls.enabled = false
        return
      }
      this.exitAiming()
      submarine.onLimitNotice?.(notice)
    }

    if (!this.hasSmoothedFollowTarget) {
      this.smoothedFollowTarget.copy(submarine.root.position)
      this.previousSubmarinePosition.copy(submarine.root.position)
      this.hasSmoothedFollowTarget = true
    }

    const horizontalSmoothing = 1 - Math.exp(-deltaSeconds * 7.5)
    const verticalSmoothing = 1 - Math.exp(-deltaSeconds * 2.2)
    this.smoothedFollowTarget.x = THREE.MathUtils.lerp(
      this.smoothedFollowTarget.x,
      submarine.root.position.x,
      horizontalSmoothing,
    )
    this.smoothedFollowTarget.z = THREE.MathUtils.lerp(
      this.smoothedFollowTarget.z,
      submarine.root.position.z,
      horizontalSmoothing,
    )
    this.smoothedFollowTarget.y = THREE.MathUtils.lerp(
      this.smoothedFollowTarget.y,
      submarine.root.position.y,
      verticalSmoothing,
    )

    // 非瞄准模式：相机跟随平滑后的潜艇位置，过滤浮力高频抖动
    const delta = this.smoothedFollowTarget.clone().sub(this.previousSubmarinePosition)
    this.camera.position.add(delta)
    this.controls.target.add(delta)
    const depthMeters = submarine.depthMeters
    const submersion = THREE.MathUtils.smoothstep(depthMeters, 4, 25)
    const targetDiveOffset = -0.7 * this.defaultOffset.y * submersion
    const nextDiveOffset = THREE.MathUtils.damp(this.diveCameraOffset, targetDiveOffset, 2.4, deltaSeconds)
    this.camera.position.y += nextDiveOffset - this.diveCameraOffset
    this.diveCameraOffset = nextDiveOffset

    const deep = THREE.MathUtils.smoothstep(depthMeters, 25, 100)
    const targetZoom = 1 - 0.52 * submersion - 0.18 * deep
    const nextZoom = THREE.MathUtils.damp(this.diveZoom, targetZoom, 2.4, deltaSeconds)
    this.orbitOffset.subVectors(this.camera.position, this.controls.target).multiplyScalar(nextZoom / this.diveZoom)
    this.camera.position.copy(this.controls.target).add(this.orbitOffset)
    this.controls.minDistance = this.surfaceMinDistance * nextZoom
    this.controls.maxDistance = this.surfaceMaxDistance * nextZoom
    this.diveZoom = nextZoom

    // 深度超过阈值时禁用 OrbitControls 手动旋转。
    this.controls.enabled = depthMeters <= 100
    if (!this.controls.enabled) this.camera.lookAt(this.controls.target)

    this.previousSubmarinePosition.copy(this.smoothedFollowTarget)
  }

  /** 尝试切换瞄准/潜望镜视角 */
  toggleAiming(submarine: SubmarineController): string | null {
    return this.aimingView.toggle(submarine, this.camera, this.controls)
  }

  /** 强制退出瞄准模式 */
  exitAiming(): void {
    this.aimingView.disable(this.camera, this.controls)
  }

  /** 处理潜望镜指针拖拽 */
  handlePointerDown(event: PointerEvent): void {
    if (!this.aimingView.isActive) return
    const target = event.currentTarget as HTMLElement
    target?.setPointerCapture?.(event.pointerId)
    this.aimingView.handlePointerDown(event)
  }

  handlePointerMove(event: PointerEvent): void {
    this.aimingView.handlePointerMove(event)
  }

  handlePointerUp(event: PointerEvent): void {
    this.aimingView.handlePointerUp()
    const target = event.currentTarget as HTMLElement
    target?.releasePointerCapture?.(event.pointerId)
  }
}
